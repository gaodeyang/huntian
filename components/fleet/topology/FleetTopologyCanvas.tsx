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
} from '@xyflow/react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

import '@xyflow/react/dist/style.css';

import { useI18n } from '../../../application/i18n/I18nProvider';
import {
  clearTopologyPositions,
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
import GroupNode from './GroupNode';
import HostNode from './HostNode';
import InfraNode from './InfraNode';
import { toFlowGraph, type TopologyFlowNode } from './toFlowGraph';

/**
 * Module scope on purpose: a fresh object identity here makes React Flow treat
 * every node type as new and remount every node on each render.
 */
const NODE_TYPES: NodeTypes = {
  host: HostNode,
  group: GroupNode,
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
}

function TopologyFlow({ topology, statusFor }: FleetTopologyCanvasProps) {
  const { t } = useI18n();
  const { fitView } = useReactFlow();
  const { positions, collapsedGroups } = useFleetTopology();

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

  const draggingRef = useRef(false);
  const pendingGraphRef = useRef<{ nodes: TopologyFlowNode[]; edges: Edge[] } | null>(null);
  const fittedCountRef = useRef<number | null>(null);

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
      ...(statusFor ? { statusFor } : {}),
    });
  }, [laidOut, topology.edges, topology.issues, collapsedGroups, statusFor]);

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

  const onNodeDragStart = useCallback(() => {
    draggingRef.current = true;
  }, []);

  const onNodeDragStop: OnNodeDrag<TopologyFlowNode> = useCallback((_event, _node, dragged) => {
    draggingRef.current = false;
    const moved = Array.isArray(dragged) ? dragged : [dragged];
    setTopologyNodePositions(
      Object.fromEntries(moved.map((node) => [
        node.id,
        { x: node.position.x, y: node.position.y },
      ])),
    );
    const pending = pendingGraphRef.current;
    pendingGraphRef.current = null;
    if (pending) {
      setNodes(pending.nodes);
      setEdges(pending.edges);
    }
  }, [setNodes, setEdges]);

  const onMoveEnd: OnMoveEnd = useCallback((_event, viewport) => {
    setTopologyViewport(viewport);
  }, []);

  const onResetLayout = useCallback(() => {
    clearTopologyPositions();
    requestAnimationFrame(() => {
      void fitView({ padding: 0.15 });
    });
  }, [fitView]);

  const issueCount = topology.issues.length;
  const hasHosts = topology.nodes.some((node) => node.kind === 'host');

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
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="fleet-topology-reset-layout"
          onClick={onResetLayout}
          disabled={!hasHosts}
        >
          <RotateCcw size={12} className="mr-1" />
          {t('vault.fleet.topology.resetLayout')}
        </Button>
      </div>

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
 * It owns no cluster data. Repositioning a node writes coordinates to the
 * topology store and nothing else; changing which group a machine belongs to
 * goes through `moveHostToGroup` behind a confirmation, which is a different
 * door and lives outside this component.
 */
export function FleetTopologyCanvas(props: FleetTopologyCanvasProps) {
  return (
    <ReactFlowProvider>
      <TopologyFlow {...props} />
    </ReactFlowProvider>
  );
}

export default FleetTopologyCanvas;
