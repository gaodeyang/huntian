/**
 * One machine's turn: 浑天 working inside the machine's own window.
 *
 * An architecture run is not a rollout. A rollout replays a frozen command; an
 * architecture run gives each machine an *expectation* and asks the agent to
 * work out how to meet it. So the unit of work here is a turn, not a command,
 * and the turn is what the operator's card authorised: a machine, a role and a
 * list of requirements.
 *
 * The turn is unattended. Nobody is sitting in a chat, so it may not ask a
 * question and it may not propose a plan — a question with nobody to answer it
 * would hang, and a proposal with nobody to approve it would be a lie. What it
 * may do is work on the one machine the approval named, with the short list of
 * capabilities a machine can be configured with. That list is the scope grant,
 * and it is born with the turn: an approval can never travel to another run.
 *
 * The transcript lives here rather than in the chat panel, because there is no
 * chat panel: the operator watches the terminal, not a conversation. What the
 * turn said is kept as one paragraph — the window's caption — so the operator
 * can read what the agent claims it did.
 */

import { generateId, getHuntianBridge } from '../../infrastructure/ai/aiChatStreamingSupport';
import { SIDEBAR_AGENT_KIND } from '../../infrastructure/ai/agentKinds';
import { getAgentRuntime } from '../../infrastructure/ai/harness/globalAgentRuntime';
import { BUILTIN_POLICY_OPS_AGENT_ID } from '../../infrastructure/ai/harness/backendRegistry';
import type {
  PolicyOpsTurnInput,
  TurnResult,
  TurnUiCallbacks,
} from '../../infrastructure/ai/harness/turnDrivers/types';
import type { AISession, ChatMessage, ProviderConfig } from '../../infrastructure/ai/types';
import {
  STORAGE_KEY_AI_ACTIVE_MODEL,
  STORAGE_KEY_AI_ACTIVE_PROVIDER,
  STORAGE_KEY_AI_AGENT_MODEL_MAP,
  STORAGE_KEY_AI_AGENT_PROVIDER_MAP,
  STORAGE_KEY_AI_MAX_ITERATIONS,
  STORAGE_KEY_AI_PROVIDERS,
} from '../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../infrastructure/persistence/localStorageAdapter';
import {
  ARCHITECTURE_EXECUTION_CAPABILITIES,
  ARCHITECTURE_MAX_STEPS,
  buildArchitectureExecutionPrompt,
  buildArchitectureExecutionScope,
  extractArchitectureReport,
} from '../../domain/architectureExecution';
import type { ArchitectureRequirement } from '../../domain/models/architecture';
import { readCommandBlocklistSetting } from './commandBlocklistSettings';
import { resolveAgentProviderSelection } from './agentModelSelection';

/** What the turn is about, and where it runs. */
export interface ArchitectureTurnInput {
  /** The chat session the turn runs in — one per machine. */
  chatSessionId: string;
  /** The plan the operator approved. */
  planId: string;
  /** The plan's step for this machine. */
  stepId: string;
  /** The machine the turn may touch. */
  hostId: string;
  /** The machine's name, the way the operator wrote it. */
  hostLabel: string;
  /** Where the machine is. */
  hostname: string;
  /** The business the machine serves. */
  unitName: string;
  /** What the machine does for that business. */
  role: string;
  /** What the machine is expected to have. */
  requirements: readonly ArchitectureRequirement[];
  /** The window the machine was opened in. */
  sessionId: string;
  /** The goal the operator gave the run, when they gave one. */
  goal?: string;
  /** Stops the turn when the operator stops the run. */
  signal: AbortSignal;
}

/** What the turn came to. */
export interface ArchitectureTurnResult {
  ok: boolean;
  /** 浑天's own paragraph about the machine. */
  message: string;
  /** Why the turn failed, when it did. */
  error?: string;
}

/** The seams the app fills in; the tests replace them. */
export interface ArchitectureTurnDeps {
  /** Injected in tests; the app reads the configured provider. */
  resolveProvider?: () => { provider: ProviderConfig; modelId: string } | null;
  /** Injected in tests; the app runs the turn through the agent runtime. */
  runTurn?: (input: PolicyOpsTurnInput) => Promise<TurnResult>;
  /** Injected in tests; the app reads the operator's own settings. */
  readSettings?: () => ArchitectureTurnSettings;
}

