import type { CodebuddyAdvancedOptions } from '../../infrastructure/ai/types';
import type { OpsPlan, ParkedQuestion } from '../../infrastructure/ai/harness/policy/planStore';

declare global {
  /** The persisted `sessions/<chatSessionId>/plan.json` record (spec.md §3.1). */
  interface HuntianAgentPlanRecord {
    plan: OpsPlan;
    /** Ownership claim — the owning window's webContents id. */
    ownerWindowId?: number;
    heartbeatAt?: number;
    reconciledAt?: number;
  }

  /** One NDJSON line of `memory/audit/<chatSessionId>.ndjson`. */
  type HuntianAgentAuditRecord = Record<string, unknown>;

  /** The agent-domain settings file — one authority for agent config. */
  interface HuntianAgentSettings {
    v: number;
    permissionMode: string;
    memory: {
      enabled: boolean;
      userIndexBudget: number;
      hostIndexBudget: number;
      recallTopN: number;
    };
    instructionsBudget: number;
    subagents: { maxDepth: number; maxConcurrent: number };
  }

  /**
   * One MCP server registration (spec.md §8.1).
   *
   * A config value is either a literal string or a `{ secretRef }` handle —
   * the plaintext never crosses into the renderer.
   */
  type HuntianMcpConfigValue = string | { secretRef: string };

  interface HuntianMcpServerConfig {
    name: string;
    transport: 'stdio' | 'http';
    command?: string;
    args?: string[];
    env?: Record<string, HuntianMcpConfigValue>;
    url?: string;
    headers?: Record<string, HuntianMcpConfigValue>;
    enabled?: boolean;
  }

  /** The last successful `tools/list` for one server, cached on disk. */
  interface HuntianMcpToolCache {
    fetchedAt: number;
    tools: Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
      annotations?: Record<string, unknown>;
    }>;
  }

  /** A parsed `agents/<name>.md` role definition. */
  interface HuntianAgentDefinition {
    name: string;
    description: string;
    tools: string[];
    maxDepth?: number;
    instruction: string;
  }

  /** A resolved memory scope (huntianAgent.md §acquiring-the-server-ip). */
  interface HuntianMemoryScope {
    scopeKey: string;
    kind: 'ip4' | 'ip6' | 'host';
    canonical: string;
    serverIp?: string;
    hostname?: string;
    /**
     * The machine's top-level group — the environment its memory belongs to.
     * Empty for the machines that belong to no group.
     */
    environment?: string;
    source: 'ssh-connection' | 'socket-direct' | 'host-fallback';
    resolvedAt: number;
  }

  /** One `memory/**\/memories/mem_*.md` entry. */
  interface HuntianMemoryEntry {
    id: string;
    kind: 'fact' | 'procedure' | 'preference' | 'feedback';
    description: string;
    confidence: number;
    pinned: boolean;
    rev: number;
    supersedes: string | null;
    tags: { hostIds: string[]; hostnames: string[]; capabilityIds: string[] };
    source: { agentId: string; chatSessionId?: string; turnId?: string; at: number };
    hits: number;
    lastHitAt: number | null;
    expiresAt: number | null;
    body: string;
    filename?: string;
  }

  type HuntianMemoryWriteResult =
    | { accepted: true; id: string; target: string; deduped?: boolean }
    | { accepted: false; reason: 'invalid_fields' | 'secret_detected' | 'index_full' | 'invalid_scope'; message: string };

  interface HuntianMemoryRecallHit extends HuntianMemoryEntry {
    target: string;
    match: 'ip' | 'hostname' | 'host-id' | 'previous' | 'user' | 'environment';
    score: number | null;
    superseded: boolean;
  }

  interface HuntianMemoryInjection {
    user: { heading: string; text: string };
    /** The environment's shared layer, when the turn belongs to one. */
    environment: { scopeKey: string; heading: string; text: string } | null;
    host: { scopeKey: string; match: string; heading: string; text: string } | null;
  }

  interface HuntianMemoryPartition {
    target: string;
    heading: string;
    meta: Record<string, unknown> | null;
    entries: Array<HuntianMemoryEntry & { superseded: boolean; expired: boolean }>;
  }

  /** One proposal in `skills/_proposed/`. */
  interface HuntianProposedSkill {
    slug: string;
    name: string;
    description: string;
    proposedAt: number;
    expired: boolean;
  }

  /** One `policy/rules.json` entry (mirror of the renderer PermissionRule). */
  interface HuntianPermissionRule {
    id: string;
    behavior: 'allow' | 'deny' | 'ask';
    capabilityId?: string;
    target?: string;
    /** Host ids this rule never applies to (exempts a canary from a group rule). */
    exceptHosts?: string[];
    commandPattern?: string;
    chatSessionId?: string;
    reason?: string;
    priority?: number;
    builtin?: boolean;
    args?: Record<string, string | number | boolean>;
  }

  interface HuntianBridge {
    // HuntianAgent session + audit stores (<userData>/HuntianAgent/)
    huntianSessionGetPlan?(chatSessionId: string): Promise<{ ok: boolean; record?: HuntianAgentPlanRecord | null; callerWindowId?: number; error?: string }>;
    huntianSessionSetPlan?(chatSessionId: string, record: Partial<HuntianAgentPlanRecord>): Promise<{ ok: boolean; record?: HuntianAgentPlanRecord; error?: string }>;
    huntianSessionClaimPlan?(chatSessionId: string): Promise<{ ok: boolean; reason?: 'no-plan' | 'owned'; ownerWindowId?: number; heartbeatAt?: number; callerWindowId?: number; error?: string }>;
    huntianSessionPlanHeartbeat?(chatSessionId: string): Promise<{ ok: boolean; reason?: 'not-owner'; ownerWindowId?: number; heartbeatAt?: number; error?: string }>;
    huntianSessionReleasePlan?(chatSessionId: string): Promise<{ ok: boolean; reason?: 'not-owner'; error?: string }>;
    huntianSessionListPlans?(): Promise<{ ok: boolean; entries?: Array<{ chatSessionId: string; record: HuntianAgentPlanRecord }>; error?: string }>;
    huntianSessionGetDeferred?(chatSessionId: string): Promise<{ ok: boolean; questions?: ParkedQuestion[] | null; error?: string }>;
    huntianSessionSetDeferred?(chatSessionId: string, questions: ParkedQuestion[]): Promise<{ ok: boolean; error?: string }>;
    huntianSessionGetTodo?(chatSessionId: string): Promise<{ ok: boolean; todo?: unknown; error?: string }>;
    huntianSessionSetTodo?(chatSessionId: string, todo: unknown): Promise<{ ok: boolean; error?: string }>;
    huntianSessionDelete?(chatSessionId: string): Promise<{ ok: boolean; error?: string }>;
    huntianAuditAppend?(chatSessionId: string, records: HuntianAgentAuditRecord[]): Promise<{ ok: boolean; appended?: number; error?: string }>;
    huntianAuditRead?(chatSessionId: string): Promise<{ ok: boolean; records?: HuntianAgentAuditRecord[]; error?: string }>;
    huntianAuditExport?(chatSessionId: string): Promise<{ ok: boolean; filePath?: string; recordCount?: number; error?: string }>;
    huntianAuditPrune?(): Promise<{ ok: boolean; removed?: number; error?: string }>;

    // Agent-domain settings (<userData>/HuntianAgent/settings.json).
    huntianAgentGetSettings?(): Promise<{ ok: boolean; settings?: HuntianAgentSettings; error?: string }>;
    huntianAgentSetSettings?(patch: Partial<HuntianAgentSettings>): Promise<{ ok: boolean; settings?: HuntianAgentSettings; error?: string }>;

    // Subagent role definitions (<userData>/HuntianAgent/agents/<name>.md).
    huntianAgentListAgentDefs?(): Promise<{ ok: boolean; definitions?: HuntianAgentDefinition[]; error?: string }>;
    huntianAgentGetAgentDef?(name: string): Promise<{ ok: boolean; definition?: HuntianAgentDefinition | null; error?: string }>;

    // Long-term memory (<userData>/HuntianAgent/memory/).
    huntianMemoryPropose?(input: {
      target?: 'user' | 'environment' | string;
      scope?: HuntianMemoryScope;
      /** The environment a proposal belongs to — the machine's top-level group. */
      environment?: string;
      kind?: HuntianMemoryEntry['kind'];
      description?: string;
      body?: string;
      confidence?: number;
      pinned?: boolean;
      supersedes?: string;
      expiresAt?: number | null;
      tags?: Partial<HuntianMemoryEntry['tags']>;
      source?: { agentId?: string; chatSessionId?: string; turnId?: string };
    }): Promise<{ ok: boolean; result?: HuntianMemoryWriteResult; error?: string }>;
    huntianMemoryUpdate?(input: {
      id: string;
      target?: string;
      /** The environment the entry must belong to; another one is refused. */
      environment?: string;
      description?: string;
      body?: string;
      kind?: HuntianMemoryEntry['kind'];
      confidence?: number;
      pinned?: boolean;
      supersedes?: string | null;
      expiresAt?: number | null;
      tags?: Partial<HuntianMemoryEntry['tags']>;
      actor?: 'agent' | 'user' | 'runtime';
    }): Promise<{ ok: boolean; result?: HuntianMemoryWriteResult; error?: string }>;
    huntianMemoryRecall?(query: {
      query?: string;
      id?: string;
      serverIp?: string;
      hostname?: string;
      hostId?: string;
      environment?: string;
      topN?: number;
    }): Promise<{ ok: boolean; entries?: HuntianMemoryRecallHit[]; reason?: string; error?: string }>;
    huntianMemoryInjection?(query: { serverIp?: string; hostname?: string; hostId?: string; environment?: string }): Promise<{ ok: boolean; injection?: HuntianMemoryInjection; error?: string }>;
    huntianMemoryList?(target?: string): Promise<{ ok: boolean; partitions?: HuntianMemoryPartition[]; error?: string }>;
    huntianMemoryRemove?(id: string, target?: string): Promise<{ ok: boolean; result?: { ok: boolean; id?: string; target?: string; reason?: string; message?: string }; error?: string }>;
    huntianMemoryClear?(target: string): Promise<{ ok: boolean; result?: { ok: boolean; removed?: number; reason?: string; message?: string }; error?: string }>;
    huntianMemoryBindHost?(binding: { hostId: string; hostLabel?: string; scope: HuntianMemoryScope; hostname?: string; environment?: string }): Promise<{ ok: boolean; result?: { ok: boolean; reason?: string; message?: string }; error?: string }>;
    /** Derives the scopeKey grammar in one place (main process scopeKey.cjs). */
    huntianMemoryResolveScope?(hint: { serverIp?: string | null; hostId?: string; hostname?: string; source?: string; environment?: string }): Promise<{ ok: boolean; scope?: HuntianMemoryScope; error?: string }>;
    huntianMemoryPrune?(): Promise<{ ok: boolean; result?: unknown; error?: string }>;

    // INSTRUCTIONS.md — human-owned standing prompt.
    huntianInstructionsGet?(): Promise<{ ok: boolean; text?: string | null; error?: string }>;
    huntianInstructionsSet?(text: string): Promise<{ ok: boolean; text?: string | null; error?: string }>;
    huntianInstructionsInjection?(budget?: number): Promise<{ ok: boolean; text?: string | null; error?: string }>;

    // skills/_proposed — agent proposes, human publishes.
    huntianSkillsListProposed?(): Promise<{ ok: boolean; proposals?: HuntianProposedSkill[]; error?: string }>;
    huntianSkillsPropose?(proposal: { slug: string; content: string; name?: string; description?: string }): Promise<{ ok: boolean; result?: { accepted: boolean; slug?: string; proposedAt?: number; reason?: string; message?: string }; error?: string }>;
    huntianSkillsPublishProposed?(slug: string): Promise<{ ok: boolean; result?: { published: boolean; slug?: string; reason?: string; message?: string }; error?: string }>;
    huntianSkillsDismissProposed?(slug: string): Promise<{ ok: boolean; result?: { dismissed: boolean; slug?: string; reason?: string; message?: string }; error?: string }>;
    huntianSkillsPruneProposed?(): Promise<{ ok: boolean; pruned?: string[]; error?: string }>;

    // policy/rules.json — operator-owned permission rules.
    huntianPolicyLoad?(): Promise<{ ok: boolean; rules?: HuntianPermissionRule[]; removedBuiltins?: string[]; error?: string }>;
    huntianPolicySave?(rules: HuntianPermissionRule[], removedBuiltins?: string[]): Promise<{ ok: boolean; rules?: HuntianPermissionRule[]; removedBuiltins?: string[]; error?: string }>;
    huntianPolicyDeleteBuiltin?(ruleId: string, confirmed: boolean, reason?: string): Promise<{ ok: boolean; result?: {
      rules?: HuntianPermissionRule[];
      removedBuiltinIds?: string[];
      auditRecord?: { ruleId: string; action: 'builtin-deny-removed'; removedRule: HuntianPermissionRule; reason?: string; at: number };
      error?: 'not-confirmed' | 'not-found';
    }; error?: string }>;

    // exports/ — redacted, audited memory bundles.
    huntianExportMemory?(chatSessionId?: string, target?: string): Promise<{ ok: boolean; filePath?: string; fileName?: string; partitionCount?: number; entryCount?: number; error?: string }>;

    // MCP servers (spec.md §8.1) — registrations, tool cache, stdio + http transports.
    huntianMcpListServers?(): Promise<{ ok: boolean; servers?: HuntianMcpServerConfig[]; error?: string }>;
    huntianMcpSetServers?(servers: HuntianMcpServerConfig[]): Promise<{ ok: boolean; servers?: HuntianMcpServerConfig[]; error?: string }>;
    huntianMcpReadToolCache?(serverName: string): Promise<{ ok: boolean; cache?: HuntianMcpToolCache | null; error?: string }>;
    huntianMcpWriteToolCache?(serverName: string, tools: HuntianMcpToolCache['tools']): Promise<{ ok: boolean; error?: string }>;
    huntianMcpOpenStdio?(serverName: string): Promise<{ ok: boolean; handle?: string; serverName?: string; error?: string }>;
    huntianMcpCloseStdio?(handle: string): Promise<{ ok: boolean; error?: string }>;
    huntianMcpHttpRequest?(serverName: string, request: {
      url: string;
      method?: 'GET' | 'POST' | 'DELETE';
      headers?: Record<string, string>;
      body?: string;
    }): Promise<{ ok: boolean; status?: number; headers?: Record<string, string>; body?: string; error?: string }>;
    huntianMcpPutSecret?(value: string): Promise<{ ok: boolean; secretRef?: string; error?: string }>;
    huntianMcpDeleteSecret?(secretRef: string): Promise<{ ok: boolean; error?: string }>;
    /** Writes one JSON-RPC message into a spawned stdio server. */
    huntianMcpStdioWrite?(handle: string, payload: unknown): boolean;
    /** Subscribes to the stdio server's stdout lines. Returns an unsubscribe. */
    huntianMcpStdioSubscribe?(handle: string, listener: (line: string) => void): () => void;
    /** Fires when the stdio server exits or the channel fails. Returns an unsubscribe. */
    huntianMcpStdioOnExit?(handle: string, listener: (info: { code: number | null; signal: string | null; error?: string }) => void): () => void;
    huntianMcpStdioClose?(handle: string): boolean;

    // AI / external agents
    aiPrivacyStatus?(): Promise<{ ok: boolean; enabled?: boolean; error?: string }>;
    aiPrivacyTransform?(request: { chatSessionId: string; operation: 'redact' | 'restore'; value: unknown }): Promise<{ ok: boolean; value?: unknown; error?: string }>;
    aiPrivacyClearSession?(chatSessionId: string): Promise<{ ok: boolean; error?: string }>;
    aiSyncProviders?(providers: Array<{ id: string; providerId: string; apiKey?: string; baseURL?: string; enabled: boolean }>): Promise<{ ok: boolean }>;
    aiChatStream?(requestId: string, url: string, headers?: Record<string, string>, body?: string, providerId?: string, idleTimeoutMs?: number): Promise<{ ok: boolean; statusCode?: number; statusText?: string; error?: string; aborted?: boolean }>;
    aiChatCancel?(requestId: string): Promise<boolean>;
    aiFetch?(url: string, method?: string, headers?: Record<string, string>, body?: string, providerId?: string, skipHostCheck?: boolean, followRedirects?: boolean, skipTLSVerify?: boolean): Promise<{ ok: boolean; status?: number; data: string; error?: string }>;
    aiAllowlistAddHost?(baseURL: string): Promise<{ ok: boolean; error?: string }>;
    aiExec?(sessionId: string, command: string, chatSessionId?: string): Promise<{ ok: boolean; stdout?: string; stderr?: string; exitCode?: number | null; error?: string }>;
    aiAgentCancelExec?(chatSessionId: string): Promise<{ ok: boolean; error?: string }>;
    aiDiscoverAgents?(options?: { refreshShellEnv?: boolean; apiKeyPresent?: boolean }): Promise<Array<{
      command: string;
      name: string;
      icon: string;
      description: string;
      args: string[];
      path: string;
      binPath?: string;
      version: string;
      available: boolean;
      installed?: boolean;
      authenticated?: boolean;
      authSource?: string | null;
      sdkBackend?: string;
      /** @deprecated Legacy persisted field from the pre-SDK migration. */
      acpCommand?: string;
      acpArgs?: string[];
    }>>;
    aiPrewarmShellEnv?(): Promise<{ ok: boolean; error?: string }>;
    aiCodexGetIntegration?(options?: { refreshShellEnv?: boolean; validateChatGptAuth?: boolean; codexPath?: string; agentEnv?: Record<string, string> }): Promise<{
      state: 'connected_chatgpt' | 'connected_api_key' | 'connected_custom_config' | 'not_logged_in' | 'unknown';
      isConnected: boolean;
      rawOutput: string;
      exitCode: number | null;
      customConfig?: {
        providerName: string;
        displayName: string;
        baseUrl: string | null;
        envKey: string | null;
        envKeyPresent: boolean;
        hasHardcodedApiKey: boolean;
        model: string | null;
        authHash: string | null;
      } | null;
    }>;
    aiCodexStartLogin?(options?: { codexPath?: string; agentEnv?: Record<string, string> }): Promise<{
      ok: boolean;
      session?: {
        sessionId: string;
        state: 'running' | 'success' | 'error' | 'cancelled';
        url: string | null;
        output: string;
        error: string | null;
        exitCode: number | null;
        codexPath?: string | null;
      };
      error?: string;
    }>;
    aiCodexGetLoginSession?(sessionId: string): Promise<{
      ok: boolean;
      session?: {
        sessionId: string;
        state: 'running' | 'success' | 'error' | 'cancelled';
        url: string | null;
        output: string;
        error: string | null;
        exitCode: number | null;
        codexPath?: string | null;
      };
      error?: string;
    }>;
    aiCodexCancelLogin?(sessionId: string): Promise<{
      ok: boolean;
      found?: boolean;
      session?: {
        sessionId: string;
        state: 'running' | 'success' | 'error' | 'cancelled';
        url: string | null;
        output: string;
        error: string | null;
        exitCode: number | null;
        codexPath?: string | null;
      };
      error?: string;
    }>;
    aiCodexLogout?(options?: { codexPath?: string; agentEnv?: Record<string, string> }): Promise<{
      ok: boolean;
      state?: 'connected_chatgpt' | 'connected_api_key' | 'connected_custom_config' | 'not_logged_in' | 'unknown';
      isConnected?: boolean;
      rawOutput?: string;
      logoutOutput?: string;
      error?: string;
    }>;
    aiMcpUpdateSessions?(sessions: Array<{
      sessionId: string;
      hostId?: string;
      hostname: string;
      label: string;
      os?: string;
      username?: string;
      protocol?: string;
      shellType?: string;
      deviceType?: string;
      connected: boolean;
      hostChain?: Array<{ hostId: string; label?: string; hostname?: string }>;
      activePortForwards?: Array<{ ruleId: string; label?: string; type?: string; localPort?: number; status?: string }>;
    }>, chatSessionId?: string): Promise<{ ok: boolean }>;
    /** Update the app-owned live session snapshot used by existing AI scopes. */
    aiMcpUpdateLiveSessions?(sessions: Array<{
      sessionId: string;
      hostId?: string;
      hostname: string;
      label: string;
      os?: string;
      username?: string;
      protocol?: string;
      shellType?: string;
      deviceType?: string;
      connected: boolean;
      hostChain?: Array<{ hostId: string; label?: string; hostname?: string }>;
      activePortForwards?: Array<{ ruleId: string; label?: string; type?: string; localPort?: number; status?: string }>;
    }>): Promise<{ ok: boolean; count?: number; error?: string }>;
    /** Merge sessions into a chat scope without dropping existing entries. */
    aiMcpMergeSessions?(sessions: Array<{
      sessionId: string;
      hostId?: string;
      hostname: string;
      label: string;
      os?: string;
      username?: string;
      protocol?: string;
      shellType?: string;
      deviceType?: string;
      connected: boolean;
      hostChain?: Array<{ hostId: string; label?: string; hostname?: string }>;
      activePortForwards?: Array<{ ruleId: string; label?: string; type?: string; localPort?: number; status?: string }>;
    }>, chatSessionId: string): Promise<{ ok: boolean; count?: number; error?: string }>;
    onVaultAgentRequest?(cb: (payload: { requestId: string; op: string; params: Record<string, unknown> }) => void): () => void;
    respondVaultAgent?(requestId: string, result: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
    aiMcpSetToolIntegrationMode?(mode: 'mcp' | 'skills'): Promise<{ ok: boolean; error?: string }>;
    aiUserSkillsGetStatus?(): Promise<{
      ok: boolean;
      directoryPath?: string;
      readyCount?: number;
      warningCount?: number;
      skills?: Array<{
        id: string;
        slug: string;
        directoryName: string;
        directoryPath: string;
        skillPath: string;
        name: string;
        description: string;
        status: 'ready' | 'warning';
        warnings: string[];
      }>;
      warnings?: string[];
      error?: string;
    }>;
    aiUserSkillsOpenFolder?(): Promise<{
      ok: boolean;
      directoryPath?: string;
      readyCount?: number;
      warningCount?: number;
      skills?: Array<{
        id: string;
        slug: string;
        directoryName: string;
        directoryPath: string;
        skillPath: string;
        name: string;
        description: string;
        status: 'ready' | 'warning';
        warnings: string[];
      }>;
      warnings?: string[];
      error?: string;
    }>;
    aiUserSkillsBuildContext?(prompt: string, selectedSkillSlugs?: string[]): Promise<{
      ok: boolean;
      context?: string;
      error?: string;
    }>;
    aiSkillsCliGetInvocation?(): Promise<{
      ok: boolean;
      skillPath?: string | null;
      commandPrefix?: string;
      launcherPath?: string | null;
      usesLauncher?: boolean;
      error?: string;
    }>;
    aiSdkAgentStream?(requestId: string, chatSessionId: string, sdkBackend: string, prompt: string, cwd?: string, providerId?: string, model?: string, existingSessionId?: string, historyMessages?: Array<{ role: 'user' | 'assistant'; content: string }>, images?: Array<{ base64Data: string; mediaType: string; filename?: string; filePath?: string }>, toolIntegrationMode?: 'mcp' | 'skills', defaultTargetSession?: { sessionId: string; hostname: string; label: string; os?: string; username?: string; protocol?: string; shellType?: string; deviceType?: string; connected: boolean; source: 'scope-target' | 'only-connected-in-scope' }, userSkillsContext?: string, agentEnv?: Record<string, string>, agentCommand?: string, codexRuntime?: 'sdk' | 'app-server', permissionMode?: 'observer' | 'confirm' | 'auto', codebuddyOptions?: CodebuddyAdvancedOptions): Promise<{ ok: boolean; error?: string }>;
    aiSdkAgentSteer?(requestId: string, chatSessionId: string, prompt: string, images: Array<{ base64Data: string; mediaType: string; filename?: string; filePath?: string }> | undefined, clientUserMessageId: string): Promise<{
      status: 'accepted' | 'not-steerable' | 'busy' | 'inactive' | 'unsupported' | 'cancelled' | 'failed';
      message?: string;
      turnKind?: 'review' | 'compact';
    }>;
    aiSdkAgentListModels?(sdkBackend: string, cwd?: string, providerId?: string, chatSessionId?: string, agentEnv?: Record<string, string>, agentCommand?: string, codexRuntime?: 'sdk' | 'app-server', force?: boolean): Promise<{ ok: boolean; models?: Array<{ id: string; name: string; description?: string; thinkingLevels?: string[]; defaultThinkingLevel?: string }>; currentModelId?: string | null; warning?: string; source?: 'live' | 'last-known-good'; fetchedAt?: string; error?: string }>;
    codexAppServerGetStatus?(agentCommand?: string, agentEnv?: Record<string, string>): Promise<{ ok: boolean; available: boolean; error?: string }>;
    onCodexAppServerInteractionRequest?(cb: (payload: Record<string, unknown>) => void): () => void;
    onCodexAppServerInteractionCleared?(cb: (payload: { interactionIds: string[]; chatSessionId?: string }) => void): () => void;
    respondCodexAppServerInteraction?(payload: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
    cancelCodexAppServerInteractionTimeout?(interactionId: string): Promise<{ ok: boolean; cancelled?: boolean; error?: string }>;
    aiAgentCancelExec?(chatSessionId: string): Promise<unknown>;
    aiSetChatSessionCancelled?(chatSessionId: string, cancelled?: boolean): Promise<{ ok: boolean; error?: string }>;
    aiMcpSyncPermissionGrants?(grants: Array<Record<string, unknown>>): Promise<{ ok: boolean; count?: number; error?: string }>;
    externalMcpGetStatus?(): Promise<{
      ok: boolean;
      enabled?: boolean;
      state?: string;
      host?: string;
      port?: number | null;
      discoveryPath?: string | null;
      launcherPath?: string | null;
      chatSessionId?: string;
      exposedSessionCount?: number;
      mode?: 'temporary' | 'persistent';
      idleTimeoutMinutes?: number;
      sessionIdleTimeoutMinutes?: number;
      lastActivityAt?: number | null;
      idleExpiresAt?: number | null;
      permissionMode?: string;
      hostRunning?: boolean;
      error?: string | null;
    }>;
    externalMcpSetEnabled?(enabled: boolean): Promise<Record<string, unknown>>;
    externalMcpSetConfig?(config: {
      mode?: 'temporary' | 'persistent';
      idleTimeoutMinutes?: number;
      sessionIdleTimeoutMinutes?: number;
      redaction?: import("../../application/state/useExternalMcpToggleState").ExternalMcpRedactionSettings;
    }): Promise<Record<string, unknown>>;
    externalMcpGetUniversalSetupPrompt?(): Promise<{
      ok: boolean;
      prompt?: string;
      error?: string | null;
    }>;
    externalMcpCodexGetStatus?(): Promise<Record<string, unknown>>;
    externalMcpCodexAdd?(): Promise<Record<string, unknown>>;
    externalMcpClaudeGetStatus?(): Promise<Record<string, unknown>>;
    externalMcpClaudeAdd?(): Promise<Record<string, unknown>>;
    externalMcpGrokGetStatus?(): Promise<Record<string, unknown>>;
    externalMcpGrokAdd?(): Promise<Record<string, unknown>>;
    aiSdkAgentCancel?(requestId: string, chatSessionId?: string): Promise<{ ok: boolean; error?: string }>;
    aiSdkAgentCleanup?(chatSessionId: string): Promise<{ ok: boolean }>;
    aiSdkAgentElicitationResponse?(elicitationId: string, action: string, content?: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
    aiSdkAgentMcpStatus?(agentEnv?: Record<string, string>, agentCommand?: string): Promise<{ ok: boolean; servers?: Array<Record<string, unknown>>; error?: string }>;
    aiSdkAgentAccountInfo?(agentEnv?: Record<string, string>, agentCommand?: string): Promise<{ ok: boolean; account?: Record<string, unknown> | null; error?: string }>;
    aiSdkAgentPluginInstall?(options: { name: string; marketplace: string }): Promise<{ ok: boolean; result?: { success: boolean; message: string }; error?: string }>;
    aiSdkAgentPluginEnable?(name: string, marketplace: string): Promise<{ ok: boolean; result?: { success: boolean; message: string }; error?: string }>;
    aiSdkAgentPluginDisable?(name: string, marketplace: string): Promise<{ ok: boolean; result?: { success: boolean; message: string }; error?: string }>;
    aiSdkAgentMarketplaceInstall?(options: { name: string; repo: string; autoUpdate?: boolean }): Promise<{ ok: boolean; result?: { success: boolean; message: string }; error?: string }>;
    aiSdkAgentMarketplaceRemove?(options: { name: string; removePlugins?: boolean }): Promise<{ ok: boolean; result?: { success: boolean; message: string }; error?: string }>;
    onAiSdkAgentEvent?(requestId: string, cb: (event: Record<string, unknown>) => void): () => void;
    onAiSdkAgentDone?(requestId: string, cb: () => void): () => void;
    onAiSdkAgentError?(requestId: string, cb: (error: string) => void): () => void;
    onAiStreamData?(requestId: string, cb: (data: string) => void): () => void;
    onAiStreamEnd?(requestId: string, cb: () => void): () => void;
    onAiStreamError?(requestId: string, cb: (error: string) => void): () => void;
    onAiAgentStdout?(agentId: string, cb: (data: string) => void): () => void;
    onAiAgentStderr?(agentId: string, cb: (data: string) => void): () => void;
    onAiAgentExit?(agentId: string, cb: (code: number | null) => void): () => void;
  }
}

export {};
