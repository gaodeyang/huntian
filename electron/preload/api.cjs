const {
  clearTerminalDataSession,
  hasPluginPipelineIngressMarker,
} = require("./terminalDataBacklog.cjs");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { stageRendererFileToTemp } = require("./stageUploadFile.cjs");

function createPreloadApi(ctx) {
  const terminalDataBacklog = ctx.terminalDataBacklog || null;
  const displayDataListeners = ctx.displayDataListeners || new Map();
  const closedTerminalDataSessions = ctx.closedTerminalDataSessions || null;
  const globalSftpTransferListeners = ctx.globalSftpTransferListeners || new Set();
  const pluginContributionsChangedListeners = ctx.pluginContributionsChangedListeners || new Set();
  const uploadStageControllers = new Map();
  const hostBrowserPanelListeners = new Set();
  const pendingHostBrowserPanels = [];
  // TerminalLayer mounts lazily; retain incoming requests until it subscribes.
  ctx.ipcRenderer?.on?.("huntian:host-browser:request-panel", (_event, request) => {
    if (!hostBrowserPanelListeners.size) {
      pendingHostBrowserPanels.push(request);
      return;
    }
    for (const listener of hostBrowserPanelListeners) listener(request);
  });
  // Lightweight test contexts may omit this map; default so closeSession never throws.
  if (!ctx.moshSessionReadyListeners) {
    ctx.moshSessionReadyListeners = new Map();
  }
  const markTerminalDataSessionOpen = (sessionId) => {
    if (!sessionId) return;
    closedTerminalDataSessions?.delete?.(sessionId);
  };
  const markRequestedTerminalDataSessionOpen = (options) => {
    markTerminalDataSessionOpen(options?.sessionId);
  };
  const markTerminalDataSessionClosed = (sessionId) => {
    if (!sessionId) return;
    closedTerminalDataSessions?.add?.(sessionId);
    ctx.clearTerminalOutputSessionState?.(sessionId);
    clearTerminalDataSession({
      dataListeners: ctx.dataListeners,
      displayDataListeners,
      terminalDataBacklog,
    }, sessionId);
    ctx.terminalOutputPorts?.closeSession?.(sessionId);
  };
  const removeSessionListener = (listeners, sessionId, cb) => {
    const set = listeners?.get?.(sessionId);
    set?.delete(cb);
    if (set?.size === 0) listeners.delete(sessionId);
  };
  const clearSessionScopedTerminalListeners = (sessionId) => {
    ctx.telnetAutoLoginCompleteListeners?.delete?.(sessionId);
    ctx.telnetAutoLoginCancelledListeners?.delete?.(sessionId);
    ctx.moshSessionReadyListeners?.delete?.(sessionId);
    ctx.telnetEchoModeListeners?.delete?.(sessionId);
    ctx.authFailedListeners?.delete?.(sessionId);
  };
  const sanitizeInterruptTrace = (trace) => {
    if (!trace || typeof trace !== "object") return undefined;
    const priority = trace.rendererPriority && typeof trace.rendererPriority === "object"
      ? {
          sessionId: typeof trace.rendererPriority.sessionId === "string" ? trace.rendererPriority.sessionId : null,
          backlogBytes: Number(trace.rendererPriority.backlogBytes) || 0,
          writeQueueDepth: Number(trace.rendererPriority.writeQueueDepth) || 0,
          deferredAckBytes: Number(trace.rendererPriority.deferredAckBytes) || 0,
          ackAfterInputBytes: Number(trace.rendererPriority.ackAfterInputBytes) || 0,
          scheduledBackendResume: Boolean(trace.rendererPriority.scheduledBackendResume),
          skippedReason: typeof trace.rendererPriority.skippedReason === "string" ? trace.rendererPriority.skippedReason : undefined,
        }
      : undefined;
    return {
      debug: trace.debug === true,
      traceId: typeof trace.traceId === "string" ? trace.traceId.slice(0, 128) : undefined,
      source: typeof trace.source === "string" ? trace.source.slice(0, 80) : undefined,
      sessionId: typeof trace.sessionId === "string" ? trace.sessionId : undefined,
      rendererKeyAt: Number.isFinite(trace.rendererKeyAt) ? trace.rendererKeyAt : undefined,
      rendererSendAt: Number.isFinite(trace.rendererSendAt) ? trace.rendererSendAt : undefined,
      rendererStatus: typeof trace.rendererStatus === "string" ? trace.rendererStatus.slice(0, 40) : undefined,
      rendererHasSelection: trace.rendererHasSelection === true,
      rendererPriority: priority,
    };
  };
  const sanitizeKittyKeyboardModeState = (value) => {
    if (!value || typeof value !== "object") return undefined;
    const flags = (input) => Number.isFinite(input) ? Math.max(0, Math.floor(input)) & 31 : 0;
    const stack = (input) => Array.isArray(input)
      ? input.slice(-32).map(flags)
      : [];
    return {
      mainFlags: flags(value.mainFlags),
      alternateFlags: flags(value.alternateFlags),
      mainStack: stack(value.mainStack),
      alternateStack: stack(value.alternateStack),
      alternateScreenActive: value.alternateScreenActive === true,
    };
  };
  with (ctx) {
    return {
  getPluginRuntimeStatus: () => ipcRenderer.invoke("huntian:plugins:status"),
  getPluginSourceBinding: (pluginId) => ipcRenderer.invoke("huntian:plugins:source-binding", { pluginId }),
  resetPluginSource: (pluginId, expectedSourceId) => ipcRenderer.invoke("huntian:plugins:reset-source", { pluginId, expectedSourceId }),
  listPluginSources: () => ipcRenderer.invoke("huntian:plugins:sources"),
  addPluginSource: (source) => ipcRenderer.invoke("huntian:plugins:add-source", source),
  updatePluginSource: (source) => ipcRenderer.invoke("huntian:plugins:update-source", source),
  removePluginSource: (id, disablePlugins) => ipcRenderer.invoke("huntian:plugins:remove-source", { id, disablePlugins }),
  listPluginCatalog: (sourceId) => ipcRenderer.invoke("huntian:plugins:catalog", { sourceId }),
  getPluginAuthorPresentation: (request) => ipcRenderer.invoke("huntian:plugins:author", request),
  onPluginCatalogChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:catalog-changed", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:catalog-changed", listener);
  },
  getPluginCatalogReadme: (id, selectionToken, sourceId) => ipcRenderer.invoke("huntian:plugins:catalog-readme", { id, selectionToken, sourceId }),
  getPluginCatalogReadmeImages: (id, selectionToken, sourceId) => ipcRenderer.invoke("huntian:plugins:catalog-readme-images", { id, selectionToken, sourceId }),
  installCatalogPlugin: (id, selectionToken, sourceId, acceptedSourceId) => ipcRenderer.invoke("huntian:plugins:catalog-install", { id, selectionToken, sourceId, acceptedSourceId }),
  setPluginAIHostReady: (ready) => ipcRenderer.invoke("huntian:plugins:ai-host-ready", ready),
  setPluginAgentHostReady: (ready) => ipcRenderer.invoke("huntian:plugins:agent-host-ready", ready),
  respondPluginAgentHost: (response) => ipcRenderer.invoke("huntian:plugins:agent-host-response", response),
  onPluginAgentHostRequest: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:agent-host-request", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:agent-host-request", listener);
  },
  respondPluginAIHost: (response) => ipcRenderer.invoke("huntian:plugins:ai-host-response", response),
  onPluginAIHostRequest: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:ai-host-request", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:ai-host-request", listener);
  },
  setPluginInteractionReady: (ready) => ipcRenderer.invoke("huntian:plugins:interaction-ready", { ready }),
  respondPluginInteraction: (response) => ipcRenderer.invoke("huntian:plugins:interaction-response", response),
  onPluginInteraction: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:host-interaction", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:host-interaction", listener);
  },
  listPlugins: () => ipcRenderer.invoke("huntian:plugins:list"),
  setPluginPermissionMode: (pluginId, permission, mode, policyRevision) => ipcRenderer.invoke("huntian:plugins:set-permission-mode", { pluginId, permission, mode, policyRevision }),
  setPluginPermissionReady: (ready) => ipcRenderer.invoke("huntian:plugins:permission-ready", { ready }),
  respondPluginPermission: (response) => ipcRenderer.invoke("huntian:plugins:permission-response", response),
  onPluginPermission: (callback) => {
    const listener = (_event, prompt) => callback(prompt);
    ipcRenderer.on("huntian:plugins:permission-prompt", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:permission-prompt", listener);
  },
  getPluginPermissions: (pluginId) => ipcRenderer.invoke("huntian:plugins:permissions", { pluginId }),
  revokePluginPermissions: (pluginId) => ipcRenderer.invoke("huntian:plugins:revoke-permissions", { pluginId }),
  installPluginPackage: (archivePath, options) => ipcRenderer.invoke("huntian:plugins:install", {
    archivePath,
    enable: options?.enable === true,
  }),
  setPluginEnabled: (pluginId, enabled) => ipcRenderer.invoke("huntian:plugins:set-enabled", {
    pluginId,
    enabled: enabled === true,
  }),
  restartPlugin: (pluginId) => ipcRenderer.invoke("huntian:plugins:restart", { pluginId }),
  uninstallPlugin: (pluginId) => ipcRenderer.invoke("huntian:plugins:uninstall", { pluginId }),
  getPluginLogStatus: () => ipcRenderer.invoke("huntian:plugins:log-status"),
  configurePluginLogs: (settings) => ipcRenderer.invoke("huntian:plugins:log-configure", settings),
  openPluginLogFolder: () => ipcRenderer.invoke("huntian:plugins:log-open"),
  exportPluginLogs: () => ipcRenderer.invoke("huntian:plugins:log-export"),
  clearPluginLogs: () => ipcRenderer.invoke("huntian:plugins:log-clear"),
  setPluginTerminalTarget: (target) => ipcRenderer.invoke("huntian:plugins:terminal-target", target),
  getPluginThemes: () => ipcRenderer.invoke("huntian:plugins:theme-catalog"),
  applyPluginTheme: (request) => ipcRenderer.invoke("huntian:plugins:theme-apply", request),
  onPluginThemesChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("huntian:plugins:themes-changed", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:themes-changed", listener);
  },
  getPluginContributions: (options) => ipcRenderer.invoke("huntian:plugins:contributions", options ?? {}),
  getPluginBrandIcon: (pluginId) => ipcRenderer.invoke("huntian:plugins:brand-icon", { pluginId }),
  getPluginContributionIcon: (pluginId, icon) => ipcRenderer.invoke("huntian:plugins:contribution-icon", { pluginId, icon }),
  executePluginCommand: (command, args, context) => ipcRenderer.invoke("huntian:plugins:execute-command", {
    command,
    ...(args === undefined ? {} : { args }),
    ...(context === undefined ? {} : { context }),
  }),
  listPluginTools: (options) => ipcRenderer.invoke("huntian:plugins:tools", options ?? {}),
  invokePluginTool: (pluginId, name, args) => ipcRenderer.invoke("huntian:plugins:tool-invoke", {
    pluginId,
    name,
    ...(args === undefined ? {} : { args }),
  }),
  updatePluginSetting: (pluginId, settingId, value, scopeId) => ipcRenderer.invoke(
    "huntian:plugins:update-setting",
    { pluginId, settingId, value, ...(scopeId === undefined ? {} : { scopeId }) },
  ),
  resetPluginSetting: (pluginId, settingId, scopeId) => ipcRenderer.invoke(
    "huntian:plugins:reset-setting",
    { pluginId, settingId, ...(scopeId === undefined ? {} : { scopeId }) },
  ),
  setPluginEnvironment: (environment) => ipcRenderer.invoke("huntian:plugins:set-environment", environment),
  listPluginTerminalProviders: (options) => ipcRenderer.invoke("huntian:plugins:terminal-providers", options ?? {}),
  providePluginTerminal: (request) => ipcRenderer.invoke("huntian:plugins:terminal-provide", request),
  cancelPluginTerminalRequest: (requestId) => ipcRenderer.invoke("huntian:plugins:terminal-cancel", { requestId }),
  publishPluginTerminalSessionEvent: (event) => ipcRenderer.invoke("huntian:plugins:terminal-session-event", event),
  listPluginExtensionProviders: (options) => ipcRenderer.invoke("huntian:plugins:extension-providers", options ?? {}),
  updatePluginCredentialCatalog: (entries) => ipcRenderer.invoke(
    "huntian:plugins:credential-catalog-update",
    { entries },
  ),
  invokePluginExtensionProvider: (request) => ipcRenderer.invoke("huntian:plugins:extension-invoke", {
    requestId: request?.requestId ?? randomUUID(),
    ...request,
  }),
  cancelPluginExtensionRequest: (requestId) => ipcRenderer.invoke("huntian:plugins:extension-cancel", { requestId }),
  pluginSyncConnect: (request) => {
    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : randomUUID();
    return ipcRenderer.invoke("huntian:plugins:sync-connect", { ...request, requestId });
  },
  pluginSyncDisconnect: (request) => {
    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : randomUUID();
    return ipcRenderer.invoke("huntian:plugins:sync-disconnect", { ...request, requestId });
  },
  pluginSyncGetAccount: (request) => {
    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : randomUUID();
    return ipcRenderer.invoke("huntian:plugins:sync-get-account", { ...request, requestId });
  },
  pluginSyncGetCapabilities: (request) => {
    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : randomUUID();
    return ipcRenderer.invoke("huntian:plugins:sync-get-capabilities", { ...request, requestId });
  },
  pluginSyncReadObject: (request) => {
    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : randomUUID();
    return ipcRenderer.invoke("huntian:plugins:sync-read-object", { ...request, requestId });
  },
  pluginSyncReadChunk: (request) => ipcRenderer.invoke("huntian:plugins:sync-read-chunk", request),
  pluginSyncWriteObject: (request) => {
    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : randomUUID();
    return ipcRenderer.invoke("huntian:plugins:sync-write-object", { ...request, requestId });
  },
  pluginSyncWriteBegin: (request) => {
    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : randomUUID();
    return ipcRenderer.invoke("huntian:plugins:sync-write-begin", { ...request, requestId });
  },
  pluginSyncWriteChunk: (request) => ipcRenderer.invoke("huntian:plugins:sync-write-chunk", request),
  pluginSyncWriteCommit: (request) => ipcRenderer.invoke("huntian:plugins:sync-write-commit", request),
  pluginSyncDeleteObject: (request) => {
    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : randomUUID();
    return ipcRenderer.invoke("huntian:plugins:sync-delete-object", { ...request, requestId });
  },
  pluginSyncPutSecret: (request) => ipcRenderer.invoke("huntian:plugins:sync-put-secret", request ?? {}),
  pluginSyncDeleteSecrets: (request) => ipcRenderer.invoke("huntian:plugins:sync-delete-secrets", request ?? {}),
  pluginSyncRestoreSecrets: (request) => ipcRenderer.invoke("huntian:plugins:sync-restore-secrets", request ?? {}),
  collectPluginSyncSidecars: () => ipcRenderer.invoke("huntian:plugins:sync-sidecars-collect", {}),
  applyPluginSyncSidecars: (bundle) => ipcRenderer.invoke("huntian:plugins:sync-sidecars-apply", bundle ?? { version: 1, entries: [] }),
  /** True only when the main-process plugin host wired a sidecar service. */
  pluginHostReady: () => {
    try {
      return ipcRenderer.sendSync("huntian:plugins:host-available-sync") === true;
    } catch {
      return false;
    }
  },
  startPluginConnection: async (request) => {
    markRequestedTerminalDataSessionOpen(request);
    const result = await ipcRenderer.invoke("huntian:plugins:connection-start", {
      requestId: request?.requestId ?? randomUUID(),
      ...request,
    });
    markTerminalDataSessionOpen(result?.sessionId);
    return result;
  },
  writePluginConnection: (sessionId, data) => ipcRenderer.invoke("huntian:plugins:connection-write", { sessionId, data }),
  controlPluginConnection: (sessionId, operation, payload) => ipcRenderer.invoke(
    "huntian:plugins:connection-control",
    { sessionId, operation, payload: payload ?? {} },
  ),
  detectPluginImporter: (request) => ipcRenderer.invoke("huntian:plugins:importer-detect", {
    requestId: request?.requestId ?? randomUUID(),
    ...request,
  }),
  selectPluginImporterFile: () => ipcRenderer.invoke("huntian:plugins:importer-select-file", {}),
  releasePluginImporterFile: (selectionToken) => ipcRenderer.invoke(
    "huntian:plugins:importer-release-file",
    { selectionToken },
  ),
  parsePluginImporterFile: (request) => ipcRenderer.invoke("huntian:plugins:importer-parse-file", {
    requestId: request?.requestId ?? randomUUID(),
    ...request,
  }),
  onPluginImporterProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:importer-progress", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:importer-progress", listener);
  },
  respondPluginAuthenticationChallenge: (response) => ipcRenderer.invoke(
    "huntian:plugins:authentication-respond",
    response,
  ),
  onPluginAuthenticationChallenge: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:authentication-challenge", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:authentication-challenge", listener);
  },
  onPluginConnectionData: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:connection-data", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:connection-data", listener);
  },
  onPluginConnectionClosed: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:connection-closed", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:connection-closed", listener);
  },
  getPluginViewResource: (payload) => ipcRenderer.invoke("huntian:plugins:host-ui-resource", payload),
  openHostDrawnPluginView: (payload) => ipcRenderer.invoke("huntian:plugins:host-ui-open", payload),
  closeHostDrawnPluginView: (instanceId) => ipcRenderer.invoke("huntian:plugins:host-ui-close", { instanceId }),
  sendHostDrawnPluginViewEvent: (instanceId, event) => ipcRenderer.invoke("huntian:plugins:host-ui-event", { instanceId, event }),
  onHostDrawnPluginViewUpdate: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:host-ui-update", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:host-ui-update", listener);
  },
  onPluginContributionsChanged: (callback) => {
    pluginContributionsChangedListeners.add(callback);
    return () => pluginContributionsChangedListeners.delete(callback);
  },
  onPluginViewClosed: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:view-closed", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:view-closed", listener);
  },
  getPluginScopeCatalog: () => ipcRenderer.invoke("huntian:plugins:get-scope-catalog"),
  setPluginScopeCatalog: (catalog) => ipcRenderer.invoke("huntian:plugins:set-scope-catalog", catalog),
  onPluginScopeCatalogChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:plugins:scope-catalog-changed", listener);
    return () => ipcRenderer.removeListener("huntian:plugins:scope-catalog-changed", listener);
  },
  getWindowsPtyInfo: () => {
    if (process.platform !== "win32") {
      return null;
    }

    const releaseParts = os.release().split(".");
    const buildNumber = Number.parseInt(releaseParts[2] || "", 10);
    const hasBuildNumber = Number.isFinite(buildNumber);
    const backend =
      hasBuildNumber && buildNumber < 18309 ? "winpty" : "conpty";

    return hasBuildNumber ? { backend, buildNumber } : { backend };
  },
  startSSHSession: async (options) => {
    markRequestedTerminalDataSessionOpen(options);
    const result = await ipcRenderer.invoke("huntian:start", options);
    markTerminalDataSessionOpen(result?.sessionId);
    return result.sessionId;
  },
  monitorUpdate: (panels) => ipcRenderer.invoke("huntian:monitor:update", panels),
  monitorSnapshot: (cursor) => ipcRenderer.invoke("huntian:monitor:snapshot", cursor),
  monitorStopAll: () => ipcRenderer.invoke("huntian:monitor:stop-all"),
  monitorRetry: (hostId) => ipcRenderer.invoke("huntian:monitor:retry", hostId),
  testConnection: async (options) => {
    const result = await ipcRenderer.invoke("huntian:test-connection", options);
    return result.sessionId;
  },
  cancelTestConnection: async (sessionId) => {
    return ipcRenderer.invoke("huntian:test-connection:cancel", sessionId);
  },
  startTelnetSession: async (options) => {
    markRequestedTerminalDataSessionOpen(options);
    const result = await ipcRenderer.invoke("huntian:telnet:start", options);
    markTerminalDataSessionOpen(result?.sessionId);
    return result.sessionId;
  },
  startMoshSession: async (options) => {
    markRequestedTerminalDataSessionOpen(options);
    const result = await ipcRenderer.invoke("huntian:mosh:start", options);
    markTerminalDataSessionOpen(result?.sessionId);
    return result.sessionId;
  },
  startEtSession: async (options) => {
    markRequestedTerminalDataSessionOpen(options);
    const result = await ipcRenderer.invoke("huntian:et:start", options);
    markTerminalDataSessionOpen(result?.sessionId);
    return result.sessionId;
  },
  startLocalSession: async (options) => {
    markRequestedTerminalDataSessionOpen(options);
    const result = await ipcRenderer.invoke("huntian:local:start", options || {});
    markTerminalDataSessionOpen(result?.sessionId);
    return result.sessionId;
  },
  startSerialSession: async (options) => {
    markRequestedTerminalDataSessionOpen(options);
    const result = await ipcRenderer.invoke("huntian:serial:start", options);
    markTerminalDataSessionOpen(result?.sessionId);
    return result.sessionId;
  },
  listSerialPorts: async () => {
    return ipcRenderer.invoke("huntian:serial:list");
  },
  sendSerialYmodem: async (sessionId, filePath) => {
    return ipcRenderer.invoke("huntian:serial:ymodem-send", { sessionId, filePath });
  },
  receiveSerialYmodem: async (sessionId, destinationDir) => {
    return ipcRenderer.invoke("huntian:serial:ymodem-receive", { sessionId, destinationDir });
  },
  getDefaultShell: async () => {
    return ipcRenderer.invoke("huntian:local:defaultShell");
  },
  discoverShells: () => ipcRenderer.invoke("huntian:shells:discover"),
  validatePath: async (path, type) => {
    return ipcRenderer.invoke("huntian:local:validatePath", { path, type });
  },
  writeToSession: (sessionId, data, options) => {
    const lineDelayMs = Number(options?.lineDelayMs);
    ipcRenderer.send("huntian:write", {
      sessionId,
      data,
      binary: options?.binary === true,
      automated: Boolean(options?.automated),
      pasteRequestId: typeof options?.pasteRequestId === "string" ? options.pasteRequestId : undefined,
      sensitive: options?.sensitive === true,
      serialEraseChar: typeof options?.serialEraseChar === "string" ? options.serialEraseChar : undefined,
      lineDelayMs: Number.isFinite(lineDelayMs) && lineDelayMs > 0 ? lineDelayMs : undefined,
      logRewrite: options?.logRewrite && typeof options.logRewrite === "object"
        ? {
            sentCommand: String(options.logRewrite.sentCommand ?? ""),
            displayCommand: String(options.logRewrite.displayCommand ?? ""),
          }
        : undefined,
    });
  },
  notifySessionUserInput: (sessionId) => {
    ipcRenderer.send("huntian:terminal:user-input", { sessionId });
  },
  onTerminalPasteWrite: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:paste-write", listener);
    return () => ipcRenderer.removeListener("huntian:paste-write", listener);
  },
  interruptSession: (sessionId, trace, options) => {
    const sanitizedTrace = sanitizeInterruptTrace(trace);
    if (options?.cancelPendingWritesOnly === true) {
      ipcRenderer.send("huntian:interrupt", { sessionId, trace: sanitizedTrace, cancelPendingWritesOnly: true });
      return;
    }
    if (ctx.terminalUrgentInputPorts?.postInterrupt?.(sessionId, sanitizedTrace)) {
      return;
    }
    ipcRenderer.send("huntian:interrupt", { sessionId, trace: sanitizedTrace });
  },
  execCommand: async (options) => {
    return ipcRenderer.invoke("huntian:ssh:exec", options);
  },
  getSessionPwd: async (sessionId, options) => {
    return ipcRenderer.invoke("huntian:ssh:pwd", {
      sessionId,
      allowHomeFallback: options?.allowHomeFallback,
      allowLoginShellFallback: options?.allowLoginShellFallback,
      timeoutMs: options?.timeoutMs,
    });
  },
  getSessionRemoteInfo: async (sessionId) => {
    return ipcRenderer.invoke("huntian:ssh:remoteInfo", { sessionId });
  },
  getSessionDistroInfo: async (sessionId) => {
    return ipcRenderer.invoke("huntian:ssh:distroInfo", { sessionId });
  },
  getServerStats: async (sessionId) => {
    return ipcRenderer.invoke("huntian:ssh:stats", { sessionId });
  },
  probeSystemCapabilities: async (sessionId) => {
    return ipcRenderer.invoke("huntian:system:probeCapabilities", { sessionId });
  },
  listSystemProcesses: async (sessionId) => {
    return ipcRenderer.invoke("huntian:system:listProcesses", { sessionId });
  },
  signalSystemProcess: async (options) => {
    return ipcRenderer.invoke("huntian:system:signalProcess", options);
  },
  setupOsc7Tracking: async (sessionId, command) => {
    return ipcRenderer.invoke("huntian:system:setupOsc7Tracking", { sessionId, command });
  },
  listTmuxSessions: async (sessionId) => {
    return ipcRenderer.invoke("huntian:system:listTmuxSessions", { sessionId });
  },
  createTmuxSession: async (options) => {
    return ipcRenderer.invoke("huntian:system:createTmuxSession", options);
  },
  listTmuxWindows: async (options) => {
    return ipcRenderer.invoke("huntian:system:listTmuxWindows", options);
  },
  listTmuxPanes: async (options) => {
    return ipcRenderer.invoke("huntian:system:listTmuxPanes", options);
  },
  listTmuxClients: async (options) => {
    return ipcRenderer.invoke("huntian:system:listTmuxClients", options);
  },
  tmuxAction: async (options) => {
    return ipcRenderer.invoke("huntian:system:tmuxAction", options);
  },
  listDockerContainers: async (sessionId, runtime) => {
    return ipcRenderer.invoke("huntian:system:listDockerContainers", { sessionId, runtime });
  },
  listDockerImages: async (sessionId, runtime) => {
    return ipcRenderer.invoke("huntian:system:listDockerImages", { sessionId, runtime });
  },
  getDockerStats: async (options) => {
    return ipcRenderer.invoke("huntian:system:dockerStats", options);
  },
  listAccelerators: async (sessionId) => {
    return ipcRenderer.invoke("huntian:system:listAccelerators", { sessionId });
  },
  listListeningPorts: async (sessionId) => {
    return ipcRenderer.invoke("huntian:system:listListeningPorts", { sessionId });
  },
  listSystemServices: async (sessionId) => {
    return ipcRenderer.invoke("huntian:system:listSystemServices", { sessionId });
  },
  systemServiceAction: async (options) => {
    return ipcRenderer.invoke("huntian:system:systemServiceAction", options);
  },
  dockerInspect: async (options) => {
    return ipcRenderer.invoke("huntian:system:dockerInspect", options);
  },
  dockerImageInspect: async (options) => {
    return ipcRenderer.invoke("huntian:system:dockerImageInspect", options);
  },
  dockerAction: async (options) => {
    return ipcRenderer.invoke("huntian:system:dockerAction", options);
  },
  dockerImageAction: async (options) => {
    return ipcRenderer.invoke("huntian:system:dockerImageAction", options);
  },
  kubectl: async (options) => {
    return ipcRenderer.invoke("huntian:system:kubectl", options);
  },
  openTerminalPopup: async (payload) => {
    return ipcRenderer.invoke("huntian:window:openTerminalPopup", payload);
  },
  logDiagnostic: async (payload) => {
    return ipcRenderer.invoke("huntian:diagnostics:log", payload);
  },
  onTerminalPopupConfig: (cb) => {
    terminalPopupConfigState.listeners.add(cb);
    const replay = terminalPopupConfigState.pending ?? terminalPopupConfigState.lastPayload;
    if (replay) {
      // Drain the one-shot pending slot once a live subscriber exists, but keep
      // lastPayload so remounts (AppLockGate delay, StrictMode) can resubscribe
      // and still receive the one-shot main post-loadURL payload.
      terminalPopupConfigState.pending = null;
      queueMicrotask(() => {
        try {
          cb(replay);
        } catch (err) {
          console.error("Terminal popup config callback failed", err);
        }
      });
    }
    return () => terminalPopupConfigState.listeners.delete(cb);
  },
  readRemoteHistory: async (sessionId, limit) => {
    return ipcRenderer.invoke("huntian:ssh:readRemoteHistory", { sessionId, limit });
  },
  generateKeyPair: async (options) => {
    return ipcRenderer.invoke("huntian:key:generate", options);
  },
  checkSshAgent: async (options) => {
    return ipcRenderer.invoke("huntian:ssh:check-agent", options);
  },
  getDefaultKeys: async () => {
    return ipcRenderer.invoke("huntian:ssh:get-default-keys");
  },
  resizeSession: (sessionId, cols, rows) => {
    ipcRenderer.send("huntian:resize", { sessionId, cols, rows });
  },
  clearSessionPtyBuffer: (sessionId) => {
    if (!sessionId) return;
    ipcRenderer.send("huntian:pty:clear", { sessionId });
  },
  setSessionFlowPaused: (sessionId, paused) => {
    ipcRenderer.send("huntian:flow", { sessionId, paused: Boolean(paused) });
  },
  setSessionFlowPausedAndWait: (sessionId, paused) =>
    ipcRenderer.invoke("huntian:terminal:setFlowPausedAndWait", {
      sessionId,
      paused: Boolean(paused),
    }),
  acquireSessionFlowPauseLease: (sessionId) =>
    ipcRenderer.invoke("huntian:terminal:acquireFlowPauseLease", { sessionId }),
  waitSessionFlowPauseLease: (sessionId, leaseId) =>
    ipcRenderer.invoke("huntian:terminal:waitFlowPauseLease", { sessionId, leaseId }),
  releaseSessionFlowPauseLease: (sessionId, leaseId, options) =>
    ipcRenderer.invoke("huntian:terminal:releaseFlowPauseLease", {
      sessionId,
      leaseId,
      keepPaused: options?.keepPaused === true,
    }),
  onTerminalOutputDrainRequest: (sessionId, cb) => {
    const listeners = ctx.terminalOutputDrainListeners;
    if (!listeners.has(sessionId)) listeners.set(sessionId, new Set());
    listeners.get(sessionId).add(cb);
    return () => {
      const set = listeners.get(sessionId);
      set?.delete(cb);
      if (set?.size === 0) listeners.delete(sessionId);
    };
  },
  respondTerminalOutputDrain: (requestId) => {
    ipcRenderer.send("huntian:terminal:output-drain-response", { requestId });
  },
  notifyTerminalSessionDisplayReady: (sessionId) => {
    ipcRenderer.send("huntian:terminal:display-ready", { sessionId });
  },
  ackSessionFlow: (sessionId, bytes) => {
    if (!sessionId || !Number.isFinite(bytes) || bytes <= 0) return;
    ipcRenderer.send("huntian:flow:ack", { sessionId, bytes });
  },
  closeSession: async (sessionId, options) => {
    const payload = {
      sessionId,
      ...(Number.isFinite(options?.bootEpoch) ? { bootEpoch: Number(options.bootEpoch) } : {}),
      ...(options?.retainOwnership === true ? { retainOwnership: true } : {}),
    };
    const epochScoped = Number.isFinite(options?.bootEpoch);
    // Unscoped closes keep the historical sync listener teardown so reconnect
    // paths that fire-and-forget closeSession still drop stale handlers.
    // Epoch-scoped closes are only used to dispose a superseded backend owner;
    // they must never clear preload listeners for the shared sessionId, because
    // a replacement boot may already have registered readiness/auto-login hooks.
    if (!epochScoped) {
      markTerminalDataSessionClosed(sessionId);
      clearSessionScopedTerminalListeners(sessionId);
    }
    try {
      await ipcRenderer.invoke("huntian:close:await", payload);
    } catch {
      ipcRenderer.send("huntian:close", payload);
    }
  },
  rebindTerminalSessionOutput: (sessionId, authorization) =>
    ipcRenderer.invoke("huntian:terminal:rebindOutput", { sessionId, authorization }),
  restoreTerminalSessionOutput: (sessionId, webContentsId, authorization) =>
    ipcRenderer.invoke("huntian:terminal:restoreOutput", { sessionId, webContentsId, authorization }),
  requestTerminalSessionSnapshot: (sessionId, authorization) =>
    ipcRenderer.invoke("huntian:terminal:requestSnapshot", { sessionId, authorization }),
  onTerminalSessionSnapshotRequest: (cb) => {
    const handler = (_event, payload) => {
      try {
        cb?.(payload);
      } catch {
        // Provider failures must not break the main process request.
      }
    };
    ipcRenderer.on("huntian:terminal:snapshot-request", handler);
    return () => ipcRenderer.removeListener("huntian:terminal:snapshot-request", handler);
  },
  respondTerminalSessionSnapshot: (
    requestId,
    snapshot,
    kittyKeyboardModeState,
    kittyKeyboardProtocolEnabled,
    passwordPromptActive,
    cwd,
    title,
    perCharacterInput,
  ) => {
    ipcRenderer.send("huntian:terminal:snapshot-response", {
      requestId,
      snapshot: typeof snapshot === "string" ? snapshot : "",
      perCharacterInput: typeof perCharacterInput === "boolean" ? perCharacterInput : undefined,
      kittyKeyboardModeState: sanitizeKittyKeyboardModeState(kittyKeyboardModeState),
      kittyKeyboardProtocolEnabled: typeof kittyKeyboardProtocolEnabled === "boolean"
        ? kittyKeyboardProtocolEnabled
        : undefined,
      passwordPromptActive: typeof passwordPromptActive === "boolean"
        ? passwordPromptActive
        : undefined,
      cwd: cwd === null ? null : typeof cwd === "string" ? cwd : undefined,
      title: title === null ? null : typeof title === "string" ? title : undefined,
    });
  },
  applyTerminalSessionSnapshot: (sessionId, snapshot, context, authorization) =>
    ipcRenderer.invoke("huntian:terminal:applySnapshot", {
      sessionId,
      snapshot: typeof snapshot === "string" ? snapshot : "",
      contextSnapshot: typeof context?.contextSnapshot === "string" ? context.contextSnapshot : "",
      contextViewportSnapshot: typeof context?.contextViewportSnapshot === "string"
        ? context.contextViewportSnapshot
        : "",
      contextScrollbackSnapshot: typeof context?.contextScrollbackSnapshot === "string"
        ? context.contextScrollbackSnapshot
        : "",
      alternateScreen: context?.alternateScreen === true,
      perCharacterInput: typeof context?.perCharacterInput === "boolean"
        ? context.perCharacterInput
        : undefined,
      kittyKeyboardModeState: sanitizeKittyKeyboardModeState(context?.kittyKeyboardModeState),
      kittyKeyboardProtocolEnabled: typeof context?.kittyKeyboardProtocolEnabled === "boolean"
        ? context.kittyKeyboardProtocolEnabled
        : undefined,
      passwordPromptActive: typeof context?.passwordPromptActive === "boolean"
        ? context.passwordPromptActive
        : undefined,
      cwd: context?.cwd === null ? null : typeof context?.cwd === "string" ? context.cwd : undefined,
      title: context?.title === null ? null : typeof context?.title === "string" ? context.title : undefined,
      authorization,
    }),
  markAttachPopupClosePrepared: (sessionId, authorization) =>
    ipcRenderer.invoke("huntian:terminal:markAttachClosePrepared", { sessionId, authorization }),
  onTerminalPopupPrepareClose: (cb) => {
    const handler = (_event, payload) => cb?.(payload);
    ipcRenderer.on("huntian:terminal-popup:prepare-close", handler);
    return () => ipcRenderer.removeListener("huntian:terminal-popup:prepare-close", handler);
  },
  onTerminalSessionApplySnapshot: (cb) => {
    const handler = (_event, payload) => {
      Promise.resolve().then(() => cb?.(payload)).then(
        (handled) => {
          if (handled !== true) return;
          ipcRenderer.send("huntian:terminal:apply-snapshot-response", {
            requestId: payload?.requestId,
            success: true,
          });
        },
        (err) => ipcRenderer.send("huntian:terminal:apply-snapshot-response", {
          requestId: payload?.requestId,
          success: false,
          error: err?.message || String(err),
        }),
      );
    };
    ipcRenderer.on("huntian:terminal:apply-snapshot", handler);
    return () => ipcRenderer.removeListener("huntian:terminal:apply-snapshot", handler);
  },
  setSessionEncoding: async (sessionId, encoding) => {
    // Try the SSH handler first; it returns { ok: false } for non-SSH
    // sessions (no session.stream). Telnet and serial sessions fall
    // through to terminalBridge's handler.
    const ssh = await ipcRenderer.invoke("huntian:ssh:setEncoding", { sessionId, encoding });
    if (ssh?.ok) return ssh;
    return ipcRenderer.invoke("huntian:terminal:setEncoding", { sessionId, encoding });
  },
  onZmodemEvent: (sessionId, cb) => {
    if (!zmodemListeners.has(sessionId)) zmodemListeners.set(sessionId, new Set());
    zmodemListeners.get(sessionId).add(cb);
    return () => {
      const set = zmodemListeners.get(sessionId);
      if (!set) return;
      set.delete(cb);
      if (set.size === 0) zmodemListeners.delete(sessionId);
    };
  },
  cancelZmodem: (sessionId, options) => {
    ipcRenderer.send("huntian:zmodem:cancel", { sessionId, options });
  },
  startZmodemDragDropUpload: (sessionId, files, uploadCommand) => {
    return ipcRenderer.invoke("huntian:zmodem:drag-drop-upload", {
      sessionId,
      files,
      uploadCommand,
    });
  },
  onZmodemOverwriteRequest: (sessionId, cb) => {
    if (!zmodemOverwriteListeners.has(sessionId)) zmodemOverwriteListeners.set(sessionId, new Set());
    zmodemOverwriteListeners.get(sessionId).add(cb);
    return () => {
      const set = zmodemOverwriteListeners.get(sessionId);
      if (!set) return;
      set.delete(cb);
      if (set.size === 0) zmodemOverwriteListeners.delete(sessionId);
    };
  },
  respondZmodemOverwrite: (payload) => {
    ipcRenderer.send("huntian:zmodem:overwrite-response", payload);
  },
  onSessionData: (sessionId, cb, options) => {
    const replayBacklog = options?.replayBacklog === true;
    if (!dataListeners.has(sessionId)) dataListeners.set(sessionId, new Set());
    dataListeners.get(sessionId).add(cb);
    if (replayBacklog) {
      if (!displayDataListeners.has(sessionId)) displayDataListeners.set(sessionId, new Set());
      displayDataListeners.get(sessionId).add(cb);
      const pendingEntry = terminalDataBacklog?.takeEntry?.(sessionId)
        ?? { data: terminalDataBacklog?.take?.(sessionId) || "", meta: undefined };
      if (pendingEntry.data || hasPluginPipelineIngressMarker(pendingEntry.meta)) {
        try {
          cb(pendingEntry.data, pendingEntry.meta);
        } catch (err) {
          console.error("Data callback failed", err);
        }
      }
    }
    return () => {
      const dataSet = dataListeners.get(sessionId);
      dataSet?.delete(cb);
      if (dataSet?.size === 0) dataListeners.delete(sessionId);

      if (!replayBacklog) return;
      const displaySet = displayDataListeners.get(sessionId);
      displaySet?.delete(cb);
      if (displaySet?.size === 0) displayDataListeners.delete(sessionId);
    };
  },
  onSessionExit: (sessionId, cb) => {
    if (!exitListeners.has(sessionId)) exitListeners.set(sessionId, new Set());
    exitListeners.get(sessionId).add(cb);
    return () => {
      const set = exitListeners.get(sessionId);
      set?.delete(cb);
      if (set?.size === 0) exitListeners.delete(sessionId);
    };
  },
  onTelnetAutoLoginComplete: (sessionId, cb) => {
    if (!telnetAutoLoginCompleteListeners.has(sessionId)) {
      telnetAutoLoginCompleteListeners.set(sessionId, new Set());
    }
    telnetAutoLoginCompleteListeners.get(sessionId).add(cb);
    return () => removeSessionListener(telnetAutoLoginCompleteListeners, sessionId, cb);
  },
  onTelnetAutoLoginCancelled: (sessionId, cb) => {
    if (!telnetAutoLoginCancelledListeners.has(sessionId)) {
      telnetAutoLoginCancelledListeners.set(sessionId, new Set());
    }
    telnetAutoLoginCancelledListeners.get(sessionId).add(cb);
    return () => removeSessionListener(telnetAutoLoginCancelledListeners, sessionId, cb);
  },
  onMoshSessionReady: (sessionId, cb) => {
    if (!moshSessionReadyListeners.has(sessionId)) {
      moshSessionReadyListeners.set(sessionId, new Set());
    }
    moshSessionReadyListeners.get(sessionId).add(cb);
    return () => removeSessionListener(moshSessionReadyListeners, sessionId, cb);
  },
  onTelnetEchoMode: (sessionId, cb) => {
    if (!telnetEchoModeListeners.has(sessionId)) {
      telnetEchoModeListeners.set(sessionId, new Set());
    }
    telnetEchoModeListeners.get(sessionId).add(cb);
    return () => removeSessionListener(telnetEchoModeListeners, sessionId, cb);
  },
  getTelnetEchoMode: (sessionId) =>
    ipcRenderer.invoke("huntian:telnet:getEchoMode", { sessionId }),
  onAuthFailed: (sessionId, cb) => {
    if (!authFailedListeners.has(sessionId)) authFailedListeners.set(sessionId, new Set());
    authFailedListeners.get(sessionId).add(cb);
    return () => removeSessionListener(authFailedListeners, sessionId, cb);
  },
  // Keyboard-interactive authentication (2FA/MFA)
  onKeyboardInteractive: (cb) => {
    keyboardInteractiveListeners.add(cb);
    return () => keyboardInteractiveListeners.delete(cb);
  },
  onKeyboardInteractiveCancelled: (cb) => {
    keyboardInteractiveCancelledListeners.add(cb);
    return () => keyboardInteractiveCancelledListeners.delete(cb);
  },
  respondKeyboardInteractive: async (requestId, responses, cancelled = false) => {
    return ipcRenderer.invoke("huntian:keyboard-interactive:respond", {
      requestId,
      responses,
      cancelled,
    });
  },
  onHostKeyVerification: (cb) => {
    hostKeyVerificationListeners.add(cb);
    return () => hostKeyVerificationListeners.delete(cb);
  },
  respondHostKeyVerification: async (requestId, accept, addToKnownHosts = false) => {
    return ipcRenderer.invoke("huntian:host-key:respond", {
      requestId,
      accept,
      addToKnownHosts,
    });
  },
  // Passphrase request for encrypted SSH keys
  onPassphraseRequest: (cb) => {
    passphraseListeners.add(cb);
    return () => passphraseListeners.delete(cb);
  },
  respondPassphrase: async (requestId, passphrase, cancelled = false) => {
    return ipcRenderer.invoke("huntian:passphrase:respond", {
      requestId,
      passphrase,
      cancelled,
    });
  },
  respondPassphraseSkip: async (requestId) => {
    return ipcRenderer.invoke("huntian:passphrase:respond", {
      requestId,
      passphrase: '',
      skipped: true,
    });
  },
  onPassphraseTimeout: (cb) => {
    passphraseTimeoutListeners.add(cb);
    return () => passphraseTimeoutListeners.delete(cb);
  },
  onPassphraseCancelled: (cb) => {
    passphraseCancelledListeners.add(cb);
    return () => passphraseCancelledListeners.delete(cb);
  },
  onPassphraseAuthFailed: (cb) => {
    passphraseAuthFailedListeners.add(cb);
    return () => passphraseAuthFailedListeners.delete(cb);
  },
  // FIDO2 PIN / touch presence prompts
  onFidoPromptRequest: (cb) => {
    fidoPromptListeners.add(cb);
    return () => fidoPromptListeners.delete(cb);
  },
  respondFidoPrompt: async (requestId, response, cancelled = false) => {
    return ipcRenderer.invoke("huntian:fido-prompt:respond", {
      requestId,
      response,
      cancelled,
    });
  },
  onFidoPromptTimeout: (cb) => {
    fidoPromptTimeoutListeners.add(cb);
    return () => fidoPromptTimeoutListeners.delete(cb);
  },
  onFidoPromptCancelled: (cb) => {
    fidoPromptCancelledListeners.add(cb);
    return () => fidoPromptCancelledListeners.delete(cb);
  },
  openSftp: async (options) => {
      const result = await ipcRenderer.invoke("huntian:sftp:open", options);
      return result.sftpId;
    },
  openSftpForSession: async (sessionId, options) => {
    const result = await ipcRenderer.invoke("huntian:sftp:openForSession", {
      ...(options || {}),
      sessionId,
      expectedEndpoint: options,
    });
    if (
      options?.requireExactSourceSession === true
      && result.sourceSessionId !== sessionId
    ) {
      if (result.sftpId) {
        try {
          await ipcRenderer.invoke("huntian:sftp:close", { sftpId: result.sftpId });
        } catch {
          // Best-effort cleanup before rejecting an invalid strict binding.
        }
      }
      throw new Error("The requested terminal connection is no longer available");
    }
    return result.sftpId;
  },
  listSftp: async (sftpId, path, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:list", { sftpId, path, encoding });
  },
  realpathSftp: async (sftpId, path, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:realpath", { sftpId, path, encoding });
  },
  readSftp: async (sftpId, path, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:read", { sftpId, path, encoding });
  },
  readSftpBinary: async (sftpId, path, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:readBinary", { sftpId, path, encoding });
  },
  writeSftp: async (sftpId, path, content, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:write", { sftpId, path, content, encoding });
  },
  writeSftpBinary: async (sftpId, path, content, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:writeBinary", { sftpId, path, content, encoding });
  },
  closeSftp: async (sftpId) => {
    return ipcRenderer.invoke("huntian:sftp:close", { sftpId });
  },
  retainSftpTransferSession: async (sftpId, leaseId) => {
    return ipcRenderer.invoke("huntian:transfer:retain-sftp-session", { sftpId, leaseId });
  },
  releaseSftpTransferSession: async (sftpId, leaseId) => {
    return ipcRenderer.invoke("huntian:transfer:release-sftp-session", { sftpId, leaseId });
  },
  mkdirSftp: async (sftpId, path, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:mkdir", { sftpId, path, encoding });
  },
  deleteSftp: async (sftpId, path, encoding, expectedType) => {
    return ipcRenderer.invoke("huntian:sftp:delete", { sftpId, path, encoding, expectedType });
  },
  renameSftp: async (sftpId, oldPath, newPath, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:rename", { sftpId, oldPath, newPath, encoding });
  },
  statSftp: async (sftpId, path, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:stat", { sftpId, path, encoding });
  },
  lstatSftp: async (sftpId, path, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:lstat", { sftpId, path, encoding });
  },
  chmodSftp: async (sftpId, path, mode, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:chmod", { sftpId, path, mode, encoding });
  },
  extractSftpArchive: async (sftpId, path, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:extract", { sftpId, path, encoding });
  },
  getSftpHomeDir: async (sftpId, encoding) => {
    return ipcRenderer.invoke("huntian:sftp:homeDir", { sftpId, encoding });
  },
  // Local filesystem operations
  listLocalDir: async (path) => {
    return ipcRenderer.invoke("huntian:local:list", { path });
  },
  readLocalFile: async (path, options) => {
    return ipcRenderer.invoke("huntian:local:read", {
      path,
      maxBytes: options?.maxBytes,
    });
  },
  writeLocalFile: async (path, content) => {
    return ipcRenderer.invoke("huntian:local:write", { path, content });
  },
  deleteLocalFile: async (path, expectedType) => {
    return ipcRenderer.invoke("huntian:local:delete", { path, expectedType });
  },
  renameLocalFile: async (oldPath, newPath) => {
    return ipcRenderer.invoke("huntian:local:rename", { oldPath, newPath });
  },
  extractLocalArchive: async (path) => {
    return ipcRenderer.invoke("huntian:local:extract", { path });
  },
  mkdirLocal: async (path) => {
    return ipcRenderer.invoke("huntian:local:mkdir", { path });
  },
  statLocal: async (path) => {
    return ipcRenderer.invoke("huntian:local:stat", { path });
  },
  lstatLocal: async (path) => {
    return ipcRenderer.invoke("huntian:local:lstat", { path });
  },
  realpathLocal: async (path) => {
    return ipcRenderer.invoke("huntian:local:realpath", { path });
  },
  listLocalTree: async (path, options = {}) => {
    const onProgress = typeof options?.onProgress === "function" ? options.onProgress : null;
    const onEntries = typeof options?.onEntries === "function" ? options.onEntries : null;
    const token = typeof options?.scanId === "string" && options.scanId
      ? options.scanId
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const progressChannel = onProgress
      ? `huntian:local:tree-progress:${token}`
      : undefined;
    const entriesChannel = onEntries
      ? `huntian:local:tree-entries:${token}`
      : undefined;
    const cancelChannel = `huntian:local:tree-cancel:${token}`;
    const progressHandler = onProgress && progressChannel
      ? (_event, stats) => {
        try {
          onProgress(stats);
        } catch {
          // Ignore renderer progress handler errors so the scan can finish.
        }
      }
      : null;
    // Entry batches arrive on a different channel than the invoke reply. If we
    // tear down the listener when invoke resolves, nested-folder batches that
    // are still in the IPC queue are dropped (top-level files look fine).
    let settleEntriesStream = null;
    const entriesStreamDone = onEntries && entriesChannel
      ? new Promise((resolve) => {
        settleEntriesStream = resolve;
      })
      : null;
    const entriesHandler = onEntries && entriesChannel
      ? (_event, payload) => {
        if (payload && typeof payload === "object" && !Array.isArray(payload) && payload.type === "tree-end") {
          settleEntriesStream?.();
          return;
        }
        try {
          if (Array.isArray(payload)) onEntries(payload);
        } catch {
          // Ignore batch handler errors so the scan can finish.
        }
      }
      : null;
    if (progressHandler && progressChannel) {
      ipcRenderer.on(progressChannel, progressHandler);
    }
    if (entriesHandler && entriesChannel) {
      ipcRenderer.on(entriesChannel, entriesHandler);
    }
    try {
      const result = await ipcRenderer.invoke("huntian:local:tree", {
        path,
        progressChannel,
        entriesChannel,
        cancelChannel,
        limits: options?.limits,
      });
      if (entriesStreamDone) {
        // Wait for the main-process end marker so late nested batches are not
        // lost. Fail the scan if the marker never arrives (do not pretend a
        // partial tree is complete).
        let timedOut = false;
        await Promise.race([
          entriesStreamDone,
          new Promise((resolve) => {
            setTimeout(() => {
              timedOut = true;
              resolve();
            }, 5_000);
          }),
        ]);
        if (timedOut) {
          throw new Error("Local tree scan ended without a completion marker");
        }
      }
      return result;
    } finally {
      settleEntriesStream?.();
      if (progressHandler && progressChannel) {
        ipcRenderer.removeListener(progressChannel, progressHandler);
      }
      if (entriesHandler && entriesChannel) {
        ipcRenderer.removeListener(entriesChannel, entriesHandler);
      }
    }
  },
  cancelLocalTreeScan: async (scanId) => {
    if (typeof scanId === "string" && scanId) {
      ipcRenderer.send(`huntian:local:tree-cancel:${scanId}`);
    }
  },
  getHomeDir: async () => {
    return ipcRenderer.invoke("huntian:local:homedir");
  },
  listDrives: async () => {
    return ipcRenderer.invoke("huntian:local:drives");
  },
  getSystemInfo: async () => {
    return ipcRenderer.invoke("huntian:system:info");
  },
  // Read system known_hosts file
  readKnownHosts: async () => {
    return ipcRenderer.invoke("huntian:known-hosts:read");
  },
  setTheme: async (theme) => {
    return ipcRenderer.invoke("huntian:setTheme", theme);
  },
  setBackgroundColor: async (color) => {
    return ipcRenderer.invoke("huntian:setBackgroundColor", color);
  },
  setWindowOpacity: async (opacity) => {
    return ipcRenderer.invoke("huntian:setWindowOpacity", opacity);
  },
  setWindowBackgroundBlur: async (enabled) => {
    return ipcRenderer.invoke("huntian:setWindowBackgroundBlur", enabled);
  },
  setAppIconVariant: async (variant) => {
    return ipcRenderer.invoke("huntian:setAppIconVariant", variant);
  },
  setLanguage: async (language) => {
    return ipcRenderer.invoke("huntian:setLanguage", language);
  },
  onLanguageChanged: (cb) => {
    languageChangeListeners.add(cb);
    return () => languageChangeListeners.delete(cb);
  },
  // Transfer state is delivered only through onGlobalSftpTransferEvent.
  startStreamTransfer: async (options) => ipcRenderer.invoke("huntian:transfer:start", options),
  cancelTransfer: async (transferId) => {
    return ipcRenderer.invoke("huntian:transfer:cancel", { transferId });
  },
  clearPendingTransferCancel: async (transferId) => {
    return ipcRenderer.invoke("huntian:transfer:clear-pending-cancel", { transferId });
  },
  pauseTransfer: async (transferId) => {
    return ipcRenderer.invoke("huntian:transfer:pause", { transferId });
  },
  resumeTransfer: async (transferId) => {
    return ipcRenderer.invoke("huntian:transfer:resume", { transferId });
  },
  prioritizeTransfer: async (transferId) => {
    return ipcRenderer.invoke("huntian:transfer:prioritize", { transferId });
  },
  setGlobalTransferConcurrency: async (limit) => {
    return ipcRenderer.invoke("huntian:transfer:set-concurrency", { limit });
  },
  cleanupTransferArtifacts: async (payload) => {
    return ipcRenderer.invoke("huntian:transfer:cleanup", payload);
  },
  onGlobalSftpTransferEvent: (callback) => {
    globalSftpTransferListeners.add(callback);
    return () => globalSftpTransferListeners.delete(callback);
  },
  sameHostCopyDirectory: async (sftpId, sourcePath, targetPath, encoding, transferId) => {
    return ipcRenderer.invoke("huntian:transfer:same-host-copy-dir", { sftpId, sourcePath, targetPath, encoding, transferId });
  },
  // Compressed folder upload
  startCompressedUpload: async (options) => {
    return ipcRenderer.invoke("huntian:compress:start", options);
  },
  cancelCompressedUpload: async (compressionId) => {
    return ipcRenderer.invoke("huntian:compress:cancel", { compressionId });
  },
  pauseCompressedUpload: async (compressionId) => {
    return ipcRenderer.invoke("huntian:compress:pause", { compressionId });
  },
  resumeCompressedUpload: async (compressionId) => {
    return ipcRenderer.invoke("huntian:compress:resume", { compressionId });
  },
  checkCompressedUploadSupport: async (sftpId) => {
    return ipcRenderer.invoke("huntian:compress:checkSupport", { sftpId });
  },
  // Window controls for custom title bar
  windowMinimize: () => ipcRenderer.invoke("huntian:window:minimize"),
  windowMaximize: () => ipcRenderer.invoke("huntian:window:maximize"),
  windowClose: () => ipcRenderer.invoke("huntian:window:close"),
  windowIsMaximized: () => ipcRenderer.invoke("huntian:window:isMaximized"),
  windowIsFullscreen: () => ipcRenderer.invoke("huntian:window:isFullscreen"),
  windowFocus: () => ipcRenderer.invoke("huntian:window:focus"),
  setTerminalKeyboardFocus: (focused) => ipcRenderer.send(
    "huntian:window:set-terminal-keyboard-focus",
    { focused: focused === true },
  ),
  setWindowTitle: (title) => ipcRenderer.invoke("huntian:window:setTitle", title),
  openSessionInNewWindow: (payload) => ipcRenderer.invoke("huntian:window:openSession", payload),
  openEditorWindow: (payload) => ipcRenderer.invoke("huntian:window:openEditor", payload),
  focusEditorWindow: (editorId) => ipcRenderer.invoke("huntian:window:focusEditor", { editorId }),
  closeEditorWindowTabs: (payload) => ipcRenderer.invoke("huntian:window:closeEditorTabs", payload),
  saveEditorWindowTab: (payload) => ipcRenderer.invoke("huntian:editorWindow:save", payload),
  dockEditorWindowTab: (payload) => ipcRenderer.invoke("huntian:editorWindow:dock", payload),
  reportEditorWindowDirty: (payload) => ipcRenderer.send("huntian:editorWindow:dirty", payload),
  reportEditorWindowTabsClosed: (payload) => ipcRenderer.send("huntian:editorWindow:tabsClosed", payload),
  remapEditorWindowSession: (payload) => ipcRenderer.send("huntian:editorWindow:remapSession", payload),
  onEditorWindowOpenTab: (cb) => {
    const editorOpenTabState = ctx.editorOpenTabState || { pending: [], listeners: new Set() };
    const receive = (payload) => {
      try {
        cb(payload);
        ipcRenderer.send("huntian:window:editorOpenTabResult", { requestId: payload.requestId, ok: true });
      } catch (err) {
        ipcRenderer.send("huntian:window:editorOpenTabResult", {
          requestId: payload.requestId,
          ok: false,
          error: err?.message || "Failed to open editor tab",
        });
      }
    };
    editorOpenTabState.listeners.add(receive);
    // Drain only to the currently mounted receiver. Deferring this would let
    // StrictMode cleanup leave a stale callback holding the transfer.
    for (const payload of editorOpenTabState.pending.splice(0)) receive(payload);
    ipcRenderer.send("huntian:window:editorReady");
    return () => editorOpenTabState.listeners.delete(receive);
  },
  onEditorWindowActivateTab: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:window:editorActivateTab", handler);
    return () => ipcRenderer.removeListener("huntian:window:editorActivateTab", handler);
  },
  onEditorWindowCloseTabs: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:window:editorCloseTabs", handler);
    return () => ipcRenderer.removeListener("huntian:window:editorCloseTabs", handler);
  },
  reportEditorWindowCloseTabsResult: (payload) => {
    ipcRenderer.send("huntian:window:editorCloseTabsResult", payload);
  },
  onEditorWindowRemapSession: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:window:editorRemapSession", handler);
    return () => ipcRenderer.removeListener("huntian:window:editorRemapSession", handler);
  },
  onEditorWindowSaveRequest: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:window:editorSaveRequest", handler);
    return () => ipcRenderer.removeListener("huntian:window:editorSaveRequest", handler);
  },
  reportEditorWindowSaveResult: (payload) => {
    ipcRenderer.send("huntian:window:editorSaveResult", payload);
  },
  onEditorWindowDockRequest: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:window:editorDockRequest", handler);
    return () => ipcRenderer.removeListener("huntian:window:editorDockRequest", handler);
  },
  reportEditorWindowDockResult: (payload) => {
    ipcRenderer.send("huntian:window:editorDockResult", payload);
  },
  onEditorWindowDirtyChanged: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:window:editorDirtyChanged", handler);
    return () => ipcRenderer.removeListener("huntian:window:editorDirtyChanged", handler);
  },
  onEditorWindowTabsClosed: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:window:editorTabsClosed", handler);
    return () => ipcRenderer.removeListener("huntian:window:editorTabsClosed", handler);
  },
  onOpenSessionInNewWindow: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:window:openSession", handler);
    return () => ipcRenderer.removeListener("huntian:window:openSession", handler);
  },
  onWindowCommandCloseRequested: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("huntian:window:command-close", handler);
    return () => ipcRenderer.removeListener("huntian:window:command-close", handler);
  },
  onWindowFullScreenChanged: (cb) => {
    fullscreenChangeListeners.add(cb);
    return () => fullscreenChangeListeners.delete(cb);
  },
  onWindowShown: (cb) => {
    windowShownListeners.add(cb);
    return () => windowShownListeners.delete(cb);
  },
  onWindowFocusRequested: (cb) => {
    windowFocusRequestedListeners.add(cb);
    return () => windowFocusRequestedListeners.delete(cb);
  },
  onWindowWillHide: (cb) => {
    windowWillHideListeners.add(cb);
    return () => windowWillHideListeners.delete(cb);
  },
  
  // Settings window
  openSettingsWindow: () => ipcRenderer.invoke("huntian:settings:open"),
  closeSettingsWindow: () => ipcRenderer.invoke("huntian:settings:close"),

  // Cross-window settings sync
  notifySettingsChanged: (payload) => ipcRenderer.send("huntian:settings:changed", payload),
  onSettingsChanged: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:settings:changed", handler);
    return () => ipcRenderer.removeListener("huntian:settings:changed", handler);
  },
  getAppLockRuntimeState: () => ipcRenderer.invoke("huntian:appLock:getRuntimeState"),
  getAppLockSettings: () => ipcRenderer.invoke("huntian:appLock:getSettings"),
  setAppLockTimeoutMinutes: (timeoutMinutes) =>
    ipcRenderer.invoke("huntian:appLock:setTimeoutMinutes", timeoutMinutes),
  requestAppLockEnable: () => ipcRenderer.invoke("huntian:appLock:requestEnable"),
  requestAppLockDisable: (currentPassword) =>
    ipcRenderer.invoke("huntian:appLock:requestDisable", currentPassword),
  requestAppLockReset: (currentPassword) =>
    ipcRenderer.invoke("huntian:appLock:requestReset", currentPassword),
  requestAppLockPasswordChange: (input) =>
    ipcRenderer.invoke("huntian:appLock:requestPasswordChange", input),
  setAppLockRuntimeLocked: (reason) =>
    ipcRenderer.invoke("huntian:appLock:setLocked", reason),
  requestAppLockUnlock: (password) =>
    ipcRenderer.invoke("huntian:appLock:requestUnlock", password),
  getAppLockSystemUnlockStatus: () =>
    ipcRenderer.invoke("huntian:appLock:getSystemUnlockStatus"),
  setAppLockSystemUnlockEnabled: (input) =>
    ipcRenderer.invoke("huntian:appLock:setSystemUnlockEnabled", input),
  requestAppLockSystemUnlock: () =>
    ipcRenderer.invoke("huntian:appLock:requestSystemUnlock"),
  reportAppLockActivity: () =>
    ipcRenderer.invoke("huntian:appLock:reportActivity"),
  onAppLockSettingsChanged: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:appLock:settingsChanged", handler);
    return () => ipcRenderer.removeListener("huntian:appLock:settingsChanged", handler);
  },
  onAppLockRuntimeStateChanged: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:appLock:runtimeStateChanged", handler);
    return () => ipcRenderer.removeListener("huntian:appLock:runtimeStateChanged", handler);
  },
  getSshDebugLogInfo: () => ipcRenderer.invoke("huntian:sshDebugLog:info"),
  openSshDebugLogDir: () => ipcRenderer.invoke("huntian:sshDebugLog:openDir"),

  // Cloud sync session (in-memory only, shared across windows)
  cloudSyncSetSessionPassword: (password) =>
    ipcRenderer.invoke("huntian:cloudSync:session:setPassword", password),
  onCloudSyncSessionPasswordAvailable: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("huntian:cloudSync:session:passwordAvailable", handler);
    return () => ipcRenderer.removeListener("huntian:cloudSync:session:passwordAvailable", handler);
  },
  cloudSyncGetSessionPassword: () =>
    ipcRenderer.invoke("huntian:cloudSync:session:getPassword"),
  cloudSyncClearSessionPassword: () =>
    ipcRenderer.invoke("huntian:cloudSync:session:clearPassword"),

  // Cloud sync network operations (proxied via main process)
  cloudSyncWebdavInitialize: (config) =>
    ipcRenderer.invoke("huntian:cloudSync:webdav:initialize", { config }),
  cloudSyncWebdavUpload: (config, syncedFile) =>
    ipcRenderer.invoke("huntian:cloudSync:webdav:upload", { config, syncedFile }),
  cloudSyncWebdavDownload: (config) =>
    ipcRenderer.invoke("huntian:cloudSync:webdav:download", { config }),
  cloudSyncWebdavDelete: (config) =>
    ipcRenderer.invoke("huntian:cloudSync:webdav:delete", { config }),

  cloudSyncS3Initialize: (config) =>
    ipcRenderer.invoke("huntian:cloudSync:s3:initialize", { config }),
  cloudSyncS3Upload: (config, syncedFile) =>
    ipcRenderer.invoke("huntian:cloudSync:s3:upload", { config, syncedFile }),
  cloudSyncS3Download: (config) =>
    ipcRenderer.invoke("huntian:cloudSync:s3:download", { config }),
  cloudSyncS3Delete: (config) =>
    ipcRenderer.invoke("huntian:cloudSync:s3:delete", { config }),
  
  // Open URL in default browser
  openExternal: (url) => ipcRenderer.invoke("huntian:openExternal", url),
  focusHostBrowser: (hostId) => ipcRenderer.invoke("huntian:host-browser:focus", hostId),
  setHostBrowserPanelLayout: (options) => ipcRenderer.invoke("huntian:host-browser:panel-layout", options),
  closeHostBrowserPanel: (browserId) => ipcRenderer.invoke("huntian:host-browser:panel-close", browserId),
  getHostBrowserPanelState: (browserId) => ipcRenderer.invoke("huntian:host-browser:snapshot", browserId),
  commandHostBrowserPanel: (browserId, command) => ipcRenderer.invoke("huntian:host-browser:command", command, browserId),
  listHostBrowserPanelBookmarks: (browserId) => ipcRenderer.invoke("huntian:host-browser:bookmarks:list", browserId),
  saveHostBrowserPanelBookmark: (browserId, bookmark) => ipcRenderer.invoke("huntian:host-browser:bookmarks:upsert", bookmark, browserId),
  removeHostBrowserPanelBookmark: (browserId, id) => ipcRenderer.invoke("huntian:host-browser:bookmarks:remove", id, browserId),
  listHostBrowserPanelDownloads: (browserId) => ipcRenderer.invoke("huntian:host-browser:downloads:list", browserId),
  commandHostBrowserPanelDownload: (browserId, command) => ipcRenderer.invoke("huntian:host-browser:downloads:command", command, browserId),
  onHostBrowserPanelEvent: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on("huntian:host-browser:panel-event", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:panel-event", listener);
  },
  openHostBrowserUrl: (options) => ipcRenderer.invoke("huntian:host-browser:panel-url", options),
  requestHostBrowserPanel: (request) => ipcRenderer.invoke("huntian:host-browser:request-panel", request),
  onHostBrowserPanelRequest: (callback) => {
    hostBrowserPanelListeners.add(callback);
    for (const request of pendingHostBrowserPanels.splice(0)) callback(request);
    return () => hostBrowserPanelListeners.delete(callback);
  },
  openHostBrowser: (options) => ipcRenderer.invoke("huntian:host-browser:open", options),
  getHostBrowserBookmarks: () => ipcRenderer.invoke("huntian:host-browser:bookmarks:get-all"),
  applyHostBrowserBookmarks: (items) => ipcRenderer.invoke("huntian:host-browser:bookmarks:apply", items),
  onHostBrowserBookmarksChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("huntian:host-browser:bookmarks-changed", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:bookmarks-changed", listener);
  },
  openPath: (path) => ipcRenderer.invoke("huntian:openPath", path),

  // App info
  getAppInfo: () => ipcRenderer.invoke("huntian:app:getInfo"),
  ptyGetChildProcesses: (sessionId) =>
    ipcRenderer.invoke("huntian:pty:childProcesses", sessionId),
  confirmCloseBusy: (payload) =>
    ipcRenderer.invoke("huntian:dialog:confirmCloseBusy", payload),
  getVaultBackupCapabilities: () =>
    ipcRenderer.invoke("huntian:vaultBackups:capabilities"),
  createVaultBackup: (payload) =>
    ipcRenderer.invoke("huntian:vaultBackups:create", payload),
  listVaultBackups: () =>
    ipcRenderer.invoke("huntian:vaultBackups:list"),
  readVaultBackup: (payload) =>
    ipcRenderer.invoke("huntian:vaultBackups:read", payload),
  trimVaultBackups: (payload) =>
    ipcRenderer.invoke("huntian:vaultBackups:trim", payload),
  clearVaultBackups: () =>
    ipcRenderer.invoke("huntian:vaultBackups:clear"),
  openVaultBackupDir: () =>
    ipcRenderer.invoke("huntian:vaultBackups:openDir"),
  // Subscribe to cross-window "backups changed" events emitted by the
  // main process whenever a create/trim actually mutated the on-disk
  // set. Returns an unsubscribe function so React-style consumers can
  // release the listener on unmount without leaking IPC handlers.
  onVaultBackupsChanged: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = () => {
      try { handler(); } catch (error) {
        console.warn("[preload] onVaultBackupsChanged handler threw:", error);
      }
    };
    ipcRenderer.on("huntian:vaultBackups:changed", listener);
    return () => {
      try { ipcRenderer.removeListener("huntian:vaultBackups:changed", listener); }
      catch { /* ignore */ }
    };
  },

  // Tell main process the renderer has mounted/painted (used to avoid initial blank screen).
  rendererReady: () => ipcRenderer.send("huntian:renderer:ready"),

  onSshDeepLink: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:deepLink:ssh", handler);
    return () => ipcRenderer.removeListener("huntian:deepLink:ssh", handler);
  },
  onTelnetDeepLink: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:deepLink:telnet", handler);
    return () => ipcRenderer.removeListener("huntian:deepLink:telnet", handler);
  },
  onOpenTerminalPath: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:openTerminalPath", handler);
    return () => ipcRenderer.removeListener("huntian:openTerminalPath", handler);
  },
  onColdStartIntentsSettled: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("huntian:startup:coldStartIntentsSettled", handler);
    return () => ipcRenderer.removeListener("huntian:startup:coldStartIntentsSettled", handler);
  },
  setSshDeepLinkEnabled: (enabled) =>
    ipcRenderer.invoke("huntian:deepLink:ssh:setEnabled", { enabled }),
  getSshDeepLinkEnabled: () =>
    ipcRenderer.invoke("huntian:deepLink:ssh:getEnabled"),

  onJmsDeepLink: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on("huntian:deepLink:jms", handler);
    return () => ipcRenderer.removeListener("huntian:deepLink:jms", handler);
  },
  setJmsDeepLinkEnabled: (enabled) =>
    ipcRenderer.invoke("huntian:deepLink:jms:setEnabled", { enabled }),
  getJmsDeepLinkEnabled: () =>
    ipcRenderer.invoke("huntian:deepLink:jms:getEnabled"),

  setExplorerContextMenuEnabled: (enabled) =>
    ipcRenderer.invoke("huntian:explorerContextMenu:setEnabled", { enabled }),
  getExplorerContextMenuEnabled: () =>
    ipcRenderer.invoke("huntian:explorerContextMenu:getEnabled"),

  // Quit guard: main process asks whether any editor tabs have unsaved changes.
  // Returns an unsubscribe function so React effects can clean up on unmount.
  onCheckDirtyEditors: (listener) => {
    const handler = (_event, request) => listener(request);
    ipcRenderer.on("app:query-dirty-editors", handler);
    return () => ipcRenderer.removeListener("app:query-dirty-editors", handler);
  },
  // Renderer reports the dirty-check result back to the main process.
  reportDirtyEditorsResult: (hasDirty, reason, options) => ipcRenderer.send("app:dirty-editors-result", {
    hasDirty, reason, requestId: options?.requestId, pending: options?.pending === true,
  }),
  
  // Port Forwarding API
  startPortForward: async (options) => {
    return ipcRenderer.invoke("huntian:portforward:start", options);
  },
  stopPortForward: async (tunnelId) => {
    return ipcRenderer.invoke("huntian:portforward:stop", { tunnelId });
  },
  getPortForwardStatus: async (tunnelId) => {
    return ipcRenderer.invoke("huntian:portforward:status", { tunnelId });
  },
  subscribePortForward: async (tunnelId) => {
    return ipcRenderer.invoke("huntian:portforward:subscribe", { tunnelId });
  },
  listPortForwards: async () => {
    return ipcRenderer.invoke("huntian:portforward:list");
  },
  getPortForwardSnapshot: async () => {
    return ipcRenderer.invoke("huntian:portforward:snapshot");
  },
  subscribePortForwardRuntime: async () => {
    return ipcRenderer.invoke("huntian:portforward:subscribeRuntime");
  },
  unsubscribePortForwardRuntime: async () => {
    return ipcRenderer.invoke("huntian:portforward:unsubscribeRuntime");
  },
  stopAllPortForwards: async () => {
    return ipcRenderer.invoke("huntian:portforward:stopAll");
  },
  stopPortForwardByRuleId: async (ruleId) => {
    return ipcRenderer.invoke("huntian:portforward:stopByRuleId", { ruleId });
  },
  onPortForwardStatus: (tunnelId, cb) => {
    if (!portForwardStatusListeners.has(tunnelId)) {
      portForwardStatusListeners.set(tunnelId, new Set());
    }
    portForwardStatusListeners.get(tunnelId).add(cb);
    return () => {
      portForwardStatusListeners.get(tunnelId)?.delete(cb);
      if (portForwardStatusListeners.get(tunnelId)?.size === 0) {
        portForwardStatusListeners.delete(tunnelId);
      }
    };
  },
  onPortForwardRuntime: (cb) => {
    portForwardRuntimeListeners.add(cb);
    return () => {
      portForwardRuntimeListeners.delete(cb);
    };
  },
  // Chain progress listener for jump host connections
  onChainProgress: (cb) => {
    const id = randomUUID();
    chainProgressListeners.set(id, cb);
    return () => {
      chainProgressListeners.delete(id);
    };
  },
  onConnectionReuseFallback: (cb) => {
    connectionReuseFallbackListeners.add(cb);
    return () => {
      connectionReuseFallbackListeners.delete(cb);
    };
  },
  // SFTP connection progress listener (auth method logs)
  onSftpConnectionProgress: (cb) => {
    sftpConnectionProgressListeners.add(cb);
    return () => {
      sftpConnectionProgressListeners.delete(cb);
    };
  },

  // OAuth callback server — two-step so the renderer can learn the bound
  // port (which may differ from the preferred 45678 if it was in use) and
  // embed it into the provider's redirect_uri before opening the browser.
  prepareOAuthCallback: () => ipcRenderer.invoke("oauth:prepareCallback"),
  awaitOAuthCallback: (expectedState, sessionId) =>
    ipcRenderer.invoke("oauth:awaitCallback", expectedState, sessionId),
  cancelOAuthCallback: (sessionId) => ipcRenderer.invoke("oauth:cancelCallback", sessionId),

  // GitHub Device Flow (proxied via main process to avoid CORS)
  githubStartDeviceFlow: (options) => ipcRenderer.invoke("huntian:github:deviceFlow:start", options),
  githubPollDeviceFlowToken: (options) => ipcRenderer.invoke("huntian:github:deviceFlow:poll", options),
  githubCancelDeviceFlowPoll: (pollId) => ipcRenderer.invoke("huntian:github:deviceFlow:cancelPoll", pollId),
  githubDownloadGistRawContent: (options) => ipcRenderer.invoke("huntian:github:gistRawContent", options),

  // Google OAuth (proxied via main process to avoid CORS)
  googleExchangeCodeForTokens: (options) =>
    ipcRenderer.invoke("huntian:google:oauth:exchange", options),
  googleRefreshAccessToken: (options) =>
    ipcRenderer.invoke("huntian:google:oauth:refresh", options),
  googleGetUserInfo: (options) =>
    ipcRenderer.invoke("huntian:google:oauth:userinfo", options),

  // Google Drive API (proxied via main process to avoid CORS/COEP issues in renderer)
  googleDriveFindSyncFile: (options) =>
    ipcRenderer.invoke("huntian:google:drive:findSyncFile", options),
  googleDriveCreateSyncFile: (options) =>
    ipcRenderer.invoke("huntian:google:drive:createSyncFile", options),
  googleDriveUpdateSyncFile: (options) =>
    ipcRenderer.invoke("huntian:google:drive:updateSyncFile", options),
  googleDriveDownloadSyncFile: (options) =>
    ipcRenderer.invoke("huntian:google:drive:downloadSyncFile", options),
  googleDriveDeleteSyncFile: (options) =>
    ipcRenderer.invoke("huntian:google:drive:deleteSyncFile", options),

  // OneDrive OAuth + Graph (proxied via main process to avoid CORS)
  onedriveExchangeCodeForTokens: (options) =>
    ipcRenderer.invoke("huntian:onedrive:oauth:exchange", options),
  onedriveRefreshAccessToken: (options) =>
    ipcRenderer.invoke("huntian:onedrive:oauth:refresh", options),
  onedriveGetUserInfo: (options) =>
    ipcRenderer.invoke("huntian:onedrive:oauth:userinfo", options),
  onedriveFindSyncFile: (options) =>
    ipcRenderer.invoke("huntian:onedrive:drive:findSyncFile", options),
  onedriveUploadSyncFile: (options) =>
    ipcRenderer.invoke("huntian:onedrive:drive:uploadSyncFile", options),
  onedriveDownloadSyncFile: (options) =>
    ipcRenderer.invoke("huntian:onedrive:drive:downloadSyncFile", options),
  onedriveDeleteSyncFile: (options) =>
    ipcRenderer.invoke("huntian:onedrive:drive:deleteSyncFile", options),

  // File opener helpers (for "Open With" feature)
  selectApplication: () =>
    ipcRenderer.invoke("huntian:selectApplication"),
  openWithApplication: (filePath, appPath) =>
    ipcRenderer.invoke("huntian:openWithApplication", { filePath, appPath }),
  openWithSystemDefault: (filePath) =>
    ipcRenderer.invoke("huntian:openWithSystemDefault", { filePath }),
  downloadSftpToTempWithProgress: (sftpId, remotePath, fileName, encoding, transferId) =>
    ipcRenderer.invoke("huntian:sftp:downloadToTempWithProgress", {
      sftpId,
      remotePath,
      fileName,
      encoding,
      transferId,
    }),

  // Save dialog for file downloads
  showSaveDialog: (defaultPath, filters) =>
    ipcRenderer.invoke("huntian:showSaveDialog", { defaultPath, filters }),
  selectDirectory: (title, defaultPath) =>
    ipcRenderer.invoke("huntian:selectDirectory", { title, defaultPath }),
  selectFile: (title, defaultPath, filters) =>
    ipcRenderer.invoke("huntian:selectFile", { title, defaultPath, filters }),

  // File watcher for auto-sync feature
  startFileWatch: (localPath, remotePath, sftpId, encoding) =>
    ipcRenderer.invoke("huntian:filewatch:start", { localPath, remotePath, sftpId, encoding }),
  stopFileWatch: (watchId, cleanupTempFile = false) =>
    ipcRenderer.invoke("huntian:filewatch:stop", { watchId, cleanupTempFile }),
  listFileWatches: () =>
    ipcRenderer.invoke("huntian:filewatch:list"),
  registerTempFile: (sftpId, localPath) =>
    ipcRenderer.invoke("huntian:filewatch:registerTempFile", { sftpId, localPath }),
  unregisterTempFile: (sftpId, localPath) =>
    ipcRenderer.invoke("huntian:filewatch:unregisterTempFile", { sftpId, localPath }),
  onFileWatchSynced: (cb) => {
    fileWatchSyncedListeners.add(cb);
    return () => fileWatchSyncedListeners.delete(cb);
  },
  onFileWatchError: (cb) => {
    fileWatchErrorListeners.add(cb);
    return () => fileWatchErrorListeners.delete(cb);
  },
  onFileWatchStopped: (cb) => {
    fileWatchStoppedListeners.add(cb);
    return () => fileWatchStoppedListeners.delete(cb);
  },
  
  // Temp file cleanup
  deleteTempFile: (filePath) =>
    ipcRenderer.invoke("huntian:deleteTempFile", { filePath }),
  
  // Temp directory management
  getTempDirInfo: () =>
    ipcRenderer.invoke("huntian:tempdir:getInfo"),
  chooseTempDir: () => ipcRenderer.invoke("huntian:tempdir:choose"),
  setCustomTempDir: (dir) => ipcRenderer.invoke("huntian:tempdir:setCustom", dir),
  resetCustomTempDir: () => ipcRenderer.invoke("huntian:tempdir:resetCustom"),
  clearTempDir: () =>
    ipcRenderer.invoke("huntian:tempdir:clear"),
  getTempDirPath: () =>
    ipcRenderer.invoke("huntian:tempdir:getPath"),
  openTempDir: () =>
    ipcRenderer.invoke("huntian:tempdir:open"),
  getToolOutputPersistenceStatus: () =>
    ipcRenderer.invoke("huntian:tempdir:toolOutputPersistenceStatus"),
  writeToolOutputTemp: (record, content) =>
    ipcRenderer.invoke("huntian:tempdir:toolOutputWrite", { record, content }),
  restoreToolOutputTemp: (handleId, chatSessionId) =>
    ipcRenderer.invoke("huntian:tempdir:toolOutputRestore", { handleId, chatSessionId }),
  readToolOutputTemp: (filePath, request) =>
    ipcRenderer.invoke("huntian:tempdir:toolOutputRead", { path: filePath, request }),
  deleteToolOutputTemp: (filePath) =>
    ipcRenderer.invoke("huntian:tempdir:toolOutputDelete", { path: filePath }),
  deleteChatToolOutputsTemp: (chatSessionId) =>
    ipcRenderer.invoke("huntian:tempdir:toolOutputDeleteSession", { chatSessionId }),
  deleteTerminalToolOutputsTemp: (chatSessionId, terminalSessionId) =>
    ipcRenderer.invoke("huntian:tempdir:toolOutputDeleteTerminalSession", { chatSessionId, terminalSessionId }),
  deleteTerminalToolOutputsEverywhereTemp: (terminalSessionId) =>
    ipcRenderer.invoke("huntian:tempdir:toolOutputDeleteTerminal", { terminalSessionId }),

  // Session Logs
  exportSessionLog: (payload) =>
    ipcRenderer.invoke("huntian:sessionLogs:export", payload),
  selectSessionLogsDir: () =>
    ipcRenderer.invoke("huntian:sessionLogs:selectDir"),
  autoSaveSessionLog: (payload) =>
    ipcRenderer.invoke("huntian:sessionLogs:autoSave", payload),
  openSessionLogsDir: (directory) =>
    ipcRenderer.invoke("huntian:sessionLogs:openDir", { directory }),
  clearSessionLogsDir: (directory) =>
    ipcRenderer.invoke("huntian:sessionLogs:clear", { directory }),
  chooseManualSessionLogPath: (payload) =>
    ipcRenderer.invoke("huntian:sessionLog:manualChoosePath", payload),
  startManualSessionLog: (payload) =>
    ipcRenderer.invoke("huntian:sessionLog:manualStart", payload),
  stopManualSessionLog: (payload) =>
    ipcRenderer.invoke("huntian:sessionLog:manualStop", payload),
  prepareSessionLog: (payload) =>
    ipcRenderer.invoke("huntian:sessionLog:prepare", { sessionId: payload.sessionId }),
  revealSessionLog: (payload) =>
    ipcRenderer.invoke("huntian:sessionLog:reveal", { sessionId: payload.sessionId }),
  getManualSessionLogStatus: (payload) =>
    ipcRenderer.invoke("huntian:sessionLog:manualStatus", payload),

  // Crash Logs
  getCrashLogs: () =>
    ipcRenderer.invoke("huntian:crashLogs:list"),
  readCrashLog: (fileName) =>
    ipcRenderer.invoke("huntian:crashLogs:read", { fileName }),
  clearCrashLogs: () =>
    ipcRenderer.invoke("huntian:crashLogs:clear"),
  openCrashLogsDir: () =>
    ipcRenderer.invoke("huntian:crashLogs:openDir"),

  // AI Sessions Backup (disk mirror of the AI chat session store)
  aiSessionsBackupWrite: (payload) =>
    ipcRenderer.invoke("huntian:aiSessionsBackup:write", payload),
  aiSessionsBackupReadLatest: () =>
    ipcRenderer.invoke("huntian:aiSessionsBackup:readLatest"),
  aiSessionsBackupExport: (payload) =>
    ipcRenderer.invoke("huntian:aiSessionsBackup:export", payload),
  aiSessionsBackupImport: () =>
    ipcRenderer.invoke("huntian:aiSessionsBackup:import"),

  // Global Toggle Hotkey (Quake Mode)
  registerGlobalHotkey: (hotkey) =>
    ipcRenderer.invoke("huntian:globalHotkey:register", { hotkey }),
  unregisterGlobalHotkey: () =>
    ipcRenderer.invoke("huntian:globalHotkey:unregister"),
  getGlobalHotkeyStatus: () =>
    ipcRenderer.invoke("huntian:globalHotkey:status"),

  // System Tray / Close to Tray
  setCloseToTray: (enabled) =>
    ipcRenderer.invoke("huntian:tray:setCloseToTray", { enabled }),
  isCloseToTray: () =>
    ipcRenderer.invoke("huntian:tray:isCloseToTray"),
  setShowTrayIcon: (enabled) =>
    ipcRenderer.invoke("huntian:tray:setShowTrayIcon", { enabled }),
  isShowTrayIcon: () =>
    ipcRenderer.invoke("huntian:tray:isShowTrayIcon"),

  // Auto Launch at system login (hidden to tray)
  getAutoLaunch: () =>
    ipcRenderer.invoke("huntian:autoLaunch:get"),
  setAutoLaunch: (enabled) =>
    ipcRenderer.invoke("huntian:autoLaunch:set", { enabled }),

  // App-level HTTP(S) network proxy (cloud sync / AI providers)
  setHttpNetworkProxy: (settings) =>
    ipcRenderer.invoke("huntian:networkProxy:set", settings),
  getHttpNetworkProxy: () =>
    ipcRenderer.invoke("huntian:networkProxy:get"),
  updateTrayMenuData: (data) =>
    ipcRenderer.invoke("huntian:tray:updateMenuData", data),
  onAppLockReopen: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("huntian:app-lock:reopen", handler);
    return () => ipcRenderer.removeListener("huntian:app-lock:reopen", handler);
  },
  // Listen for tray menu actions
  onTrayFocusSession: (callback) => {
    const handler = (_event, sessionId) => callback(sessionId);
    ipcRenderer.on("huntian:tray:focusSession", handler);
    return () => ipcRenderer.removeListener("huntian:tray:focusSession", handler);
  },
  onTrayTogglePortForward: (callback) => {
    const handler = (_event, ruleId, start) => callback(ruleId, start);
    const startHandler = (_event, ruleId) => callback(ruleId, true);
    ipcRenderer.on("huntian:tray:togglePortForward", handler);
    ipcRenderer.on("huntian:trayPanel:startPortForward", startHandler);
    return () => {
      ipcRenderer.removeListener("huntian:tray:togglePortForward", handler);
      ipcRenderer.removeListener("huntian:trayPanel:startPortForward", startHandler);
    };
  },

  // Tray panel actions forwarded to main window
  onTrayPanelJumpToSession: (callback) => {
    const handler = (_event, sessionId) => callback(sessionId);
    ipcRenderer.on("huntian:trayPanel:jumpToSession", handler);
    return () => ipcRenderer.removeListener("huntian:trayPanel:jumpToSession", handler);
  },
  onTrayPanelConnectToHost: (callback) => {
    const handler = (_event, hostId) => callback(hostId);
    ipcRenderer.on("huntian:trayPanel:connectToHost", handler);
    return () => ipcRenderer.removeListener("huntian:trayPanel:connectToHost", handler);
  },
  onTrayPanelCloseSession: (callback) => {
    const handler = (_event, sessionId) => callback(sessionId);
    ipcRenderer.on("huntian:trayPanel:closeSession", handler);
    return () => ipcRenderer.removeListener("huntian:trayPanel:closeSession", handler);
  },

  // Tray panel window
  hideTrayPanel: () => ipcRenderer.invoke("huntian:trayPanel:hide"),
  openMainWindow: () => ipcRenderer.invoke("huntian:trayPanel:openMainWindow"),
  quitApp: () => ipcRenderer.invoke("huntian:trayPanel:quitApp"),
  jumpToSessionFromTrayPanel: (sessionId) =>
    ipcRenderer.invoke("huntian:trayPanel:jumpToSession", sessionId),
  connectToHostFromTrayPanel: (hostId) =>
    ipcRenderer.invoke("huntian:trayPanel:connectToHost", hostId),
  startPortForwardFromTrayPanel: (ruleId) =>
    ipcRenderer.invoke("huntian:trayPanel:startPortForward", ruleId),
  closeSessionFromTrayPanel: (sessionId) =>
    ipcRenderer.invoke("huntian:trayPanel:closeSession", sessionId),
  onTrayPanelCloseRequest: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("huntian:trayPanel:closeRequest", handler);
    return () => ipcRenderer.removeListener("huntian:trayPanel:closeRequest", handler);
  },

  onTrayPanelRefresh: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("huntian:trayPanel:refresh", handler);
    return () => ipcRenderer.removeListener("huntian:trayPanel:refresh", handler);
  },

  onTrayPanelMenuData: (callback) => {
    // Replay buffered data so late subscribers (e.g. after React lazy-mount) don't miss
    // the initial payload that was sent before the useEffect listener was registered.
    if (_lastTrayMenuData) {
      queueMicrotask(() => callback(_lastTrayMenuData));
    }
    const handler = (_event, data) => {
      _lastTrayMenuData = data;
      callback(data);
    };
    ipcRenderer.on("huntian:trayPanel:setMenuData", handler);
    return () => ipcRenderer.removeListener("huntian:trayPanel:setMenuData", handler);
  },

  // Get file path from File object (for drag-and-drop)
  startLocalFileDrag: (payload) => ipcRenderer.invoke("huntian:local:drag-start", payload),
  cancelLocalFileDrag: (requestId) => ipcRenderer.send("huntian:local:drag-cancel", { requestId }),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return undefined;
    }
  },
  stageUploadFile: async (file, transferId) => {
    uploadStageControllers.get(transferId)?.abort(new Error("Upload staging superseded"));
    const controller = new AbortController();
    uploadStageControllers.set(transferId, controller);
    let localPath = null;
    try {
      localPath = await ipcRenderer.invoke("huntian:tempdir:createUploadPath", {
        transferId: `${transferId}-${randomUUID()}`,
        fileName: file?.name || "upload.bin",
      });
      return await stageRendererFileToTemp(file, localPath, fs, controller.signal);
    } catch (error) {
      if (localPath) {
        await ipcRenderer.invoke("huntian:deleteTempFile", { filePath: localPath }).catch(() => {});
      }
      throw error;
    } finally {
      if (uploadStageControllers.get(transferId) === controller) {
        uploadStageControllers.delete(transferId);
      }
    }
  },
  cancelStagedUploadFile: async (transferId) => {
    const controller = uploadStageControllers.get(transferId);
    if (!controller) return { success: false };
    controller.abort(new Error("Upload staging cancelled"));
    return { success: true };
  },

  showSystemNotification: async (payload) => {
    return ipcRenderer.invoke("huntian:notification:show", payload ?? {});
  },
  setExternalMcpApprovalAlertMode: async (payload) => {
    return ipcRenderer.invoke("huntian:mcp:approval-alert-mode", payload ?? {});
  },

  // Clipboard fallback helpers
  readClipboardText: async () => {
    return ipcRenderer.invoke("huntian:clipboard:readText");
  },
  writeClipboardText: async (text) => {
    return ipcRenderer.invoke("huntian:clipboard:writeText", text);
  },
  readClipboardFiles: async () => {
    return ipcRenderer.invoke("huntian:clipboard:readFiles");
  },
  readClipboardImage: async () => {
    return ipcRenderer.invoke("huntian:clipboard:readImage");
  },
  hasClipboardImage: async () => {
    return ipcRenderer.invoke("huntian:clipboard:hasImage");
  },

  // Credential encryption (field-level safeStorage)
  credentialsAvailable: () => ipcRenderer.invoke("huntian:credentials:available"),
  credentialsEncrypt: (plaintext) => ipcRenderer.invoke("huntian:credentials:encrypt", plaintext),
  credentialsDecrypt: (value) => ipcRenderer.invoke("huntian:credentials:decrypt", value),
  previewTotp: (payload) => ipcRenderer.invoke("huntian:totp:preview", payload),
  scanTotpQrFromScreen: () => ipcRenderer.invoke("huntian:totp:scan-screen"),

  // Auto-update
  checkForUpdate: () => ipcRenderer.invoke("huntian:update:check"),
  downloadUpdate: () => ipcRenderer.invoke("huntian:update:download"),
  installUpdate: () => ipcRenderer.invoke("huntian:update:install"),
  getUpdateStatus: () => ipcRenderer.invoke("huntian:update:getStatus"),
  setAutoUpdate: (enabled) => ipcRenderer.invoke("huntian:update:setAutoUpdate", { enabled }),
  getAutoUpdate: () => ipcRenderer.invoke("huntian:update:getAutoUpdate"),
  onUpdateAvailable: (cb) => {
    updateAvailableListeners.add(cb);
    return () => updateAvailableListeners.delete(cb);
  },
  onUpdateNotAvailable: (cb) => {
    updateNotAvailableListeners.add(cb);
    return () => updateNotAvailableListeners.delete(cb);
  },
  onUpdateDownloadProgress: (cb) => {
    updateDownloadProgressListeners.add(cb);
    return () => updateDownloadProgressListeners.delete(cb);
  },
  onUpdateDownloaded: (cb) => {
    updateDownloadedListeners.add(cb);
    return () => updateDownloadedListeners.delete(cb);
  },
  onUpdateError: (cb) => {
    updateErrorListeners.add(cb);
    return () => updateErrorListeners.delete(cb);
  },
  onUpdateNeedsSave: (cb) => {
    updateNeedsSaveListeners.add(cb);
    return () => updateNeedsSaveListeners.delete(cb);
  },

  // ── AI Bridge ──
  aiSyncProviders: async (providers) => {
    return ipcRenderer.invoke("huntian:ai:sync-providers", { providers });
  },
  aiSyncWebSearch: async (apiHost, apiKey) => {
    return ipcRenderer.invoke("huntian:ai:sync-web-search", { apiHost, apiKey });
  },
  aiChatStream: async (requestId, url, headers, body, providerId, idleTimeoutMs) => {
    return ipcRenderer.invoke("huntian:ai:chat:stream", {
      requestId,
      url,
      headers,
      body,
      providerId,
      idleTimeoutMs,
    });
  },
  aiChatCancel: async (requestId) => {
    return ipcRenderer.invoke("huntian:ai:chat:cancel", { requestId });
  },
  aiFetch: async (url, method, headers, body, providerId, skipHostCheck, followRedirects, skipTLSVerify, requestId) => {
    return ipcRenderer.invoke("huntian:ai:fetch", { url, method, headers, body, providerId, skipHostCheck, followRedirects, skipTLSVerify, ...(requestId ? { requestId } : {}) });
  },
  aiAllowlistAddHost: async (baseURL) => {
    return ipcRenderer.invoke("huntian:ai:allowlist:add-host", { baseURL });
  },
  aiExec: async (sessionId, command, chatSessionId, delegationTag) => {
    return ipcRenderer.invoke("huntian:ai:exec", { sessionId, command, chatSessionId, ...(delegationTag ? { delegationTag } : {}) });
  },
  aiAgentCancelExec: async (chatSessionId, delegationTag) => {
    return ipcRenderer.invoke("huntian:ai:agent:cancel", { chatSessionId, ...(delegationTag ? { delegationTag } : {}) });
  },
  aiSetChatSessionCancelled: async (chatSessionId, cancelled = true, delegationTag) => {
    return ipcRenderer.invoke("huntian:ai:chat-session:set-cancelled", { chatSessionId, cancelled, ...(delegationTag ? { delegationTag } : {}) });
  },
  aiCapability: async (rpcMethod, params, chatSessionId, delegationTag) => {
    return ipcRenderer.invoke("huntian:ai:capability", { rpcMethod, params, chatSessionId, ...(delegationTag ? { delegationTag } : {}) });
  },
  aiDiscoverAgents: async (options) => {
    return ipcRenderer.invoke("huntian:ai:agents:discover", options);
  },
  aiPrewarmShellEnv: async () => {
    return ipcRenderer.invoke("huntian:ai:shell-env:prewarm");
  },
  aiResolveCli: async (params) => {
    return ipcRenderer.invoke("huntian:ai:resolve-cli", params);
  },
  aiCodexGetIntegration: async (options) => {
    return ipcRenderer.invoke("huntian:ai:codex:get-integration", options);
  },
  aiCodexStartLogin: async (options) => {
    return ipcRenderer.invoke("huntian:ai:codex:start-login", options);
  },
  aiCodexGetLoginSession: async (sessionId) => {
    return ipcRenderer.invoke("huntian:ai:codex:get-login-session", { sessionId });
  },
  aiCodexCancelLogin: async (sessionId) => {
    return ipcRenderer.invoke("huntian:ai:codex:cancel-login", { sessionId });
  },
  aiCodexLogout: async (options) => {
    return ipcRenderer.invoke("huntian:ai:codex:logout", options);
  },
  // External MCP (productized catalog MCP for Codex / Claude Code / Cursor / Grok)
  externalMcpGetStatus: async () => {
    return ipcRenderer.invoke("huntian:external-mcp:get-status");
  },
  externalMcpSetEnabled: async (enabled) => {
    return ipcRenderer.invoke("huntian:external-mcp:set-enabled", { enabled });
  },
  externalMcpSetConfig: async (config) => {
    return ipcRenderer.invoke("huntian:external-mcp:set-config", config || {});
  },
  externalMcpGetUniversalSetupPrompt: async () => {
    return ipcRenderer.invoke("huntian:external-mcp:get-universal-setup-prompt");
  },
  externalMcpCodexGetStatus: async () => {
    return ipcRenderer.invoke("huntian:external-mcp:codex:get-status");
  },
  externalMcpCodexAdd: async () => {
    return ipcRenderer.invoke("huntian:external-mcp:codex:add");
  },
  externalMcpClaudeGetStatus: async () => {
    return ipcRenderer.invoke("huntian:external-mcp:claude:get-status");
  },
  externalMcpClaudeAdd: async () => {
    return ipcRenderer.invoke("huntian:external-mcp:claude:add");
  },
  externalMcpGrokGetStatus: async () => {
    return ipcRenderer.invoke("huntian:external-mcp:grok:get-status");
  },
  externalMcpGrokAdd: async () => {
    return ipcRenderer.invoke("huntian:external-mcp:grok:add");
  },
  // MCP Server session metadata
  aiPrivacyStatus: async () => ipcRenderer.invoke("huntian:ai:privacy:status"),
  aiPrivacyTransform: async (request) => ipcRenderer.invoke("huntian:ai:privacy:transform", request),
  aiPrivacyClearSession: async (chatSessionId) => ipcRenderer.invoke("huntian:ai:privacy:clear", chatSessionId),
  // HuntianAgent session + audit stores (<userData>/HuntianAgent/)
  huntianSessionGetPlan: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:session:plan:get", { chatSessionId }),
  huntianSessionSetPlan: async (chatSessionId, record) => ipcRenderer.invoke("huntian:agent:session:plan:set", { chatSessionId, record }),
  huntianSessionClaimPlan: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:session:plan:claim", { chatSessionId }),
  huntianSessionPlanHeartbeat: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:session:plan:heartbeat", { chatSessionId }),
  huntianSessionReleasePlan: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:session:plan:release", { chatSessionId }),
  huntianSessionListPlans: async () => ipcRenderer.invoke("huntian:agent:session:plan:list"),
  huntianSessionGetDeferred: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:session:deferred:get", { chatSessionId }),
  huntianSessionSetDeferred: async (chatSessionId, questions) => ipcRenderer.invoke("huntian:agent:session:deferred:set", { chatSessionId, questions }),
  huntianSessionGetTodo: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:session:todo:get", { chatSessionId }),
  huntianSessionSetTodo: async (chatSessionId, todo) => ipcRenderer.invoke("huntian:agent:session:todo:set", { chatSessionId, todo }),
  huntianSessionDelete: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:session:delete", { chatSessionId }),
  huntianAuditAppend: async (chatSessionId, records) => ipcRenderer.invoke("huntian:agent:audit:append", { chatSessionId, records }),
  huntianAuditRead: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:audit:read", { chatSessionId }),
  huntianAuditExport: async (chatSessionId) => ipcRenderer.invoke("huntian:agent:audit:export", { chatSessionId }),
  huntianAuditPrune: async () => ipcRenderer.invoke("huntian:agent:audit:prune"),
  huntianAgentGetSettings: async () => ipcRenderer.invoke("huntian:agent:settings:get"),
  huntianAgentSetSettings: async (patch) => ipcRenderer.invoke("huntian:agent:settings:set", { patch }),
  huntianAgentListAgentDefs: async () => ipcRenderer.invoke("huntian:agent:agent-defs:list"),
  huntianAgentGetAgentDef: async (name) => ipcRenderer.invoke("huntian:agent:agent-defs:get", { name }),
  // Long-term memory (<userData>/HuntianAgent/memory/) — the renderer never
  // touches these files directly; every write goes through the main-process
  // redaction + dedup + budget gates.
  huntianMemoryPropose: async (input) => ipcRenderer.invoke("huntian:agent:memory:propose", { input }),
  huntianMemoryUpdate: async (input) => ipcRenderer.invoke("huntian:agent:memory:update", { input }),
  huntianMemoryRecall: async (query) => ipcRenderer.invoke("huntian:agent:memory:recall", { query }),
  huntianMemoryInjection: async (query) => ipcRenderer.invoke("huntian:agent:memory:injection", { query }),
  huntianMemoryList: async (target) => ipcRenderer.invoke("huntian:agent:memory:list", { target }),
  huntianMemoryRemove: async (id, target) => ipcRenderer.invoke("huntian:agent:memory:remove", { id, target }),
  huntianMemoryClear: async (target) => ipcRenderer.invoke("huntian:agent:memory:clear", { target }),
  huntianMemoryBindHost: async (binding) => ipcRenderer.invoke("huntian:agent:memory:bind-host", { binding }),
  huntianMemoryResolveScope: async (hint) => ipcRenderer.invoke("huntian:agent:memory:resolve-scope", hint ?? {}),
  huntianMemoryPrune: async () => ipcRenderer.invoke("huntian:agent:memory:prune"),
  // INSTRUCTIONS.md — human-owned; the agent never writes it.
  huntianInstructionsGet: async () => ipcRenderer.invoke("huntian:agent:instructions:get"),
  huntianInstructionsSet: async (text) => ipcRenderer.invoke("huntian:agent:instructions:set", { text }),
  huntianInstructionsInjection: async (budget) => ipcRenderer.invoke("huntian:agent:instructions:injection", { budget }),
  // skills/_proposed — agent proposes, human publishes.
  huntianSkillsListProposed: async () => ipcRenderer.invoke("huntian:agent:skills:proposed:list"),
  huntianSkillsPropose: async (proposal) => ipcRenderer.invoke("huntian:agent:skills:proposed:propose", proposal),
  huntianSkillsPublishProposed: async (slug) => ipcRenderer.invoke("huntian:agent:skills:proposed:publish", { slug }),
  huntianSkillsDismissProposed: async (slug) => ipcRenderer.invoke("huntian:agent:skills:proposed:dismiss", { slug }),
  huntianSkillsPruneProposed: async () => ipcRenderer.invoke("huntian:agent:skills:proposed:prune"),
  // policy/rules.json — operator-owned; the agent never writes it.
  huntianPolicyLoad: async () => ipcRenderer.invoke("huntian:agent:policy:load"),
  huntianPolicySave: async (rules, removedBuiltins) => ipcRenderer.invoke("huntian:agent:policy:save", { rules, removedBuiltins }),
  huntianPolicyDeleteBuiltin: async (ruleId, confirmed, reason) => ipcRenderer.invoke("huntian:agent:policy:delete-builtin", { ruleId, confirmed, reason }),
  huntianExportMemory: async (chatSessionId, target) => ipcRenderer.invoke("huntian:agent:export:memory", { chatSessionId, target }),
  // MCP servers (spec.md §8.1). The credential handles never carry plaintext:
  // the main process resolves them at spawn/request time.
  huntianMcpListServers: async () => ipcRenderer.invoke("huntian:agent:mcp:servers:list"),
  huntianMcpSetServers: async (servers) => ipcRenderer.invoke("huntian:agent:mcp:servers:set", { servers }),
  huntianMcpReadToolCache: async (serverName) => ipcRenderer.invoke("huntian:agent:mcp:cache:read", { serverName }),
  huntianMcpWriteToolCache: async (serverName, tools) => ipcRenderer.invoke("huntian:agent:mcp:cache:write", { serverName, tools }),
  huntianMcpOpenStdio: async (serverName) => {
    const opened = await ipcRenderer.invoke("huntian:agent:mcp:stdio:open", { serverName });
    if (!opened?.ok || !opened.handle) return opened;
    // The main process answers before it transfers the port, so wait for it.
    const ready = await (ctx.mcpStdioPorts?.waitFor?.(opened.handle, 10_000) ?? false);
    return ready ? opened : { ok: false, error: "The MCP stdio channel did not open." };
  },
  huntianMcpCloseStdio: async (handle) => ipcRenderer.invoke("huntian:agent:mcp:stdio:close", { handle }),
  huntianMcpHttpRequest: async (serverName, request) => ipcRenderer.invoke("huntian:agent:mcp:http:request", {
    serverName,
    url: request?.url,
    method: request?.method,
    headers: request?.headers,
    body: request?.body,
  }),
  huntianMcpPutSecret: async (value) => ipcRenderer.invoke("huntian:agent:mcp:secret:put", { value }),
  huntianMcpDeleteSecret: async (secretRef) => ipcRenderer.invoke("huntian:agent:mcp:secret:delete", { secretRef }),
  // The stdio port stays in the preload: the renderer only ever sees lines.
  huntianMcpStdioWrite: (handle, payload) => ctx.mcpStdioPorts?.write?.(handle, payload) ?? false,
  huntianMcpStdioSubscribe: (handle, listener) => ctx.mcpStdioPorts?.subscribe?.(handle, listener) ?? (() => {}),
  huntianMcpStdioOnExit: (handle, listener) => ctx.mcpStdioPorts?.onExit?.(handle, listener) ?? (() => {}),
  huntianMcpStdioClose: (handle) => ctx.mcpStdioPorts?.close?.(handle) ?? false,
  aiMcpUpdateSessions: async (sessions, chatSessionId, delegationTag) => {
    return ipcRenderer.invoke("huntian:ai:mcp:update-sessions", { sessions, chatSessionId, ...(delegationTag ? { delegationTag } : {}) });
  },
  aiMcpUpdateLiveSessions: async (sessions) => {
    return ipcRenderer.invoke("huntian:ai:mcp:update-live-sessions", { sessions });
  },
  aiMcpMergeSessions: async (sessions, chatSessionId) => {
    return ipcRenderer.invoke("huntian:ai:mcp:merge-sessions", { sessions, chatSessionId });
  },
  aiMcpUpdateAttachments: async (attachments, chatSessionId) => {
    return ipcRenderer.invoke("huntian:ai:mcp:update-attachments", { attachments, chatSessionId });
  },
  aiMcpSetCommandBlocklist: async (blocklist) => {
    return ipcRenderer.invoke("huntian:ai:mcp:set-command-blocklist", { blocklist });
  },
  aiMcpSetCommandTimeout: async (timeout) => {
    return ipcRenderer.invoke("huntian:ai:mcp:set-command-timeout", { timeout });
  },
  aiMcpSetMaxIterations: async (maxIterations) => {
    return ipcRenderer.invoke("huntian:ai:mcp:set-max-iterations", { maxIterations });
  },
  aiMcpSetPermissionMode: async (mode) => {
    return ipcRenderer.invoke("huntian:ai:mcp:set-permission-mode", { mode });
  },
  aiMcpSetToolIntegrationMode: async (mode) => {
    return ipcRenderer.invoke("huntian:ai:mcp:set-tool-integration-mode", { mode });
  },
  aiMcpSyncPermissionGrants: async (grants) => {
    return ipcRenderer.invoke("huntian:ai:mcp:sync-permission-grants", { grants });
  },
  aiUserSkillsGetStatus: async () => {
    return ipcRenderer.invoke("huntian:ai:user-skills:status");
  },
  aiUserSkillsOpenFolder: async () => {
    return ipcRenderer.invoke("huntian:ai:user-skills:open");
  },
  aiUserSkillsBuildContext: async (prompt, selectedSkillSlugs) => {
    return ipcRenderer.invoke("huntian:ai:user-skills:build-context", { prompt, selectedSkillSlugs });
  },
  aiSkillsCliGetInvocation: async () => {
    return ipcRenderer.invoke("huntian:ai:skills-cli:invocation");
  },
  // MCP approval gate: renderer receives approval requests from main process
  onMcpApprovalRequest: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:ai:mcp:approval-request", handler);
    return () => ipcRenderer.removeListener("huntian:ai:mcp:approval-request", handler);
  },
  respondMcpApproval: async (approvalId, approved, scope) => {
    return ipcRenderer.invoke("huntian:ai:mcp:approval-response", { approvalId, approved, scope });
  },
  cancelMcpApprovalTimeout: async (approvalId) => {
    return ipcRenderer.invoke("huntian:ai:mcp:approval-cancel-timeout", { approvalId });
  },
  // MCP approval cleared: main process timed out or cancelled an approval
  onMcpApprovalCleared: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:ai:mcp:approval-cleared", handler);
    return () => ipcRenderer.removeListener("huntian:ai:mcp:approval-cleared", handler);
  },
  onVaultAgentRequest: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:ai:vault-agent:request", handler);
    return () => ipcRenderer.removeListener("huntian:ai:vault-agent:request", handler);
  },
  respondVaultAgent: async (requestId, result) => {
    return ipcRenderer.invoke("huntian:ai:vault-agent:response", { requestId, result });
  },
  // SDK external agent streaming
  aiSdkAgentStream: async (requestId, chatSessionId, sdkBackend, prompt, cwd, providerId, model, existingSessionId, historyMessages, images, toolIntegrationMode, defaultTargetSession, userSkillsContext, agentEnv, agentCommand, codexRuntime, permissionMode, codebuddyOptions) => {
    const advanced = codebuddyOptions && typeof codebuddyOptions === "object"
      ? {
          effort: codebuddyOptions.effort,
          maxTurns: codebuddyOptions.maxTurns,
          maxBudgetUsd: codebuddyOptions.maxBudgetUsd,
          fallbackModel: codebuddyOptions.fallbackModel,
          sandbox: codebuddyOptions.sandbox,
          enableFileCheckpointing: codebuddyOptions.enableFileCheckpointing,
          persistSession: codebuddyOptions.persistSession,
        }
      : {};
    return ipcRenderer.invoke("huntian:ai:sdk-agent:stream", {
      requestId,
      chatSessionId,
      sdkBackend,
      prompt,
      cwd,
      providerId,
      model,
      existingSessionId,
      historyMessages,
      images,
      toolIntegrationMode,
      defaultTargetSession,
      userSkillsContext,
      agentEnv,
      agentCommand,
      codexRuntime,
      permissionMode,
      ...advanced,
    });
  },
  aiSdkAgentSteer: async (requestId, chatSessionId, prompt, images, clientUserMessageId) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:steer", {
      requestId,
      chatSessionId,
      prompt,
      images,
      clientUserMessageId,
    });
  },
  aiSdkAgentListModels: async (sdkBackend, cwd, providerId, chatSessionId, agentEnv, agentCommand, codexRuntime, force) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:list-models", { sdkBackend, cwd, providerId, chatSessionId, agentEnv, agentCommand, codexRuntime, force });
  },
  codexAppServerGetStatus: async (agentCommand, agentEnv) => {
    return ipcRenderer.invoke("huntian:ai:codex-app-server:status", { agentCommand, agentEnv });
  },
  onCodexAppServerInteractionRequest: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:ai:codex-app-server:interaction-request", handler);
    return () => ipcRenderer.removeListener("huntian:ai:codex-app-server:interaction-request", handler);
  },
  onCodexAppServerInteractionCleared: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:ai:codex-app-server:interaction-cleared", handler);
    return () => ipcRenderer.removeListener("huntian:ai:codex-app-server:interaction-cleared", handler);
  },
  respondCodexAppServerInteraction: async (payload) => {
    return ipcRenderer.invoke("huntian:ai:codex-app-server:interaction-response", payload);
  },
  cancelCodexAppServerInteractionTimeout: async (interactionId) => {
    return ipcRenderer.invoke("huntian:ai:codex-app-server:interaction-cancel-timeout", { interactionId });
  },
  aiSdkAgentCancel: async (requestId, chatSessionId) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:cancel", { requestId, chatSessionId });
  },
  aiSdkAgentCleanup: async (chatSessionId) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:cleanup", { chatSessionId });
  },
  aiSdkAgentElicitationResponse: async (elicitationId, action, content) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:elicitation-response", { elicitationId, action, content });
  },
  aiSdkAgentMcpStatus: async (agentEnv, agentCommand) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:mcp-status", { agentEnv, agentCommand });
  },
  aiSdkAgentAccountInfo: async (agentEnv, agentCommand) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:account-info", { agentEnv, agentCommand });
  },
  aiSdkAgentPluginInstall: async (options) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:plugin-install", { options });
  },
  aiSdkAgentPluginEnable: async (name, marketplace) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:plugin-enable", { name, marketplace });
  },
  aiSdkAgentPluginDisable: async (name, marketplace) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:plugin-disable", { name, marketplace });
  },
  aiSdkAgentMarketplaceInstall: async (options) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:marketplace-install", { options });
  },
  aiSdkAgentMarketplaceRemove: async (options) => {
    return ipcRenderer.invoke("huntian:ai:sdk-agent:marketplace-remove", { options });
  },
  onAiSdkAgentEvent: (requestId, cb) => {
    const handler = (_event, payload) => {
      if (payload.requestId === requestId) cb(payload.event);
    };
    ipcRenderer.on("huntian:ai:sdk-agent:event", handler);
    return () => ipcRenderer.removeListener("huntian:ai:sdk-agent:event", handler);
  },
  onAiSdkAgentDone: (requestId, cb) => {
    const handler = (_event, payload) => {
      if (payload.requestId === requestId) cb();
    };
    ipcRenderer.on("huntian:ai:sdk-agent:done", handler);
    return () => ipcRenderer.removeListener("huntian:ai:sdk-agent:done", handler);
  },
  onAiSdkAgentError: (requestId, cb) => {
    const handler = (_event, payload) => {
      if (payload.requestId === requestId) cb(payload.error);
    };
    ipcRenderer.on("huntian:ai:sdk-agent:error", handler);
    return () => ipcRenderer.removeListener("huntian:ai:sdk-agent:error", handler);
  },
  onAiStreamData: (requestId, cb) => {
    const handler = (_event, payload) => {
      if (payload.requestId === requestId) cb(payload.data);
    };
    ipcRenderer.on("huntian:ai:stream:data", handler);
    return () => ipcRenderer.removeListener("huntian:ai:stream:data", handler);
  },
  onAiStreamEnd: (requestId, cb) => {
    const handler = (_event, payload) => {
      if (payload.requestId === requestId) cb();
    };
    ipcRenderer.on("huntian:ai:stream:end", handler);
    return () => ipcRenderer.removeListener("huntian:ai:stream:end", handler);
  },
  onAiStreamError: (requestId, cb) => {
    const handler = (_event, payload) => {
      if (payload.requestId === requestId) cb(payload.error);
    };
    ipcRenderer.on("huntian:ai:stream:error", handler);
    return () => ipcRenderer.removeListener("huntian:ai:stream:error", handler);
  },
  onAiAgentStdout: (agentId, cb) => {
    const handler = (_event, payload) => {
      if (payload.agentId === agentId) cb(payload.data);
    };
    ipcRenderer.on("huntian:ai:agent:stdout", handler);
    return () => ipcRenderer.removeListener("huntian:ai:agent:stdout", handler);
  },
  onAiAgentStderr: (agentId, cb) => {
    const handler = (_event, payload) => {
      if (payload.agentId === agentId) cb(payload.data);
    };
    ipcRenderer.on("huntian:ai:agent:stderr", handler);
    return () => ipcRenderer.removeListener("huntian:ai:agent:stderr", handler);
  },
  onAiAgentExit: (agentId, cb) => {
    const handler = (_event, payload) => {
      if (payload.agentId === agentId) cb(payload.code);
    };
    ipcRenderer.on("huntian:ai:agent:exit", handler);
    return () => ipcRenderer.removeListener("huntian:ai:agent:exit", handler);
  },
  scriptRun: async (params) => ipcRenderer.invoke("huntian:script:run", params),
  scriptStop: async (runId) => ipcRenderer.invoke("huntian:script:stop", { runId }),
  scriptPause: async (runId) => ipcRenderer.invoke("huntian:script:pause", { runId }),
  scriptResume: async (runId) => ipcRenderer.invoke("huntian:script:resume", { runId }),
  scriptGetRuns: async (sessionId) => ipcRenderer.invoke("huntian:script:get-runs", sessionId ? { sessionId } : {}),
  scriptDialogResponse: async (requestId, value, cancelled) =>
    ipcRenderer.invoke("huntian:script:dialog-response", { requestId, value, cancelled }),
  scriptScreenSnapshotResponse: async (requestId, snapshot) =>
    ipcRenderer.invoke("huntian:script:screen-snapshot-response", { requestId, snapshot }),
  scriptRecordingStart: async (sessionId) => ipcRenderer.invoke("huntian:script:recording:start", { sessionId }),
  scriptRecordingStop: async (sessionId) => ipcRenderer.invoke("huntian:script:recording:stop", { sessionId }),
  scriptRecordingAppendStep: async (sessionId, step) =>
    ipcRenderer.invoke("huntian:script:recording:append-step", { sessionId, step }),
  onScriptRunsUpdated: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:script:runs-updated", handler);
    return () => ipcRenderer.removeListener("huntian:script:runs-updated", handler);
  },
  onScriptDialogRequest: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:script:dialog-request", handler);
    return () => ipcRenderer.removeListener("huntian:script:dialog-request", handler);
  },
  onScriptScreenSnapshotRequest: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:script:screen-snapshot-request", handler);
    return () => ipcRenderer.removeListener("huntian:script:screen-snapshot-request", handler);
  },
  onScriptSessionInput: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("huntian:script:session-input", handler);
    return () => ipcRenderer.removeListener("huntian:script:session-input", handler);
  },
    };
  }
}

module.exports = { createPreloadApi };
