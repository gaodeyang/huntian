import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type NodeTypes,
  type OnMoveEnd,
  type OnNodeDrag,
  type OnSelectionChangeFunc,
} from '@xyflow/react';
import { AlertTriangle, Boxes, Crosshair, FlaskConical } from 'lucide-react';

import '@xyflow/react/dist/style.css';

import { useI18n } from '../../../application/i18n/I18nProvider';
import {
  getFleetTopologySnapshot,
  pruneTopologyPositions,
  setTopologyNodePositions,
  setTopologyViewport,
  useFleetTopology,
} from '../../../application/state/fleetTopologyStore';
import type { FleetTopology } from '../../../domain/fleetTopology';
import {
  applySavedPositions,
  autoLayoutTopology,
  type LaidOutTopologyNode,
} from '../../../domain/fleetTopologyLayout';
import type { FleetHostStatus } from '../../../infrastructure/ai/harness/fleet/types';
import { Button } from '../../ui/button';
import {
  resolveNodeDrag,
  type ContainerDropRect,
  type DraggedTopologyNode,
  type PendingClusterMove,
  type PendingGroupMove,
} from './dropTarget';
import ClusterNode from './ClusterNode';
import GroupNode from './GroupNode';
import HostNode from './HostNode';
import InfraNode from './InfraNode';
import {
  EMPTY_TOPOLOGY_SELECTION,
  topologySelectionOf,
  topologyTargetOf,
  type TopologySelection,
  type TopologyTarget,
} from './selection';
import {
  isClusterFlowNode,
  isGroupFlowNode,
  isHostFlowNode,
  toFlowGraph,
  type TopologyFlowNode,
} from './toFlowGraph';

/**
 * Module scope on purpose: a fresh object identity here makes React Flow treat
 * every node type as new and remount every node on each render.
 */
const NODE_TYPES: NodeTypes = {
  host: HostNode,
  group: GroupNode,
  cluster: ClusterNode,
  subnet: InfraNode,
  proxy: InfraNode,
};

const LEGEND = [
  { kind: 'jumps-through', className: 'bg-blue-500' },
  { kind: 'via-proxy', className: 'bg-violet-500' },
  { kind: 'same-subnet', className: 'bg-slate-500' },
] as const;

export interface FleetTopologyCanvasProps {
  topology: FleetTopology;
  /** Live rollout status per machine. Callers must memoize this. */
  statusFor?: (hostId: string) => FleetHostStatus | undefined;
  /**
   * The operator let go of one or more machines inside a group container.
   * Reporting the gesture is all the canvas does -- asking and then writing
   * `host.group` belong to the panel, so no drag here can change the vault on
   * its own. Absent when the vault is read-only, and then a drop into a group
   * is just another way of tidying the picture.
   */
  onPlanGroupMove?: (move: PendingGroupMove) => void;
  /**
   * The operator let go of one or more machines inside a cluster container.
   * The same split as a group move: the canvas reports it, the panel asks and
   * writes the membership.
   */
  onPlanClusterMove?: (move: PendingClusterMove) => void;
  /**
   * The operator asked the composer below to use what is selected up here.
   * Required rather than optional: with no composer to feed these buttons mean
   * nothing, and there is no read-only version of them worth showing.
   */
  onUseSelectionAsTarget: (target: TopologyTarget) => void;
  onUseSelectionAsCanaries: (hostIds: string[]) => void;
}

