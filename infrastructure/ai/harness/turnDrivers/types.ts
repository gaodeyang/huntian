import type { ModelMessage } from 'ai';
import type {
  AIPermissionMode,
  AIToolIntegrationMode,
  AISession,
  ChatMessage,
  ChatMessageAttachment,
  ExternalAgentConfig,
  ProviderConfig,
  WebSearchConfig,
} from '../../types';
import type { ExecutorContext } from '../../agentBridge';
import type { AgentBackend, AgentEvent, AgentEventListener } from '../types';
import type { ToolOutputStore } from '../toolOutputStore';
import type { ToolResultDedup } from '../toolResultDedup';
import type { SessionStateStore } from '../sessionState';
import type { DefaultTargetSessionHint } from '../../sdkAgentAdapter';
import type { AgentStopBridge } from '../agentStop';

export interface TerminalSessionInfo {
  sessionId: string;
  hostId?: string;
  hostname: string;
  /** Server's own IP probed from SSH_CONNECTION — the memory scope key. */
  remoteIp?: string | null;
  remoteIpSource?: string | null;
  /** The machine's top-level group — the environment its memory belongs to. */
  environment?: string;
  label: string;
  os?: string;
  username?: string;
  protocol?: string;
  shellType?: string;
  deviceType?: string;
  connected: boolean;
  hostChain?: Array<{ hostId: string; label?: string; hostname?: string }>;
  activePortForwards?: Array<{
    ruleId: string;
    label?: string;
    type?: string;
    localPort?: number;
    status?: string;
  }>;
}

export interface TurnUiCallbacks {
  addMessageToSession: (sessionId: string, message: ChatMessage) => void;
  updateLastMessage: (sessionId: string, updater: (msg: ChatMessage) => ChatMessage) => void;
  updateMessageById: (sessionId: string, messageId: string, updater: (msg: ChatMessage) => ChatMessage) => void;
  reportStreamError: (sessionId: string, abortSignal: AbortSignal, err: unknown) => void;
  setStreamingForScope: (key: string, val: boolean) => void;
  getLatestSession?: (sessionId: string) => AISession | undefined;
  persistContextCompaction?: (
    sessionId: string,
    compaction: import('../../types').AISessionContextCompaction,
  ) => void;
  translate?: (key: string) => string;
}

export interface ExternalTurnContext {
  delegationTag?: string;
  existingSessionId?: string;
  updateExternalSessionId?: (sessionId: string, externalSessionId: string | undefined) => void;
  historyMessages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  terminalSessions: TerminalSessionInfo[];
  defaultTargetSession?: DefaultTargetSessionHint;
  providers: ProviderConfig[];
  selectedAgentModel?: string;
  toolIntegrationMode: AIToolIntegrationMode;
  selectedUserSkillSlugs?: string[];
  permissionMode: AIPermissionMode;
}

export interface PolicyOpsTurnContext {
  activeProvider: ProviderConfig | undefined;
  activeModelId: string;
  reasoningEffort?: string;
  scopeType: 'terminal' | 'workspace' | 'global';
  agentKind?: import('../../agentKinds').AgentKind;
  allowedCapabilityIds?: readonly string[];
  scopeTargetId?: string;
  scopeLabel?: string;
  globalPermissionMode: AIPermissionMode;
  permissionMode?: AIPermissionMode;
  commandBlocklist?: string[];
  commandTimeout?: number;
  responseIdleTimeout?: number;
  terminalSessions: TerminalSessionInfo[];
  webSearchConfig?: WebSearchConfig | null;
  getExecutorContext?: () => ExecutorContext;
  autoTitleSession: (sessionId: string, text: string) => void;
  titleText?: string;
  selectedUserSkillSlugs?: string[];
  forceCompaction?: boolean;
  /**
   * What the operator already approved, for a turn nobody is watching.
   *
   * A call inside this scope is allowed without a card: the operator's card
   * said "this machine, these expectations", and the agent's individual
   * commands on that machine are covered by it. A call outside the scope is
   * refused rather than asked, because there is nobody to ask.
   *
   * The scope belongs to the turn: it is created with the turn and dies with
   * it, so an approval can never travel to another run.
   */
  scopeGrant?: {
    planId: string;
    stepId: string;
    /** The machine the turn may touch. */
    hostId: string;
    /** The capabilities it may use on it. */
    capabilityIds: readonly string[];
  };
  /**
   * A turn nobody is watching: no questions, no plan proposals.
   *
   * The architecture executor runs a turn inside a machine's own window while
   * the operator watches the terminal, not a chat. There is no transcript to
   * hold a question or a proposal, so both are left out of the surface and the
   * turn reports instead of asking.
   */
  unattended?: boolean;
  /**
   * Present only for plugin-host delegated turns (`plugin-agent:*` sessions).
   * Main-process model leases bind the request identity to this tag, so the
   * driver must stamp it onto every delegated model request.
   */
  delegationTag?: string;
}

