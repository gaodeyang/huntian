import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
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
import {
  AlertTriangle,
  Boxes,
  Crosshair,
  FlaskConical,
  Layers,
  MinusCircle,
  Server,
  Tags,
} from 'lucide-react';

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
  packTopology,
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
import { focusCounts, focusTopology, type TopologyFocus } from './focus';
import GroupNode from './GroupNode';
import HostNode from './HostNode';
import InfraNode from './InfraNode';
import RegionNode from './RegionNode';
import {
  EMPTY_TOPOLOGY_SELECTION,
  topologySelectionOf,
  topologyTargetOf,
  type TopologySelection,
  type TopologyTarget,
} from './selection';
import {
  isGroupFlowNode,
  isHostFlowNode,
  isRegionFlowNode,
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
  region: RegionNode,
  subnet: InfraNode,
  proxy: InfraNode,
};

const LEGEND = [
  { kind: 'jumps-through', className: 'bg-blue-500' },
  { kind: 'via-proxy', className: 'bg-violet-500' },
  { kind: 'same-subnet', className: 'bg-slate-500' },
] as const;

const FOCUSES: readonly TopologyFocus[] = ['all', 'groups', 'clusters', 'tags', 'issues'];

const FOCUS_ICON = {
  all: Server,
  groups: Layers,
  clusters: Boxes,
  tags: Tags,
  issues: AlertTriangle,
} as const;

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
  /**
   * The operator asked to keep the selected machines out of the release.
   */
  onUseSelectionAsExcluded?: (hostIds: string[]) => void;
}

