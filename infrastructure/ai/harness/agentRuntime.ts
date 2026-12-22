import { globalTraceStore } from './traceStore';
import { stopAgentTurn } from './agentStop';
import type { AgentBackend, AgentEvent, AgentEventListener } from './types';
import { ToolOutputStore } from './toolOutputStore';
import { ToolResultDedup } from './toolResultDedup';
import { SessionStateStore } from './sessionState';
import type {
  TurnDriver,
  TurnInput,
  TurnOutcome,
  TurnResult,
  TurnSteerInput,
  TurnSteerResult,
} from './turnDrivers/types';
import { globalTwoPassCompactionCache } from './twoPassCompaction';
import { globalOpsPlanStore } from './policy/planStore';
import { getGlobalPlanPersistence } from './policy/planPersistence';
import { getGlobalAuditLog } from './policy/auditLog';
import { redactSecretsForModel, redactSecretsInValueForModel, setReversibleModelPrivacy } from './modelSecretRedaction';
import { globalTerminalMonitorGuard } from './terminalMonitorGuard';
import { getBackendDescriptor } from './backendRegistry';
import { huntianBridge } from '../../services/huntianBridge';

let turnCounter = 0;

function nextTurnId(): string {
  turnCounter += 1;
  return `turn-${Date.now()}-${turnCounter}`;
}

function isFailedToolResult(result: string): boolean {
  try {
    const parsed = JSON.parse(result) as Record<string, unknown>;
    return parsed?.ok === false || typeof parsed?.error === 'string';
  } catch {
    return false;
  }
}

interface ActiveTurn {
  planId?: string;
  tools: Set<string>;
  turnId: string;
  backend: AgentBackend;
  driver: TurnDriver;
}

export interface AgentRuntimeOptions {
  drivers: TurnDriver[];
  traceStore?: typeof globalTraceStore;
  sessionStateStore?: SessionStateStore;
}

export class AgentRuntime {
  private readonly drivers = new Map<AgentBackend, TurnDriver>();
  private readonly listeners = new Set<AgentEventListener>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly activeTurnPromises = new Map<string, Promise<TurnResult>>();
  private readonly toolOutputStore = new ToolOutputStore();
  private readonly sessionStateStore: SessionStateStore;
  private readonly traceStore: typeof globalTraceStore;

  constructor(options: AgentRuntimeOptions) {
    for (const driver of options.drivers) {
      this.drivers.set(driver.backend, driver);
    }
    this.traceStore = options.traceStore ?? globalTraceStore;
    this.sessionStateStore = options.sessionStateStore ?? new SessionStateStore();
  }

  getToolOutputStore(chatSessionId: string): ToolOutputStore {
    void chatSessionId;
    return this.toolOutputStore;
  }

  getSessionStateStore(): SessionStateStore {
    return this.sessionStateStore;
  }

  clearChatSession(chatSessionId: string): void {
    setReversibleModelPrivacy(chatSessionId, false);
    void huntianBridge.get()?.aiPrivacyClearSession?.(chatSessionId).catch(() => {});
    this.toolOutputStore.prune(chatSessionId);
    this.sessionStateStore.clear(chatSessionId);
    this.traceStore.clear(chatSessionId);
    globalTwoPassCompactionCache.clear(chatSessionId);
    globalTerminalMonitorGuard.clearPrefix(`${chatSessionId}:`);
    // Stop persistence tracking BEFORE store.clear so the parked-change
    // notification cannot re-create deferred.json on its way out.
    getGlobalPlanPersistence()?.forgetSession(chatSessionId);
    globalOpsPlanStore.clear(chatSessionId);
    // Drops the in-memory ring after draining pending records — the ndjson
    // under memory/audit/ deliberately survives (huntianAgent.md §sessions).
    getGlobalAuditLog()?.clear(chatSessionId);
    // Chat GC = delete sessions/<id>/ (plan, deferred, todo, tool spills).
    void huntianBridge.get()?.huntianSessionDelete?.(chatSessionId).catch(() => {});
  }

  clearTerminalSession(terminalSessionId: string): void {
    this.toolOutputStore.pruneTerminalSessionEverywhere(terminalSessionId);
  }

  planTurnState(chatSessionId: string, planId: string): 'idle' | 'replying' | 'busy' {
    const turn = this.activeTurns.get(chatSessionId);
    if (!turn) return 'idle';
    return turn.backend === 'policy-ops' && turn.planId === planId && !turn.tools.size ? 'replying' : 'busy';
  }