function TopologyFlow({
  topology,
  statusFor,
  onPlanGroupMove,
  onPlanClusterMove,
  onUseSelectionAsTarget,
  onUseSelectionAsCanaries,
}: FleetTopologyCanvasProps) {
  const { t } = useI18n();
  const { fitView, getInternalNode, getNodes } = useReactFlow<TopologyFlowNode>();
  const { positions, collapsedGroups, collapsedClusters } = useFleetTopology();

  // Read once, at mount. React Flow re-applies `defaultViewport` whenever the
  // prop identity changes, so binding it to the store would yank the canvas
  // back to the saved viewport every time `onMoveEnd` writes a new one.
  const [defaultViewport] = useState(
    () => getFleetTopologySnapshot().viewport ?? { x: 0, y: 0, zoom: 0.8 },
  );

  const [base, setBase] = useState<LaidOutTopologyNode[] | null>(null);
  const [layoutFailed, setLayoutFailed] = useState(false);
  const [nodes, setNodes, onNodesChange] = useNodesState<TopologyFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  // Read from React Flow and never written back into it. The highlight and the
  // box-selection belong to the framework; feeding a selection into
  // `toFlowGraph` would drop it every time the graph is replaced wholesale.
  const [selection, setSelection] = useState<TopologySelection>(EMPTY_TOPOLOGY_SELECTION);

  const draggingRef = useRef(false);
  const pendingGraphRef = useRef<{ nodes: TopologyFlowNode[]; edges: Edge[] } | null>(null);
  const fittedCountRef = useRef<number | null>(null);
  // Where the grabbed nodes were before the gesture, so a drop that turns out
  // to mean a membership change can be undone instead of left half-done.
  const dragOriginRef = useRef<Map<string, { x: number; y: number }> | null>(null);

  // The automatic pass is the expensive one (ELK), so it runs only when the
  // topology itself changes. Manual coordinates are overlaid synchronously
  // below, which is what keeps a drag from re-running the layout engine.
  useEffect(() => {
    if (!topology.nodes.length) {
      setBase([]);
      setLayoutFailed(false);
      return;
    }
    let cancelled = false;
    setBase(null);
    setLayoutFailed(false);
    autoLayoutTopology({ nodes: topology.nodes, edges: topology.edges })
      .then((laidOut) => {
        if (!cancelled) setBase(laidOut);
      })
      .catch(() => {
        if (!cancelled) setLayoutFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [topology]);

  useEffect(() => {
    pruneTopologyPositions(topology.nodes.map((node) => node.id));
  }, [topology]);

  const laidOut = useMemo(
    () => (base ? applySavedPositions(base, positions) : null),
    [base, positions],
  );

  const graph = useMemo(() => {
    if (!laidOut) return null;
    return toFlowGraph({
      nodes: laidOut,
      edges: topology.edges,
      issues: topology.issues,
      collapsedGroups,
      collapsedClusters,
      ...(statusFor ? { statusFor } : {}),
    });
  }, [laidOut, topology.edges, topology.issues, collapsedGroups, collapsedClusters, statusFor]);

  useEffect(() => {
    if (!graph) return;
    // A rollout transition mid-drag must not yank the node out from under the
    // pointer. Hold the graph and flush it when the drag ends.
    if (draggingRef.current) {
      pendingGraphRef.current = graph;
      return;
    }
    setNodes(graph.nodes);
    setEdges(graph.edges);
  }, [graph, setNodes, setEdges]);

  useEffect(() => {
    if (!graph?.nodes.length) return;
    const count = graph.nodes.length;
    if (fittedCountRef.current === count) return;
    fittedCountRef.current = count;
    requestAnimationFrame(() => {
      void fitView({ padding: 0.15 });
    });
  }, [graph, fitView]);

  /**
   * React Flow keeps a child's `position` relative to its container, while the
   * drop decision is about where a node sits on the canvas. The framework
   * already maintains the absolute box, so read that rather than walking the
   * parent chain a second time.
   */
  const boxOf = useCallback((node: TopologyFlowNode) => {
    const internal = getInternalNode(node.id);
    const absolute = internal?.internals.positionAbsolute;
    return {
      x: absolute?.x ?? node.position.x,
      y: absolute?.y ?? node.position.y,
      width: internal?.measured.width ?? node.measured?.width ?? node.width ?? 0,
      height: internal?.measured.height ?? node.measured?.height ?? node.height ?? 0,
    };
  }, [getInternalNode]);

  /**
   * The clusters every machine belongs to.
   *
   * A machine in two clusters is drawn once in each box, so the box a copy
   * sits in is only one of its memberships -- the drag planner needs all of
   * them to tell "already a member" from "about to become one".
   */
  const clusterIdsByHost = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const node of topology.nodes) {
      if (node.kind !== 'host' || !node.clusterId || !node.hostId) continue;
      const list = map.get(node.hostId);
      if (list) list.push(node.clusterId);
      else map.set(node.hostId, [node.clusterId]);
    }
    return map;
  }, [topology]);

  const draggedOf = useCallback((node: TopologyFlowNode): DraggedTopologyNode => {
    const box = boxOf(node);
    const centre = { centerX: box.x + box.width / 2, centerY: box.y + box.height / 2 };
    if (isHostFlowNode(node)) {
      const clusterIds = clusterIdsByHost.get(node.data.hostId);
      return {
        id: node.id,
        kind: 'host',
        label: node.data.label,
        hostId: node.data.hostId,
        ...(node.data.groupPath ? { groupPath: node.data.groupPath } : {}),
        ...(clusterIds?.length ? { clusterIds } : {}),
        ...centre,
      };
    }
    if (isGroupFlowNode(node)) {
      return {
        id: node.id,
        kind: 'group',
        label: node.data.label,
        groupPath: node.data.groupPath,
        ...centre,
      };
    }
    if (isClusterFlowNode(node)) {
      return {
        id: node.id,
        kind: 'cluster',
        label: node.data.label,
        groupPath: node.data.groupPath,
        clusterId: node.data.clusterId,
        ...centre,
      };
    }
    // A subnet or a proxy can be dragged but can never re-home anything, so
    // the planner only needs to be able to recognise it and skip it.
    return { id: node.id, kind: node.data.kind, label: node.data.label, ...centre };
  }, [boxOf, clusterIdsByHost]);

  /**
   * Every container on the canvas, not just the dragged ones: the target of a
   * drop is by definition something the operator did not grab.
   */
  const containerRects = useCallback((): ContainerDropRect[] => {
    const rects: ContainerDropRect[] = [];
    for (const node of getNodes()) {
      if (isGroupFlowNode(node)) {
        rects.push({
          id: node.id,
          kind: 'group',
          groupPath: node.data.groupPath,
          ...boxOf(node),
        });
        continue;
      }
      if (isClusterFlowNode(node)) {
        rects.push({
          id: node.id,
          kind: 'cluster',
          groupPath: node.data.groupPath,
          clusterId: node.data.clusterId,
          ...boxOf(node),
        });
      }
    }
    return rects;
  }, [getNodes, boxOf]);

  // The same mapper a finished drag goes through, so a node is described one way
  // whichever gesture produced it.
  const onSelectionChange: OnSelectionChangeFunc<TopologyFlowNode, Edge> = useCallback(
    ({ nodes }) => { setSelection(topologySelectionOf(nodes.map(draggedOf))); },
    [draggedOf],
  );

  const onNodeDragStart: OnNodeDrag<TopologyFlowNode> = useCallback((_event, _node, dragged) => {
    draggingRef.current = true;
    const grabbed = Array.isArray(dragged) ? dragged : [dragged];
    dragOriginRef.current = new Map(
      grabbed.map((node) => [node.id, { x: node.position.x, y: node.position.y }]),
    );
  }, []);

  const onNodeDragStop: OnNodeDrag<TopologyFlowNode> = useCallback((_event, _node, dragged) => {
    draggingRef.current = false;
    const moved = Array.isArray(dragged) ? dragged : [dragged];
    const origins = dragOriginRef.current;
    dragOriginRef.current = null;

    const pending = pendingGraphRef.current;
    pendingGraphRef.current = null;
    if (pending) {
      setNodes(pending.nodes);
      setEdges(pending.edges);
    }

    const outcome = resolveNodeDrag({
      dragged: moved.map(draggedOf),
      containers: containerRects(),
      positions: Object.fromEntries(moved.map((node) => [
        node.id,
        { x: node.position.x, y: node.position.y },
      ])),
      canMoveHosts: Boolean(onPlanGroupMove) || Boolean(onPlanClusterMove),
    });

    if (outcome.kind === 'repositioned') {
      setTopologyNodePositions(outcome.positions);
      return;
    }

    // The gesture meant "re-home these machines" or "put these machines in that
    // cluster", not "put the drawing here", so undo the drawing: if the panel
    // confirms, the vault change re-derives the topology and the machines move
    // for real; if the operator cancels, nothing has happened at all.
    if (origins) {
      setNodes((current) => current.map((node) => {
        const origin = origins.get(node.id);
        return origin ? { ...node, position: origin } : node;
      }));
    }
    if (outcome.kind === 'group-move') onPlanGroupMove?.(outcome.move);
    else onPlanClusterMove?.(outcome.move);
  }, [onPlanGroupMove, onPlanClusterMove, draggedOf, containerRects, setNodes, setEdges]);

  const onMoveEnd: OnMoveEnd = useCallback((_event, viewport) => {
    setTopologyViewport(viewport);
  }, []);

  const issueCount = topology.issues.length;
  const hasHosts = topology.nodes.some((node) => node.kind === 'host');
  const selectedCount = selection.hostIds.length + selection.groupCount + selection.clusterCount;
  // Non-null exactly when one container is selected, which is the only case the
  // composer can be aimed without guessing between `prod` and `prod/web`.
  const target = topologyTargetOf(selection);

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[11px] text-muted-foreground">
          {t('vault.fleet.topology.hint')}
        </p>
        {issueCount > 0 ? (
          <span
            className="flex shrink-0 items-center gap-1 text-[11px] text-amber-600"
            data-testid="fleet-topology-issues"
          >
            <AlertTriangle size={12} />
            {t('vault.fleet.topology.issues', { count: issueCount })}
          </span>
        ) : null}
      </div>

      {/* The selection is spent through buttons rather than bound live to the
          composer: an automatic write would clobber a hand-ticked canary list on
          every stray click in the background. */}
      {selectedCount > 0 ? (
        <div
          className="flex flex-wrap items-center gap-2"
          data-testid="fleet-topology-selection"
        >
          <span className="text-[11px] text-muted-foreground">
            {t('vault.fleet.topology.selected', { count: selectedCount })}
          </span>
          {selection.groupCount + selection.clusterCount > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="fleet-topology-use-target"
              disabled={!target}
              title={target ? undefined : t('vault.fleet.topology.ambiguousGroups')}
              onClick={() => { if (target) onUseSelectionAsTarget(target); }}
            >
              <Crosshair size={12} className="mr-1" />
              {t('vault.fleet.topology.useAsTarget')}
            </Button>
          ) : null}
          {selection.hostIds.length > 0 ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="fleet-topology-use-machines"
                onClick={() => { onUseSelectionAsTarget({ kind: 'hosts', hostIds: selection.hostIds }); }}
              >
                <Boxes size={12} className="mr-1" />
                {t('vault.fleet.topology.useAsMachines')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="fleet-topology-use-canary"
                onClick={() => { onUseSelectionAsCanaries(selection.hostIds); }}
              >
                <FlaskConical size={12} className="mr-1" />
                {t('vault.fleet.topology.useAsCanary')}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      <div
        className="h-[420px] w-full overflow-hidden rounded-md border border-border/70 bg-background"
        data-testid="fleet-topology-canvas"
      >
        {!hasHosts ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {t('vault.fleet.topology.empty')}
          </div>
        ) : layoutFailed ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-xs text-red-600">
            {t('vault.fleet.topology.failed')}
          </div>
        ) : !graph ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {t('vault.fleet.topology.loading')}
          </div>
        ) : (
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStart={onNodeDragStart}
            onNodeDragStop={onNodeDragStop}
            onSelectionChange={onSelectionChange}
            onMoveEnd={onMoveEnd}
            defaultViewport={defaultViewport}
            minZoom={0.1}
            maxZoom={2}
            selectionMode={SelectionMode.Partial}
            selectionOnDrag
            panOnDrag={[1, 2]}
            nodesConnectable={false}
            edgesFocusable={false}
            deleteKeyCode={null}
            onlyRenderVisibleElements
            proOptions={{ hideAttribution: false }}
          >
            <Background variant={BackgroundVariant.Dots} gap={16} size={1} color="currentColor" className="text-border/60" />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable className="!bg-muted/40" />
            <Panel position="bottom-left" className="!m-2 flex flex-col gap-1 rounded-md border border-border/60 bg-background/85 px-2 py-1.5 backdrop-blur-sm">
              {LEGEND.map((entry) => (
                <span key={entry.kind} className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <span className={`h-0.5 w-4 rounded-full ${entry.className}`} />
                  {t(`vault.fleet.topology.legend.${entry.kind}`)}
                </span>
              ))}
            </Panel>
          </ReactFlow>
        )}
      </div>
    </div>
  );
}

/**
 * The canvas: a picture of the cluster derived from the vault, with every
 * machine's live rollout status on it.
 *
 * It owns no cluster data and can change none. Repositioning a node writes
 * coordinates to the topology store; dropping machines inside a group container
 * is reported upward through `onPlanGroupMove` and the drawing snaps back, so
 * both the confirmation and the write to `host.group` live in the panel.
 *
 * What is selected on the canvas is likewise only reported: the panel decides
 * what a target group and a canary list mean, so the topology feeds the existing
 * rollout composer instead of becoming a second way to start a rollout.
 */
export function FleetTopologyCanvas(props: FleetTopologyCanvasProps) {
  return (
    <ReactFlowProvider>
      <TopologyFlow {...props} />
    </ReactFlowProvider>
  );
}

export default FleetTopologyCanvas;
