/// <reference path="./types/global/huntian-bridge-session.d.ts" />
/// <reference path="./types/global/huntian-bridge-sftp.d.ts" />
/// <reference path="./types/global/huntian-bridge-sync.d.ts" />
/// <reference path="./types/global/huntian-bridge-files.d.ts" />
/// <reference path="./types/global/huntian-bridge-ai.d.ts" />
/// <reference path="./types/global/huntian-bridge-app.d.ts" />
/// <reference path="./types/global/huntian-bridge-system.d.ts" />
/// <reference path="./types/global/huntian-bridge-script.d.ts" />
declare module "*.cjs" {
  const value: Record<string, unknown>;
  export = value;
}

declare module 'react' {
  interface InputHTMLAttributes<T> extends HTMLAttributes<T> {
    webkitdirectory?: string | boolean;
  }
}

declare global {
  // Proxy configuration for SSH connections
  interface HuntianProxyConfig {
    type: 'http' | 'socks5' | 'command';
    host: string;
    port: number;
    command?: string;
    username?: string;
    password?: string;
  }

  // Discovered local shell (e.g. CMD, PowerShell, WSL, Git Bash)
  interface DiscoveredShell {
    id: string;
    name: string;
    command: string;
    args?: string[];
    icon: string;
    isDefault?: boolean;
  }

  interface HuntianTotpConfig {
    uri: string;
    autoSubmit?: boolean;
    promptPattern?: string;
  }

  // Jump host configuration for SSH tunneling
  interface HuntianJumpHost {
    hostname: string;
    hostId?: string;
    port: number;
    username: string;
    authMethod?: import("./domain/models").HostAuthMethod;
    requiresMfa?: boolean;
    password?: string;
    totp?: HuntianTotpConfig;
    privateKey?: string;
    certificate?: string;
    passphrase?: string;
    publicKey?: string;
    keyId?: string;
    keySource?: 'generated' | 'imported' | 'reference';
    label?: string; // Display label for UI
    proxy?: HuntianProxyConfig;
    identityFilePaths?: string[];
    useSshAgent?: boolean;
    agentPublicKeys?: string[];
    identityAgent?: string;
    identitiesOnly?: boolean;
    addKeysToAgent?: string;
    useKeychain?: boolean;
    // ET server port on this hop, used only when ET tunnels through it as a
    // jump host (--jport). Defaults to 2022 in the bridge when omitted.
    etPort?: number;
    // Resolved keepalive for THIS hop (caller has already applied host
    // override / global fallback). interval in seconds, 0 = disabled.
    keepaliveInterval?: number;
    keepaliveCountMax?: number;
    // Per-hop SSH connection timeouts, resolved from the saved host.
    sshTcpConnectTimeoutMs?: number;
    sshAuthReadyTimeoutMs?: number;
    verifyHostKeys?: boolean;
    // Per-hop algorithm settings, mirroring the target-host fields. When
    // omitted the bridge falls back to the target host's settings so a
    // single setting on the leaf still covers the chain (matches the
    // pre-existing behavior of `legacyAlgorithms`).
    legacyAlgorithms?: boolean;
    skipEcdsaHostKey?: boolean;
    algorithmOverrides?: import("./domain/models").HostAlgorithmOverrides;
  }

  // Host key information for verification
  // Reserved for future host key verification UI feature
  interface _HuntianHostKeyInfo {
    hostname: string;
    port: number;
    keyType: string;
    fingerprint: string;
    publicKey?: string;
  }

  interface HuntianSSHOptions {
    keyLabel?: string;
    sessionId?: string;
    hostId?: string;
    hostLabel?: string;
    hostname: string;
    username: string;
    authMethod?: import("./domain/models").HostAuthMethod;
    requiresMfa?: boolean;
    port?: number;
    password?: string;
    totp?: HuntianTotpConfig;
    privateKey?: string;
    // Optional OpenSSH user certificate
    certificate?: string;
    publicKey?: string; // OpenSSH public key line
    keyId?: string;
    keySource?: 'generated' | 'imported' | 'reference';
    agentForwarding?: boolean;
    x11Forwarding?: boolean;
    x11Display?: string;
    cols?: number;
    rows?: number;
    charset?: string;
    extraArgs?: string[];
    startupCommand?: string;
    passphrase?: string;
    knownHosts?: import("./domain/models").KnownHost[];
    verifyHostKeys?: boolean;
    /**
     * When true, an untrusted host key fails the dial instead of waiting for
     * a renderer prompt. Transfer opens set this: their session id is not the
     * SFTP page's host-key dialog, so an unanswered prompt leaves the upload
     * on "Waiting...".
     */
    hostKeyUnattended?: boolean;
    // Environment variables to set in the remote shell
    env?: Record<string, string>;
    // Proxy configuration
    proxy?: HuntianProxyConfig;
    // Jump hosts (bastion chain)
    jumpHosts?: HuntianJumpHost[];
    // SSH-level keepalive interval in seconds (0 = disabled)
    keepaliveInterval?: number;
    // Unanswered keepalives before ssh2 declares the connection dead
    keepaliveCountMax?: number;
    // Maximum time to establish the TCP connection
    sshTcpConnectTimeoutMs?: number;
    // Maximum time for SSH handshake and authentication
    sshAuthReadyTimeoutMs?: number;
    // Enable legacy SSH algorithms for older network equipment
    legacyAlgorithms?: boolean;
    // Drop ecdsa-sha2-* from offered host-key algorithms (#1027)
    skipEcdsaHostKey?: boolean;
    // Per-category algorithm override lists (advanced, see HostAlgorithmOverrides)
    algorithmOverrides?: import("./domain/models").HostAlgorithmOverrides;
    // Use sudo for SFTP server
    sudo?: boolean;
    // Remote file protocol: auto (SFTP then SCP fallback) | sftp | scp
    fileProtocol?: 'auto' | 'sftp' | 'scp';
    // Saved host password used by background system tools when they need sudo.
    sudoAutofillPassword?: string;
    // Session log configuration for real-time streaming
    sessionLog?: { enabled: boolean; directory: string; format: string; timestampsEnabled?: boolean };
    // SSH connection diagnostics. Does not capture terminal output.
    sshDebugLogEnabled?: boolean;
    // Boot generation for correlating host-key prompts with a terminal start.
    bootEpoch?: number;
    // Local SSH key file paths (from SSH config IdentityFile)
    identityFilePaths?: string[];
    useSshAgent?: boolean;
    agentPublicKeys?: string[];
    identityAgent?: string;
    identitiesOnly?: boolean;
    addKeysToAgent?: string;
    useKeychain?: boolean;
    // When set, reuse the already-authenticated SSH connection of this existing
    // session by opening a new shell channel on it, instead of dialing a fresh
    // connection. Lets a duplicated tab skip a second MFA prompt (issue #1204).
    // The bridge falls back to a fresh connection if the source is gone.
    sourceSessionId?: string;
    /** Require openSftpForSession to use exactly the requested live session. */
    requireExactSourceSession?: boolean;
    // Skip POSIX process discovery when copying a network-device session.
    skipShellPidDiscovery?: boolean;
    /**
     * When false, terminal/SFTP opens must dial a fresh SSH connection and
     * must not borrow a live, parked, or in-flight registry transport. Used by
     * connect-time terminal automation and dedicated bulk transfers.
     * Default true (normal terminal, browse, and MFA-skip reuse).
     */
    reuseTransport?: boolean;
    /** Runtime stamp for one session channel on this TCP. Set after a recognized bastion banner, not from saved host settings. */
    singleChannelSsh?: boolean;
    /** Original unsaved-password profile; main retains only its digest for live SFTP borrowing. */
    sftpReuseOptions?: HuntianSSHOptions;
  }

  interface SftpStatResult {
    name: string;
    type: 'file' | 'directory' | 'symlink';
    size: number;
    /** False when the endpoint cannot report a size (stat-less SCP); size is a placeholder 0. */
    sizeKnown?: boolean;
    lastModified: number; // timestamp
    permissions?: string; // e.g., "rwxr-xr-x"
    owner?: string;
    group?: string;
    /** Local-only filesystem identity; undefined for remote SFTP stats. */
    dev?: number;
    ino?: number;
  }

  interface SftpTransferProgress {
    transferId: string;
    bytesTransferred: number;
    totalBytes: number;
    speed: number; // bytes per second
  }

  // Port Forwarding Types
  interface PortForwardOptions {
    ruleId?: string;
    tunnelId: string;
    type: 'local' | 'remote' | 'dynamic';
    localPort: number;
    bindAddress?: string;
    remoteHost?: string;
    remotePort?: number;
    // SSH connection details
    hostname: string;
    hostId?: string;
    port?: number;
    username: string;
    authMethod?: import("./domain/models").HostAuthMethod;
    requiresMfa?: boolean;
    password?: string;
    totp?: HuntianTotpConfig;
    privateKey?: string;
    certificate?: string;
    keyId?: string;
    passphrase?: string;
    knownHosts?: import("./domain/models").KnownHost[];
    verifyHostKeys?: boolean;
    proxy?: HuntianProxyConfig;
    jumpHosts?: HuntianJumpHost[];
    identityFilePaths?: string[];
    useSshAgent?: boolean;
    agentPublicKeys?: string[];
    identityAgent?: string;
    identitiesOnly?: boolean;
    addKeysToAgent?: string;
    useKeychain?: boolean;
    legacyAlgorithms?: boolean;
    skipEcdsaHostKey?: boolean;
    algorithmOverrides?: import("./domain/models").HostAlgorithmOverrides;
    // Resolved keepalive for the target connection (caller has already
    // applied host override / global fallback). interval in seconds.
    keepaliveInterval?: number;
    keepaliveCountMax?: number;
    sshTcpConnectTimeoutMs?: number;
    sshAuthReadyTimeoutMs?: number;
    reuseTransport?: boolean;
  }

  interface PortForwardResult {
    tunnelId: string;
    success: boolean;
    localPort?: number;
    cancelled?: boolean;
    blockedByCleanup?: boolean;
    reused?: boolean;
    status?: 'inactive' | 'connecting' | 'active' | 'error';
    error?: string;
  }

  interface PortForwardStatusResult {
    tunnelId: string;
    status: 'inactive' | 'connecting' | 'active' | 'error';
    type?: 'local' | 'remote' | 'dynamic';
    error?: string;
  }

  type PortForwardRuntimePhase =
    | 'connecting'
    | 'active'
    | 'stopping'
    | 'error'
    | 'inactive';

  interface PortForwardRuntimeRecord {
    ruleId?: string;
    tunnelId: string;
    phase: PortForwardRuntimePhase | string;
    error?: string;
    cleanupRequired?: boolean;
    revision: number;
    updatedAt: number;
  }

  interface PortForwardRuntimeSnapshot {
    epoch: string;
    revision: number;
    records: PortForwardRuntimeRecord[];
  }

  type PortForwardRuntimeEvent =
    | {
        epoch: string;
        revision: number;
        kind: 'upsert';
        record: PortForwardRuntimeRecord;
      }
    | {
        epoch: string;
        revision: number;
        kind: 'remove';
        tunnelId: string;
        ruleId?: string;
      };

  interface HuntianWindowsPtyInfo {
    backend: 'conpty' | 'winpty';
    buildNumber?: number;
  }

  type PortForwardStatusCallback = (status: 'inactive' | 'connecting' | 'active' | 'error', error?: string) => void;
  type PortForwardRuntimeEventCallback = (event: PortForwardRuntimeEvent) => void;

  interface HuntianPluginRuntimeStatus {
    available: boolean;
    experimental: true;
    credentialStorageAvailable?: boolean;
  }

  interface HuntianPluginCatalogSnapshot {
    entries: HuntianPluginCatalogEntry[];
    source: "registry" | "cached" | "builtin";
    error: string | null;
  }

  interface HuntianPluginCatalogEntry {
    selectionToken?: string;
    id: string;
    version: string;
    name: string;
    description: string;
    author: string;
    repository: string;
    commit: string;
    license: string;
    readme: string;
    manifest: import("@huntian/plugin-contract").PluginManifest;
    artifact?: { url: string; sha256: string };
  }

  type HuntianPluginAuthorRequest =
    | { kind: 'catalog'; pluginId: string; selectionToken: string; sourceId: string }
    | { kind: 'installed'; pluginId: string };
  interface HuntianPluginAuthorPresentation {
    author: string;
    avatar: string | null;
    officialMaintained: boolean;
    sourceId: string;
    version: string;
    archiveSha256: string | null;
  }

  type PluginPermissionMode = 'allow' | 'ask' | 'deny';
  type HuntianPluginPermissionPrompt = import('@huntian/plugin-contract').PermissionRequest & {
    actionToken: string; resources: string[];
  };
  interface HuntianPluginPermissionSnapshot {
    policyRevision?: string;
    policies?: Array<{ permission: string; resources: string[]; mode: PluginPermissionMode }>;
    grants: Array<{
      permission: string; resource: string; resourceKind: string;
      scope: 'always' | 'application' | 'session'; sessionId: string | null; grantedAt: number;
      matchesCurrentActivation: boolean;
    }>;
    audit: Array<{ event: string; createdAt: number; permission?: string; scope?: string; mode?: PluginPermissionMode; action?: string }>;
  }

  interface HuntianPluginSource {
    id: string;
    kind: 'official' | 'third-party' | 'local';
    name: string;
    origin: string | null;
    enabled?: boolean;
  }
  interface HuntianInstalledPlugin {
    source?: HuntianPluginSource;
    id: string;
    enabled: boolean;
    activeVersion: string | null;
    manifest: import("@huntian/plugin-contract").PluginManifest | null;
    archiveSha256?: string | null;
    runtime: {
      status: string;
      kind: 'browser' | 'utility' | null;
      lastError: string | null;
      quarantinedAt: number | null;
    };
  }

  interface HuntianExtensionProviderContribution {
    pluginId: string;
    pluginVersion: string;
    pluginDisplayName?: string;
    provider: import("@huntian/plugin-contract").ProviderContribution;
  }

  interface HuntianExtensionProviderRequest {
    providerId: string;
    kind: 'connection' | 'authentication' | 'importer';
    operation: string;
    requestId?: string;
    payload?: import("@huntian/plugin-contract").JsonValue;
    deadlineMs?: number;
  }

  interface HuntianPluginConnectionStartRequest {
    requestId?: string;
    sessionId: string;
    protocol?: string;
    hostLabel?: string;
    hostname?: string;
    providerId: string;
    configuration: import("@huntian/plugin-contract").JsonValue;
    columns: number;
    rows: number;
    credential?: import("@huntian/plugin-contract").CredentialRef | import("@huntian/plugin-contract").SecretRef;
    authenticationProviderId?: string;
    sessionLog?: { enabled: boolean; directory: string; format: string; timestampsEnabled?: boolean };
    deadlineMs?: number;
  }

  interface HuntianPluginImporterPreview {
    providerId: string;
    result: import("@huntian/plugin-contract").ImporterParseResult;
    records: ReadonlyArray<import("@huntian/plugin-contract").ImporterRecord>;
  }

  interface HuntianPluginImporterProgressEvent {
    requestId: string;
    providerId: string;
    progress: Extract<import("@huntian/plugin-contract").ImporterRecord, { type: "progress" }>;
  }

  interface HuntianPluginAuthenticationChallengeOpenEvent {
    requestId: string;
    challengeRequestId: string;
    challenge: import("@huntian/plugin-contract").AuthenticationChallenge;
  }

  interface HuntianPluginAuthenticationChallengeCancelEvent {
    requestId: string;
    challengeRequestId: string;
    challengeId?: string;
    cancelled: true;
  }

  type HuntianPluginAuthenticationChallengeEvent =
    | HuntianPluginAuthenticationChallengeOpenEvent
    | HuntianPluginAuthenticationChallengeCancelEvent;

  interface HuntianPluginLogStatus {
    saveToDisk: boolean;
    verbose: boolean;
    droppedRecords: number;
    writeErrors: number;
    pendingBytes: number;
    maxBytes: number;
    retentionDays: number;
  }

  interface HuntianBridge {
    getPluginLogStatus?(): Promise<HuntianPluginLogStatus>;
    configurePluginLogs?(settings: { saveToDisk: boolean; verbose: boolean }): Promise<HuntianPluginLogStatus>;
    openPluginLogFolder?(): Promise<HuntianPluginLogStatus>;
    exportPluginLogs?(): Promise<HuntianPluginLogStatus>;
    clearPluginLogs?(): Promise<HuntianPluginLogStatus>;
    getPluginRuntimeStatus?(): Promise<HuntianPluginRuntimeStatus>;
    getPluginSourceBinding?(pluginId: string): Promise<HuntianPluginSource | null>;
    resetPluginSource?(pluginId: string, expectedSourceId: string): Promise<void>;
    listPluginSources?(): Promise<HuntianPluginSource[]>;
    addPluginSource?(source: { name: string; address: string }): Promise<HuntianPluginSource>;
    updatePluginSource?(source: { id: string; name: string; enabled: boolean }): Promise<HuntianPluginSource>;
    removePluginSource?(id: string, disablePlugins: boolean): Promise<void>;
    listPluginCatalog?(sourceId?: string): Promise<HuntianPluginCatalogSnapshot>;
    getPluginAuthorPresentation?(request: HuntianPluginAuthorRequest): Promise<HuntianPluginAuthorPresentation | null>;
    onPluginCatalogChanged?(callback: (event: { sourceId: string }) => void): () => void;
    getPluginCatalogReadme?(id: string, selectionToken?: string, sourceId?: string): Promise<string>;
    getPluginCatalogReadmeImages?(id: string, selectionToken?: string, sourceId?: string): Promise<Record<string, string>>;
    installCatalogPlugin?(id: string, selectionToken?: string, sourceId?: string, acceptedSourceId?: string): Promise<HuntianInstalledPlugin>;
    setPluginAIHostReady?(ready: boolean): Promise<boolean>;
    setPluginAgentHostReady?(ready: boolean): Promise<boolean>;
    respondPluginAgentHost?(response: import("@huntian/plugin-contract").PluginAgentHostResponse): Promise<boolean>;
    onPluginAgentHostRequest?(callback: (request: import("@huntian/plugin-contract").PluginAgentHostRequest) => void): () => void;
    respondPluginAIHost?(response: import("@huntian/plugin-contract").PluginAIHostResponse): Promise<boolean>;
    onPluginAIHostRequest?(callback: (request: import("@huntian/plugin-contract").PluginAIHostRequest) => void): () => void;
    setPluginInteractionReady?(ready: boolean): Promise<boolean>;
    respondPluginInteraction?(response: import("@huntian/plugin-contract").HostInteractionResponse): Promise<import("@huntian/plugin-contract").HostInteractionReceipt>;
    onPluginInteraction?(callback: (event: import("@huntian/plugin-contract").HostInteractionEvent) => void): () => void;
    listPlugins?(): Promise<HuntianInstalledPlugin[]>;
    setPluginPermissionMode?(pluginId: string, permission: string, mode: PluginPermissionMode, policyRevision: string): Promise<boolean>;
    setPluginPermissionReady?(ready: boolean): Promise<boolean>;
    respondPluginPermission?(response: { requestId: string; actionToken: string; decision: 'allow' | 'deny' | 'cancel' }): Promise<boolean>;
    onPluginPermission?(callback: (event: HuntianPluginPermissionPrompt | { requestId: string; closed: true }) => void): () => void;
    getPluginPermissions?(pluginId: string): Promise<HuntianPluginPermissionSnapshot>;
    revokePluginPermissions?(pluginId: string): Promise<HuntianInstalledPlugin>;
    installPluginPackage?(archivePath: string, options?: { enable?: boolean }): Promise<HuntianInstalledPlugin>;
    setPluginEnabled?(pluginId: string, enabled: boolean): Promise<HuntianInstalledPlugin>;
    restartPlugin?(pluginId: string): Promise<HuntianInstalledPlugin>;
    uninstallPlugin?(pluginId: string): Promise<boolean>;
    setPluginTerminalTarget?(target: import("@huntian/plugin-contract").HostTerminalTarget): Promise<boolean>;
    getPluginThemes?(): Promise<import("@huntian/plugin-contract").ThemePackCatalog>;
    applyPluginTheme?(request: import("@huntian/plugin-contract").ThemePackApplyRequest): Promise<import("@huntian/plugin-contract").ThemePackCatalog>;
    onPluginThemesChanged?(callback: () => void): () => void;
    getPluginContributions?(options?: HuntianPluginContributionQuery): Promise<HuntianPluginContributionSnapshot>;
    getPluginBrandIcon?(pluginId: string): Promise<{ light: string; dark?: string } | null>;
    getPluginContributionIcon?(pluginId: string, icon: Extract<HuntianPluginIconReference, { kind: 'package' }>): Promise<{ light: string; dark?: string }>;
    executePluginCommand?(command: string, args?: unknown, context?: Record<string, unknown>): Promise<unknown>;
    listPluginTools?(options?: { locale?: string }): Promise<ReadonlyArray<{
      pluginId: string;
      pluginVersion: string;
      pluginDisplayName: string;
      tool: import("@huntian/plugin-contract").PluginToolContribution;
    }>>;
    invokePluginTool?(pluginId: string, name: string, args?: Record<string, unknown>): Promise<unknown>;
    updatePluginSetting?(pluginId: string, settingId: string, value: unknown, scopeId?: string): Promise<{ restartRequired: boolean }>;
    resetPluginSetting?(pluginId: string, settingId: string, scopeId?: string): Promise<{ restartRequired: boolean }>;
    setPluginEnvironment?(environment: HuntianPluginEnvironment): Promise<void>;
    listPluginTerminalProviders?(options: HuntianTerminalProviderQuery): Promise<ReadonlyArray<HuntianTerminalProviderContribution>>;
    providePluginTerminal?(request: HuntianTerminalProviderRequest): Promise<ReadonlyArray<HuntianTerminalProviderResult>>;
    cancelPluginTerminalRequest?(requestId: string): Promise<boolean>;
    publishPluginTerminalSessionEvent?(event: HuntianTerminalSessionEvent): Promise<ReadonlyArray<{ pluginId: string; delivered: boolean }>>;
    listPluginExtensionProviders?(options: { kind: 'connection' | 'authentication' | 'importer' | 'sync'; locale?: string }): Promise<ReadonlyArray<HuntianExtensionProviderContribution>>;
    updatePluginCredentialCatalog?(entries: ReadonlyArray<{ id: string; ciphertext: string }>): Promise<number>;
    invokePluginExtensionProvider?(request: HuntianExtensionProviderRequest): Promise<import("@huntian/plugin-contract").JsonValue>;
    cancelPluginExtensionRequest?(requestId: string): Promise<boolean>;
    pluginSyncConnect?(request: {
      requestId?: string;
      providerId: string;
      configuration?: unknown;
      credential?: unknown;
      deadlineMs?: number;
    }): Promise<{ account: { id: string; email?: string; name?: string; avatarUrl?: string } }>;
    pluginSyncDisconnect?(request: { requestId?: string; providerId: string; deadlineMs?: number }): Promise<null>;
    pluginSyncGetAccount?(request: { requestId?: string; providerId: string; deadlineMs?: number }): Promise<{
      account: { id: string; email?: string; name?: string; avatarUrl?: string } | null;
    }>;
    pluginSyncGetCapabilities?(request: { requestId?: string; providerId: string; deadlineMs?: number }): Promise<{
      revisions: boolean;
      conditionalWrites: boolean;
      atomicReplacement: boolean;
      maxObjectBytes?: number;
      maxObjects?: number;
    }>;
    pluginSyncReadObject?(request: {
      requestId?: string;
      providerId: string;
      key: string;
      preferStream?: boolean;
      deadlineMs?: number;
    }): Promise<{
      found: boolean;
      key: string;
      data?: Uint8Array | null;
      streamed?: boolean;
      transferId?: string;
      byteLength?: number;
      revision?: string;
      contentType?: string;
    }>;
    pluginSyncReadChunk?(request: {
      requestId: string;
      transferId: string;
      maxBytes?: number;
    }): Promise<{ chunk: Uint8Array; done: boolean }>;
    pluginSyncWriteObject?(request: {
      requestId?: string;
      providerId: string;
      key: string;
      data: Uint8Array;
      expectedRevision?: string | null;
      preferStream?: boolean;
      deadlineMs?: number;
    }): Promise<{ created: boolean; revision?: string }>;
    pluginSyncWriteBegin?(request: {
      requestId?: string;
      providerId: string;
      key: string;
      byteLength: number;
      expectedRevision?: string | null;
      deadlineMs?: number;
    }): Promise<{ transferId: string; windowBytes: number }>;
    pluginSyncWriteChunk?(request: {
      requestId: string;
      transferId: string;
      sequence: number;
      chunk: Uint8Array;
    }): Promise<{ accepted: number }>;
    pluginSyncWriteCommit?(request: {
      requestId: string;
      transferId: string;
    }): Promise<{ created: boolean; revision?: string }>;
    pluginSyncDeleteObject?(request: {
      requestId?: string;
      providerId: string;
      key: string;
      expectedRevision?: string;
      deadlineMs?: number;
    }): Promise<{ deleted: boolean }>;
    pluginSyncPutSecret?(request: {
      providerId: string;
      key: string;
      value: string;
    }): Promise<{ kind: 'secret'; id: string; key: string; created?: boolean }>;
    pluginSyncDeleteSecrets?(request: {
      providerId: string;
      keys?: string[];
    }): Promise<{ deleted: number }>;
    pluginSyncRestoreSecrets?(request: {
      providerId: string;
      keys: string[];
      discard?: boolean;
    }): Promise<{ restored: number; discarded?: number }>;
    collectPluginSyncSidecars?(): Promise<unknown>;
    applyPluginSyncSidecars?(bundle: unknown): Promise<{ applied: boolean; count?: number; entries?: unknown }>;
    pluginHostReady?(): boolean;
    startPluginConnection?(request: HuntianPluginConnectionStartRequest): Promise<{ sessionId: string; providerId: string; status: 'connecting' | 'connected'; diagnostics: ReadonlyArray<import("@huntian/plugin-contract").ProviderValidationIssue> }>;
    writePluginConnection?(sessionId: string, data: Uint8Array): Promise<void>;
    controlPluginConnection?(sessionId: string, operation: 'resize' | 'signal' | 'reconnect' | 'close' | 'getStatus', payload?: Record<string, unknown>): Promise<unknown>;
    detectPluginImporter?(request: { providerId: string; sample: Uint8Array; fileName?: string; mediaType?: string; deadlineMs?: number }): Promise<import("@huntian/plugin-contract").ImporterDetectResult>;
    selectPluginImporterFile?(): Promise<{ selectionToken: string; fileName: string; sample: Uint8Array } | null>;
    releasePluginImporterFile?(selectionToken: string): Promise<boolean>;
    parsePluginImporterFile?(request: { requestId?: string; providerId: string; selectionToken: string; mediaType?: string; options?: import("@huntian/plugin-contract").JsonValue; deadlineMs?: number }): Promise<HuntianPluginImporterPreview>;
    onPluginImporterProgress?(callback: (event: HuntianPluginImporterProgressEvent) => void): () => void;
    respondPluginAuthenticationChallenge?(response: {
      requestId: string;
      challengeRequestId: string;
      challengeId: string;
      response?: string | boolean | ReadonlyArray<string>;
      cancelled?: boolean;
    }): Promise<void>;
    onPluginAuthenticationChallenge?(callback: (event: HuntianPluginAuthenticationChallengeEvent) => void): () => void;
    onPluginConnectionData?(callback: (event: { sessionId: string; data: Uint8Array }) => void): () => void;
    onPluginConnectionClosed?(callback: (event: { sessionId: string; reason: string }) => void): () => void;
    getPluginViewResource?(payload: import('@huntian/plugin-contract').PluginViewResourceRequest): Promise<import('@huntian/plugin-contract').PluginViewResourceResult>;
    openHostDrawnPluginView?(payload: HuntianPluginViewOpenRequest): Promise<{ instanceId: string }>;
    closeHostDrawnPluginView?(instanceId: string): Promise<void>;
    sendHostDrawnPluginViewEvent?(instanceId: string, event: import('@huntian/plugin-contract').HostDrawnViewEvent): Promise<void>;
    onHostDrawnPluginViewUpdate?(callback: (event: import('@huntian/plugin-contract').HostDrawnViewMessage & { viewId: string }) => void): () => void;
    onPluginContributionsChanged?(callback: (event: { reason: string; pluginId: string | null; revision: number }) => void): () => void;
    onPluginViewClosed?(callback: (event: HuntianPluginViewClosedEvent) => void): () => void;
    getPluginScopeCatalog?(): Promise<HuntianPluginScopeCatalog>;
    setPluginScopeCatalog?(catalog: HuntianPluginScopeCatalog): Promise<void>;
    onPluginScopeCatalogChanged?(callback: (catalog: HuntianPluginScopeCatalog) => void): () => void;
  }

  interface HuntianPluginContributionQuery {
    locale?: string;
    context?: Record<string, unknown>;
    menuContexts?: Partial<Record<string, Record<string, unknown>>>;
    scopeIds?: Partial<Record<'workspace' | 'host' | 'session' | 'device', string>>;
  }

  interface HuntianPluginSettingContribution {
    group?: string;
    id: string;
    label: string;
    description?: string;
    placeholder?: string;
    control: string;
    scope: string;
    scopeId: string | null;
    value?: unknown;
    secret?: boolean;
    configured: boolean;
    visible: boolean;
    restartRequired?: boolean;
    required?: boolean;
    options?: ReadonlyArray<{ value: string; label: string; description?: string }>;
    minimum?: number;
    maximum?: number;
    step?: number;
    sortable?: boolean;
    valueSchema?: unknown;
  }

  type HuntianPluginIconReference =
    | { kind: 'theme'; name: string }
    | { kind: 'package'; light: string; dark?: string };

  interface HuntianPluginContributionSnapshot {
    locale: string;
    plugins: ReadonlyArray<{
      id: string;
      version: string;
      displayName: string;
      description: string;
      commands: ReadonlyArray<{ id: string; title: string; category?: string; description?: string; icon?: HuntianPluginIconReference; enabled: boolean }>;
      keybindings: ReadonlyArray<{ command: string; key: string; mac?: string; linux?: string; windows?: string; args?: unknown; enabled: boolean }>;
      menus: ReadonlyArray<{
        id: string;
        command: string;
        alt?: string;
        location: string;
        title: string;
        visible: boolean;
        enabled: boolean;
        checked?: boolean;
        order?: number;
        group?: string;
        shortcut?: string;
        showKeybinding?: boolean;
        icon?: HuntianPluginIconReference;
      }>;
      settings: ReadonlyArray<HuntianPluginSettingContribution>;
      views: ReadonlyArray<{ id: string; title: string; location: string; icon?: HuntianPluginIconReference; order?: number; visible: boolean }>;
    }>;
  }

  interface HuntianPluginEnvironment {
    locale: string;
    theme: string;
    reducedMotion: boolean;
    highContrast: boolean;
    themeTokens?: Record<string, string>;
  }

  type HuntianTerminalProviderKind =
    | 'terminal.completion'
    | 'terminal.decoration'
    | 'terminal.link'
    | 'terminal.hover'
    | 'terminal.matcher'
    | 'terminal.semantic'
    | 'terminal.prompt'
    | 'terminal.background'
    | 'terminal.theme';

  interface HuntianTerminalProviderContribution {
    pluginId: string;
    pluginVersion: string;
    runtimeId?: string;
    pluginDisplayName: string;
    provider: {
      id: string;
      label: string;
      description?: string;
      kind: HuntianTerminalProviderKind;
      capabilities?: ReadonlyArray<string>;
      configurationSchema?: unknown;
    };
  }

  interface HuntianTerminalProviderQuery {
    kind: HuntianTerminalProviderKind;
    locale?: string;
    preferredProviderIds?: ReadonlyArray<string>;
  }

  interface HuntianTerminalSessionSnapshot {
    sessionId: string;
    hostId?: string;
    workspaceId?: string;
    protocol: string;
    status: 'connecting' | 'connected' | 'disconnected';
    cwd?: string;
    title?: string;
    shellType?: 'posix' | 'fish' | 'powershell' | 'cmd' | 'unknown';
    cols?: number;
    rows?: number;
    alternateScreen?: boolean;
  }

  interface HuntianTerminalSessionEvent {
    type:
      | 'snapshot'
      | 'created'
      | 'connected'
      | 'reconnected'
      | 'cwdChanged'
      | 'titleChanged'
      | 'resized'
      | 'alternateScreenChanged'
      | 'commandSubmitted'
      | 'commandCompleted'
      | 'disconnected'
      | 'disposed';
    session: HuntianTerminalSessionSnapshot;
    exitCode?: number;
  }

  interface HuntianTerminalProviderRequest {
    requestId: string;
    kind: HuntianTerminalProviderKind;
    operation: string;
    session: HuntianTerminalSessionSnapshot;
    payload?: unknown;
    locale?: string;
    preferredProviderIds?: ReadonlyArray<string>;
    deadlineMs?: number;
  }

  type HuntianTerminalProviderResult = {
    pluginId: string;
    pluginVersion: string;
    runtimeId?: string;
    providerId: string;
    kind: HuntianTerminalProviderKind;
    requestId: string;
    status: 'ok';
    result: unknown;
  } | {
    pluginId: string;
    pluginVersion: string;
    runtimeId?: string;
    providerId: string;
    kind: HuntianTerminalProviderKind;
    requestId: string;
    status: 'cancelled';
  } | {
    pluginId: string;
    pluginVersion: string;
    providerId: string;
    kind: HuntianTerminalProviderKind;
    requestId: string;
    status: 'failed';
    error: { code: number; message: string; data?: unknown };
  };

  type HuntianPluginViewOpenRequest = import('@huntian/plugin-contract').HostDrawnViewOpenRequest;

  interface HuntianPluginViewClosedEvent {
    instanceId: string;
    pluginId: string;
    viewId: string;
    reason: string;
  }

  type HuntianPluginSettingScopeKind = 'workspace' | 'host' | 'session' | 'device';

  type HuntianPluginScopeCatalog = Record<
    HuntianPluginSettingScopeKind,
    ReadonlyArray<{ id: string; label: string }>
  >;

  interface Window {
    huntian?: HuntianBridge;
  }

}

export { };