/** The operator's settings, as the turn honours them. */
export interface ArchitectureTurnSettings {
  /**
   * The operator's own tool-use limit, when they have set one.
   *
   * A limit the operator chose for themselves outranks the fleet's default:
   * an unattended turn with a shell is exactly what a low limit is for.
   */
  maxIterations?: number;
  commandBlocklist?: string[];
}

/**
 * The transcript of a turn nobody is watching.
 *
 * The turn writes its answer into an assistant message, the way a chat does;
 * the panel reads it back afterwards. Nothing here is persisted: a run is a
 * run, and the window's caption is the record.
 */
class TurnTranscript {
  private readonly messages: ChatMessage[] = [];
  private failure: string | undefined;

  addMessageToSession = (_sessionId: string, message: ChatMessage): void => {
    this.messages.push(message);
  };

  updateLastMessage = (_sessionId: string, updater: (msg: ChatMessage) => ChatMessage): void => {
    const last = this.messages[this.messages.length - 1];
    if (!last) return;
    this.messages[this.messages.length - 1] = updater(last);
  };

  updateMessageById = (
    _sessionId: string,
    messageId: string,
    updater: (msg: ChatMessage) => ChatMessage,
  ): void => {
    const index = this.messages.findIndex(message => message.id === messageId);
    if (index < 0) return;
    this.messages[index] = updater(this.messages[index]);
  };

  reportStreamError = (_sessionId: string, _signal: AbortSignal, err: unknown): void => {
    this.failure = err instanceof Error ? err.message : String(err);
  };

  setStreamingForScope = (): void => {
    // The window is the visible progress; the panel does not show a cursor.
  };

  /** The assistant's last paragraph. */
  get answer(): string {
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const message = this.messages[index];
      if (message.role === 'assistant' && message.content.trim()) return message.content.trim();
    }
    return '';
  }

  /**
   * The assistant's report.
   *
   * The answer may carry the model's reasoning inline; the report is the
   * answer without it, and it is the report that becomes the caption.
   */
  get report(): string {
    return extractArchitectureReport(this.answer);
  }

  get error(): string | undefined {
    return this.failure;
  }
}

/**
 * The provider the turn runs on.
 *
 * The chat panel normally syncs the operator's providers to the main process
 * before it sends. The fleet panel is a different door, so the turn does the
 * sync itself: without it the main process would not know the endpoint, and
 * the failure would surface as an opaque network error.
 */
async function syncProviders(): Promise<void> {
  const bridge = getHuntianBridge();
  if (!bridge?.aiSyncProviders) return;
  const providers = localStorageAdapter.read<ProviderConfig[]>(STORAGE_KEY_AI_PROVIDERS) ?? [];
  if (providers.length === 0) return;
  await bridge.aiSyncProviders(providers);
}

/** The provider and the model, straight from the operator's own settings. */
function readConfiguredProvider(): { provider: ProviderConfig; modelId: string } | null {
  const selection = resolveAgentProviderSelection({
    providers: localStorageAdapter.read<ProviderConfig[]>(STORAGE_KEY_AI_PROVIDERS) ?? [],
    activeProviderId: localStorageAdapter.readString(STORAGE_KEY_AI_ACTIVE_PROVIDER) ?? '',
    activeModelId: localStorageAdapter.readString(STORAGE_KEY_AI_ACTIVE_MODEL) ?? '',
    agentProviderMap: localStorageAdapter.read<Record<string, string>>(STORAGE_KEY_AI_AGENT_PROVIDER_MAP) ?? {},
    agentModelMap: localStorageAdapter.read<Record<string, string>>(STORAGE_KEY_AI_AGENT_MODEL_MAP) ?? {},
    agentId: BUILTIN_POLICY_OPS_AGENT_ID,
  });
  if (!selection.provider || !selection.provider.enabled || !selection.modelId) return null;
  return { provider: selection.provider, modelId: selection.modelId };
}

/** The operator's own limits, so the turn behaves like the chat does. */
function readTurnSettings(): ArchitectureTurnSettings {
  const maxIterations = localStorageAdapter.readNumber(STORAGE_KEY_AI_MAX_ITERATIONS);
  return {
    ...(maxIterations != null ? { maxIterations } : {}),
    commandBlocklist: readCommandBlocklistSetting(),
  };
}