export interface PolicyOpsTurnInput {
  backend: 'policy-ops';
  chatSessionId: string;
  sendScopeKey: string;
  userText: string;
  signal: AbortSignal;
  currentSession: AISession | undefined;
  assistantMsgId: string;
  context: PolicyOpsTurnContext;
  attachments?: ChatMessageAttachment[];
  maxIterations: number;
  bridge?: AgentStopBridge | null;
  ui: TurnUiCallbacks;
}

export interface ExternalTurnInput {
  backend: 'external-sdk';
  chatSessionId: string;
  assistantMsgId: string;
  userText: string;
  signal: AbortSignal;
  agentConfig: ExternalAgentConfig;
  attachedImages: Array<{ base64Data: string; mediaType: string; filename?: string; filePath?: string }>;
  context: ExternalTurnContext;
  bridge?: Record<string, (...args: unknown[]) => unknown> | null;
  ui: TurnUiCallbacks;
}

export type TurnInput = PolicyOpsTurnInput | ExternalTurnInput;

export interface TurnResult {
  turnId: string;
  reason: 'completed' | 'aborted' | 'error';
  /**
   * The turn ran out of tool-use steps with work still to do.
   *
   * The turn did not fail and it did not finish: it stopped because its
   * budget ran out. A caller that has to report the turn's outcome — an
   * unattended run that has to say whether a machine was configured — cannot
   * read that off `reason`, which says 'completed' either way.
   */
  stepLimitReached?: boolean;
}

export type TurnSteerFailureReason =
  | 'not-steerable'
  | 'busy'
  | 'inactive'
  | 'unsupported'
  | 'cancelled'
  | 'failed';

export type TurnSteerResult =
  | { status: 'accepted'; assistantMessageId: string }
  | {
      status: TurnSteerFailureReason;
      message?: string;
      turnKind?: 'review' | 'compact';
    };

export interface TurnSteerInput {
  chatSessionId: string;
  userMessageId: string;
  userText: string;
  prompt: string;
  attachments?: ChatMessageAttachment[];
  attachedImages: Array<{
    base64Data: string;
    mediaType: string;
    filename?: string;
    filePath?: string;
  }>;
}

/**
 * What the turn came to, in more detail than the reason alone.
 *
 * The driver fills it in while it runs and the runtime reads it afterwards,
 * so the two can talk without the driver having to change what it returns.
 */
export interface TurnOutcome {
  /** The driver already reported a failure to the UI and returned without throwing. */
  failed?: boolean;
  /** The turn ran out of tool-use steps with work still to do. */
  stepLimitReached?: boolean;
}

export interface TurnDriverContext {
  turnId: string;
  chatSessionId: string;
  sessionId: string;
  backend: AgentBackend;
  signal: AbortSignal;
  emit: (event: Omit<AgentEvent, 'turnId' | 'sessionId' | 'chatSessionId' | 'backend' | 'timestamp'> & Partial<Pick<AgentEvent, 'turnId' | 'sessionId' | 'chatSessionId' | 'backend' | 'timestamp'>>) => void;
  toolOutputStore: ToolOutputStore;
  toolResultDedup: ToolResultDedup;
  sessionStateStore: SessionStateStore;
  onEvent?: AgentEventListener;
  /** What the turn came to; the driver writes to it. */
  outcome?: TurnOutcome;
}

export interface TurnDriver {
  readonly backend: AgentBackend;
  run(input: TurnInput, ctx: TurnDriverContext): Promise<void>;
  steer?(input: TurnSteerInput): Promise<TurnSteerResult>;
  abort?(chatSessionId: string): void;
}

export interface PrepareStepContextInput {
  messages: ModelMessage[];
  stepNumber: number;
  sessionId: string;
  chatSessionId?: string;
  providerId?: string | null;
  modelId?: string | null;
  contextWindow?: number;
  reservedTokens?: number;
  maxOutputTokens?: number;
  protectRecentMessages?: number;
  toolOutputStore?: ToolOutputStore;
  runtimeContext: import('../runtimeContext').AgentRuntimeContext;
  onEvent?: AgentEventListener;
}