function TopologyFlow({
  topology,
  statusFor,
  onPlanGroupMove,
  onPlanClusterMove,
  onUseSelectionAsTarget,
  onUseSelectionAsCanaries,
  onUseSelectionAsExcluded,
}: FleetTopologyCanvasProps) {
  const { t } = useI18n();
  const { fitView, getInternalNode, getNodes } = useReactFlow<TopologyFlowNode>();
  const { positions, collapsedGroups } = useFleetTopology();
  const [focus, setFocus] = useState<TopologyFocus>('all');

  // Read once, at mount. React Flow re-applies `defaultViewport` whenever the
  // prop identity changes, so binding it to the store would yank the canvas
  // back to the saved viewport every time `onMoveEnd` writes a new one.
  const [defaultViewport] = useState(
    () => getFleetTopologySnapshot().viewport ?? { x: 0, y: 0, zoom: 0.8 },
  );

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

  useEffect(() => {
    pruneTopologyPositions(topology.nodes.map((node) => node.id));
  }, [topology]);

  // The narrowed picture, packed for what is left. The packing is a plain
  // synchronous grid, so there is no layout phase to wait for: the canvas is
  // drawn on the frame the vault changed.
  const focused = useMemo(
    () => focusTopology(focus, {
      nodes: topology.nodes,
      regions: topology.regions,
      issues: topology.issues,
    }),
    [focus, topology],
  );

  const base = useMemo(
    () => packTopology({ nodes: focused.nodes, regions: focused.regions }),
    [focused],
  );

  const laidOut = useMemo(
    () => applySavedPositions(base, positions),
    [base, positions],
  );

  const graph = useMemo(() => toFlowGraph({
    nodes: laidOut.nodes,
    regions: laidOut.regions,
    edges: topology.edges,
    issues: topology.issues,
    collapsedGroups,
    ...(statusFor ? { statusFor } : {}),
  }), [laidOut, topology.edges, topology.issues, collapsedGroups, statusFor]);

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

  const draggedOf = useCallback((node: TopologyFlowNode): DraggedTopologyNode => {
    const box = boxOf(node);
    const centre = { centerX: box.x + box.width / 2, centerY: box.y + box.height / 2 };
    if (isHostFlowNode(node)) {
      return {
        id: node.id,
        kind: 'host',
        label: node.data.label,
        hostId: node.data.hostId,
        ...(node.data.groupPath ? { groupPath: node.data.groupPath } : {}),
        ...(node.data.clusters.length
          ? { clusterIds: node.data.clusters.map(cluster => cluster.clusterId) }
          : {}),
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
    if (isRegionFlowNode(node)) {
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
  }, [boxOf]);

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
      if (isRegionFlowNode(node)) {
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

  const counts = useMemo(
    () => focusCounts({
      nodes: topology.nodes,
      regions: topology.regions,
      issues: topology.issues,
    }),
    [topology],
  );

  const hasHosts = topology.nodes.some((node) => node.kind === 'host');
  const selectedCount = selection.hostIds.length + selection.groupCount + selection.clusterCount;
  // Non-null exactly when one container is selected, which is the only case the
  // composer can be aimed without guessing between `prod` and `prod/web`.
  const target = topologyTargetOf(selection);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[11px] text-muted-foreground">
          {t('vault.fleet.topology.hint')}
        </p>
        {counts.issues > 0 ? (
          <span
            className="flex shrink-0 items-center gap-1 text-[11px] text-amber-600"
            data-testid="fleet-topology-issues"
          >
            <AlertTriangle size={12} />
            {t('vault.fleet.topology.issues', { count: String(counts.issues) })}
          </span>
        ) : null}
      </div>

      <div
        className="relative min-h-[420px] flex-1 overflow-hidden rounded-md border border-border/70 bg-background"
        data-testid="fleet-topology-canvas"
      >
        {!hasHosts ? (
          <div className="absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {t('vault.fleet.topology.empty')}
          </div>
        ) : (
          // React Flow pins its own root to `height: 100%`. The canvas is a flex
          // item whose main size is indefinite, so that percentage resolves to 0
          // and the whole graph collapses behind `overflow: hidden`. Filling the
          // canvas outright keeps the graph visible at any panel height.
          <ReactFlow
            className="!absolute !inset-0 !h-auto"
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
            elevateNodesOnSelect={false}
            proOptions={{ hideAttribution: false }}
          >
            <Background variant={BackgroundVariant.Dots} gap={16} size={1} color="currentColor" className="text-border/60" />
            <Controls showInteractive={false} />

            {/* The rail: the one question the picture is answering. */}
            <Panel position="top-left" className="!m-3">
              <div
                data-testid="fleet-topology-rail"
                className="flex w-[132px] flex-col gap-0.5 rounded-md border border-border/60 bg-card/93 p-1.5 backdrop-blur-sm"
              >
                {FOCUSES.map(entry => {
                  const Icon = FOCUS_ICON[entry];
                  const count = counts[entry];
                  return (
                    <button
                      key={entry}
                      type="button"
                      data-testid={`fleet-topology-focus-${entry}`}
                      aria-pressed={focus === entry}
                      onClick={() => setFocus(entry)}
                      className={`flex items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px] ${
                        focus === entry
                          ? 'bg-primary/12 font-semibold text-foreground'
                          : 'text-muted-foreground hover:bg-muted'
                      }`}
                    >
                      <Icon size={11} className="shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">
                        {t(`vault.fleet.topology.focus.${entry}`)}
                      </span>
                      <span className="shrink-0 text-[10px] opacity-70">{count}</span>
                    </button>
                  );
                })}
              </div>
            </Panel>

            {/* The legend: what the lines mean and what the colours mean. */}
            <Panel position="top-right" className="!m-3">
              <div
                data-testid="fleet-topology-legend"
                className="flex flex-col gap-1 rounded-md border border-border/60 bg-card/93 px-2.5 py-2 backdrop-blur-sm"
              >
                <span className="text-[9.5px] uppercase tracking-[.06em] text-muted-foreground">
                  {t('vault.fleet.topology.legend.edges')}
                </span>
                {LEGEND.map(entry => (
                  <span key={entry.kind} className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                    <span className={`h-0.5 w-[18px] rounded-full ${entry.className}`} />
                    {t(`vault.fleet.topology.legend.${entry.kind}`)}
                  </span>
                ))}
                {topology.regions.length ? (
                  <>
                    <span className="mt-1 text-[9.5px] uppercase tracking-[.06em] text-muted-foreground">
                      {t('vault.fleet.topology.legend.clusters')}
                    </span>
                    {topology.regions.map(region => (
                      <span key={region.clusterId} className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                        <span
                          className="h-3 w-3 shrink-0 rounded-[3px] border-2"
                          style={{ borderColor: region.color }}
                        />
                        <span className="min-w-0 truncate">{region.label}</span>
                      </span>
                    ))}
                  </>
                ) : null}
              </div>
            </Panel>

            {/* The selection bar: what the picked machines are for. */}
            {selectedCount > 0 ? (
              <Panel position="top-center" className="!m-3">
                <div
                  data-testid="fleet-topology-selection"
                  className="flex items-center gap-2 rounded-md border border-border/60 bg-card/93 px-3 py-1.5 text-[11.5px] backdrop-blur-sm"
                >
                  <span className="font-semibold">
                    {t('vault.fleet.topology.selected', { count: String(selectedCount) })}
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
                      {onUseSelectionAsExcluded ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          data-testid="fleet-topology-use-excluded"
                          onClick={() => { onUseSelectionAsExcluded(selection.hostIds); }}
                        >
                          <MinusCircle size={12} className="mr-1" />
                          {t('vault.fleet.topology.useAsExcluded')}
                        </Button>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </Panel>
            ) : null}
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
    <ReactFlowProvider zIndexMode="manual">
      <TopologyFlow {...props} />
    </ReactFlowProvider>
  );
}

export default FleetTopologyCanvas;