/**
 * Runs one machine's turn and reports what came of it.
 *
 * A machine that fails is one machine's problem: the turn reports the failure
 * rather than throwing, so the rest of the run continues.
 */
export async function runArchitectureTurn(
  input: ArchitectureTurnInput,
  deps: ArchitectureTurnDeps = {},
): Promise<ArchitectureTurnResult> {
  const resolveProvider = deps.resolveProvider ?? readConfiguredProvider;
  const runTurn = deps.runTurn ?? (turn => getAgentRuntime().runTurn(turn));

  // The provider is read first: without one there is nothing to do, and the
  // operator's settings do not matter to a turn that will never run.
  const configured = resolveProvider();
  if (!configured) {
    return {
      ok: false,
      message: '',
      error: 'No AI provider is configured, so the machine could not be configured.',
    };
  }

  const settings = deps.readSettings?.() ?? readTurnSettings();

  await syncProviders().catch(() => undefined);

  const transcript = new TurnTranscript();
  const assistantMsgId = generateId();
  const scope = buildArchitectureExecutionScope({
    planId: input.planId,
    stepId: input.stepId,
    hostId: input.hostId,
  });
  const prompt = buildArchitectureExecutionPrompt({
    hostLabel: input.hostLabel,
    hostname: input.hostname,
    unitName: input.unitName,
    role: input.role,
    requirements: input.requirements,
    ...(input.goal ? { goal: input.goal } : {}),
  });
  const session = {
    sessionId: input.sessionId,
    hostId: input.hostId,
    hostname: input.hostname,
    label: input.hostLabel,
    connected: true,
  };
  const now = Date.now();
  const currentSession: AISession = {
    id: input.chatSessionId,
    title: input.hostLabel,
    agentId: BUILTIN_POLICY_OPS_AGENT_ID,
    scope: { type: 'terminal', targetId: input.sessionId, hostIds: [input.hostId] },
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
  const ui: TurnUiCallbacks = {
    addMessageToSession: transcript.addMessageToSession,
    updateLastMessage: transcript.updateLastMessage,
    updateMessageById: transcript.updateMessageById,
    reportStreamError: transcript.reportStreamError,
    setStreamingForScope: transcript.setStreamingForScope,
    getLatestSession: () => currentSession,
  };

  try {
    const result = await runTurn({
      backend: 'policy-ops',
      chatSessionId: input.chatSessionId,
      sendScopeKey: `terminal:${input.sessionId}`,
      userText: prompt,
      signal: input.signal,
      currentSession,
      assistantMsgId,
      maxIterations: settings.maxIterations ?? ARCHITECTURE_MAX_STEPS,
      ui,
      context: {
        activeProvider: configured.provider,
        activeModelId: configured.modelId,
        scopeType: 'terminal',
        scopeTargetId: input.sessionId,
        scopeLabel: input.hostLabel,
        globalPermissionMode: 'confirm',
        permissionMode: 'confirm',
        terminalSessions: [session],
        agentKind: SIDEBAR_AGENT_KIND,
        allowedCapabilityIds: ARCHITECTURE_EXECUTION_CAPABILITIES,
        scopeGrant: scope,
        unattended: true,
        autoTitleSession: () => undefined,
        ...(settings.commandBlocklist ? { commandBlocklist: settings.commandBlocklist } : {}),
        getExecutorContext: () => ({ sessions: [session] }),
      },
    });

    if (result.reason === 'aborted') {
      return { ok: false, message: '', error: 'The run was stopped before this machine was configured.' };
    }
    if (transcript.error || result.reason === 'error') {
      return { ok: false, message: transcript.report, error: transcript.error || 'The agent failed before verification completed.' };
    }
    const report = transcript.report;
    if (result.stepLimitReached) {
      // The agent was still working when its budget ran out. Whatever it last
      // said is a note in passing, not a report, and the machine has not been
      // shown to meet the expectation — so the machine has not met it.
      return {
        ok: false,
        message: report,
        error: '浑天 ran out of steps before it could finish configuring this machine.',
      };
    }
    if (!report) {
      return { ok: false, message: '', error: '浑天 said nothing about this machine.' };
    }
    return { ok: true, message: report };
  } catch (error) {
    return {
      ok: false,
      message: transcript.report,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
