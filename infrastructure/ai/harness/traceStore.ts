import type { AgentEvent, CompactionTrace } from './types';

const DEFAULT_MAX_EVENTS = 2_000;
const DEFAULT_MAX_COMPACTIONS = 500;

export interface TraceExport {
  sessionId: string;
  events: AgentEvent[];
  compactions: CompactionTrace[];
  exportedAt: number;
}

export interface AgentLivePhase {
  kind: 'preparing' | 'model' | 'thinking' | 'streaming' | 'executing' | 'stopping';
  startedAt: number;
  toolName?: string;
  toolCallId?: string;
  hostId?: string;
  count?: number;
}

interface LiveTurn {
  turnId?: string;
  phase: AgentLivePhase;
  tools: Map<string, AgentLivePhase>;
}

export class TraceStore {
  private readonly live = new Map<string, LiveTurn>();
  private readonly phaseListeners = new Map<string, Set<() => void>>();

  getPhase(sessionId: string): AgentLivePhase | undefined {
    return this.live.get(sessionId)?.phase;
  }

  subscribePhase(sessionId: string, listener: () => void): () => void {
    const listeners = this.phaseListeners.get(sessionId) ?? new Set();
    this.phaseListeners.set(sessionId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.phaseListeners.delete(sessionId);
    };
  }

  private notifyPhase(sessionId: string): void {
    this.phaseListeners.get(sessionId)?.forEach(listener => listener());
  }

  private updatePhase(event: AgentEvent): void {
    const { sessionId, turnId, timestamp: startedAt } = event;
    const turn = this.live.get(sessionId);
    if (event.type === 'turn_start') {
      if (event.backend === 'policy-ops') {
        this.live.set(sessionId, { turnId, phase: { kind: 'preparing', startedAt }, tools: new Map() });
      } else if (!this.live.delete(sessionId)) return;
    } else if (!turn || (turnId && turnId !== turn.turnId)) {
      return;
    } else if (event.type === 'turn_end') {
      if (!turnId && turn.turnId && turn.phase.kind !== 'stopping') return;
      this.live.delete(sessionId);
    } else if (turn.phase.kind === 'stopping') {
      return;
    } else if (event.type === 'turn_stopping') {
      turn.phase = { kind: 'stopping', startedAt };
    } else if (event.type === 'tool_execution') {
      if (event.phase === 'start') {
        turn.tools.set(event.toolCallId, { kind: 'executing', startedAt, toolName: event.toolName, toolCallId: event.toolCallId, hostId: event.hostId });
      } else if (!turn.tools.delete(event.toolCallId)) return;
      const first = turn.tools.values().next().value;
      turn.phase = first ? { ...first, count: turn.tools.size } : { kind: 'preparing', startedAt };
    } else {
      if (turn.tools.size > 0) return;
      const kind = event.type === 'model_call_start' ? 'model'
        : event.type === 'reasoning_delta' ? 'thinking'
        : event.type === 'model_delta' ? 'streaming'
        : event.type === 'step_end' ? 'preparing' : undefined;
      if (!kind || kind === turn.phase.kind) return;
      turn.phase = { kind, startedAt };
    }
    this.notifyPhase(sessionId);
  }

  private readonly events = new Map<string, AgentEvent[]>();
  private readonly compactions = new Map<string, CompactionTrace[]>();
  private readonly maxEvents: number;
  private readonly maxCompactions: number;

  constructor(
    maxEvents = DEFAULT_MAX_EVENTS,
    maxCompactions = Math.min(DEFAULT_MAX_COMPACTIONS, maxEvents),
  ) {
    this.maxEvents = Math.max(1, Math.floor(maxEvents));
    this.maxCompactions = Math.max(1, Math.floor(maxCompactions));
  }

  append(event: AgentEvent): void {
    const list = this.events.get(event.sessionId) ?? [];
    list.push(event);
    if (list.length > this.maxEvents) {
      list.splice(0, list.length - this.maxEvents);
    }
    this.events.set(event.sessionId, list);
    this.updatePhase(event);

    if (event.type === 'compaction') {
      const traces = this.compactions.get(event.sessionId) ?? [];
      traces.push(event.trace);
      if (traces.length > this.maxCompactions) {
        traces.splice(0, traces.length - this.maxCompactions);
      }
      this.compactions.set(event.sessionId, traces);
    }
  }

  getEvents(sessionId: string): readonly AgentEvent[] {
    return this.events.get(sessionId) ?? [];
  }

  getCompactions(sessionId: string): readonly CompactionTrace[] {
    return this.compactions.get(sessionId) ?? [];
  }

  exportTrace(sessionId: string): TraceExport {
    return {
      sessionId,
      events: [...(this.events.get(sessionId) ?? [])],
      compactions: [...(this.compactions.get(sessionId) ?? [])],
      exportedAt: Date.now(),
    };
  }

  clear(sessionId: string): void {
    this.events.delete(sessionId);
    this.compactions.delete(sessionId);
    if (this.live.delete(sessionId)) this.notifyPhase(sessionId);
  }
}

/** Process-wide trace store for harness debugging. */
export const globalTraceStore = new TraceStore();