  async waitForActiveTurn(chatSessionId: string): Promise<void> {
    await this.activeTurnPromises.get(chatSessionId)?.catch(() => {});
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async runTurn(input: TurnInput): Promise<TurnResult> {
    const driver = this.drivers.get(input.backend);
    if (!driver) {
      throw new Error(`No TurnDriver registered for backend "${input.backend}"`);
    }

    const chatSessionId = input.chatSessionId;
    if (globalOpsPlanStore.isEnding(chatSessionId) || this.activeTurnPromises.has(chatSessionId)) {
      const error = new Error(`Agent turn already in progress for session ${chatSessionId}`);
      (error as Error & { code?: string }).code = 'AGENT_TURN_BUSY';
      throw error;
    }

    const turnPromise = this.runTurnInternal(input, driver);
    this.activeTurnPromises.set(chatSessionId, turnPromise);
    try {
      return await turnPromise;
    } finally {
      if (this.activeTurnPromises.get(chatSessionId) === turnPromise) {
        this.activeTurnPromises.delete(chatSessionId);
      }
    }
  }

  private async runTurnInternal(input: TurnInput, driver: TurnDriver): Promise<TurnResult> {
    const turnId = nextTurnId();
    const chatSessionId = input.chatSessionId;
    const toolOutputStore = this.getToolOutputStore(chatSessionId);
    const toolResultDedup = new ToolResultDedup();
    toolResultDedup.beginTurn();
    const sessionStateStore = this.sessionStateStore;

    const descriptor = getBackendDescriptor(input.backend);
    if (descriptor.mergesUserGoal) {
      sessionStateStore.mergeFromUserGoal(chatSessionId, input.userText);
    }

    this.activeTurns.set(chatSessionId, {
      tools: new Set(),
      turnId,
      backend: input.backend,
      driver,
    });

    const toolCallMeta = new Map<string, { toolName: string; args: Record<string, unknown> }>();

    const emit = (
      partial: Omit<AgentEvent, 'turnId' | 'sessionId' | 'chatSessionId' | 'backend' | 'timestamp'>
        & Partial<Pick<AgentEvent, 'turnId' | 'sessionId' | 'chatSessionId' | 'backend' | 'timestamp'>>,
    ) => {
      let event = {
        id: partial.id,
        type: partial.type,
        sessionId: partial.sessionId ?? chatSessionId,
        chatSessionId: partial.chatSessionId ?? chatSessionId,
        backend: partial.backend ?? input.backend,
        timestamp: partial.timestamp ?? Date.now(),
        turnId: partial.turnId ?? turnId,
        ...partial,
      } as AgentEvent;

      if (event.type === 'tool_result') {
        event = {
          ...event,
          result: redactSecretsForModel(event.result, descriptor.scopedSecretRedaction ? chatSessionId : undefined),
        };
      }

      if (event.type === 'tool_call') {
        event = {
          ...event,
          args: redactSecretsInValueForModel(event.args, descriptor.scopedSecretRedaction ? chatSessionId : undefined),
        };
        toolCallMeta.set(event.toolCallId, {
          toolName: event.toolName,
          args: event.args,
        });
      }
      if (event.type === 'tool_result') {
        const toolResultIsError = event.isError || isFailedToolResult(event.result);
        const meta = toolCallMeta.get(event.toolCallId);
        const toolName = event.toolName ?? meta?.toolName;
        if (toolName) {
          // SDKs such as Claude omit names on results. Publish the same
          // per-turn correlation used below to downstream event consumers.
          event = { ...event, toolName };
          sessionStateStore.updateFromToolResult(
            chatSessionId,
            toolName,
            meta?.args,
            event.result,
            toolResultIsError,
          );
          if (
            !toolResultIsError
            && (toolName === 'session_close' || toolName === 'session.close')
            && typeof meta?.args.sessionId === 'string'
          ) {
            toolOutputStore.pruneTerminalSessionEverywhere(meta.args.sessionId);
          }
        }
      }
      if (event.type === 'model_delta' && event.text) {
        sessionStateStore.mergeFromAssistantContent(chatSessionId, event.text);
      }
      if (event.type === 'file_change' && event.status === 'completed') {
        sessionStateStore.mergeFileChanges(
          chatSessionId,
          event.changes.map(change => change.path),
        );
      }
      const active = this.activeTurns.get(chatSessionId);
      // Include meta calls: validation, approval and probe setup precede tool_execution.
      if (active?.turnId === turnId) {
        if (event.type === 'tool_call') active.tools.add(event.toolCallId);
        if (event.type === 'tool_result') active.tools.delete(event.toolCallId);
        if (event.type === 'tool_execution') {
          const key = 'execution:' + event.toolCallId;
          if (event.phase === 'start') active.tools.add(key);
          else active.tools.delete(key);
        }
      }
      if (active?.turnId === turnId && event.type === 'plan_update') {
        active.planId = event.planId;
        sessionStateStore.mergePlan(chatSessionId, event.items, event.planId);
      }

      this.traceStore.append(event);
      for (const listener of this.listeners) {
        listener(event);
      }
    };

    emit({
      id: `turn-start-${turnId}`,
      type: 'turn_start',
      backendLabel: descriptor.isExternalAgent
        ? ('agentConfig' in input ? input.agentConfig.name : undefined)
        : descriptor.label,
    } as AgentEvent);

    let reason: TurnResult['reason'] = 'completed';
    const outcome: TurnOutcome = {};

    try {
      await driver.run(input, {
        turnId,
        chatSessionId,
        sessionId: chatSessionId,
        backend: input.backend,
        signal: input.signal,
        emit,
        toolOutputStore,
        toolResultDedup,
        sessionStateStore,
        outcome,
      });
      if (input.signal.aborted) {
        reason = 'aborted';
      } else if (outcome.failed) {
        reason = 'error';
      }
    } catch (err) {
      reason = input.signal.aborted ? 'aborted' : 'error';
      emit({
        id: `turn-error-${turnId}`,
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        recoverable: false,
      } as AgentEvent);
      throw err;
    } finally {
      emit({
        id: `turn-end-${turnId}`,
        type: 'turn_end',
        reason,
      } as AgentEvent);
      this.activeTurns.delete(chatSessionId);
    }

    return { turnId, reason, ...(outcome.stepLimitReached ? { stepLimitReached: true } : {}) };
  }

  async stopTurn(chatSessionId: string, reason: 'user' | 'slash' = 'user'): Promise<void> {
    const active = this.activeTurns.get(chatSessionId);
    active?.driver.abort?.(chatSessionId);
    await stopAgentTurn({
      chatSessionId,
      reason,
      backend: active?.backend ?? 'policy-ops',
    });
    await this.waitForActiveTurn(chatSessionId);
  }

  async steerTurn(input: TurnSteerInput): Promise<TurnSteerResult> {
    const active = this.activeTurns.get(input.chatSessionId);
    if (!active) return { status: 'inactive' };
    if (!active.driver.steer) return { status: 'unsupported' };
    return active.driver.steer(input);
  }
}
