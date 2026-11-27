import type { TerminalContextReader } from '../../domain/terminalContextRead';

/**
 * Bridge interface for the Huntian agent to interact with the Electron main
 * process. This mirrors the AI-related subset of window.huntian from
 * electron/preload.cjs.
 */
export interface HuntianBridge {
  aiExec(
    sessionId: string,
    command: string,
    chatSessionId?: string,
    delegationTag?: string,
  ): Promise<{
    ok: boolean;
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    error?: string;
  }>;
  /**
   * Cancel any in-flight agent command execution scoped to the given chat
   * session. Idempotent — safe to call when nothing is running. Used by tools
   * to re-issue cancel during the IPC transit window if the user clicks Stop
   * after we've already dispatched `aiExec` but before the main process has
   * registered it.
   */
  aiAgentCancelExec?(chatSessionId: string, delegationTag?: string): Promise<unknown>;
  aiSetChatSessionCancelled?(chatSessionId: string, cancelled?: boolean, delegationTag?: string): Promise<{ ok: boolean; error?: string }>;
  aiCapability?(
    rpcMethod: string,
    params: Record<string, unknown>,
    chatSessionId?: string,
    delegationTag?: string,
  ): Promise<unknown>;
}

/** Workspace context provided to tool executors. */
export interface ExecutorContext {
  // Available sessions in scope
  sessions: Array<{
    sessionId: string;
    hostId: string;
    hostname: string;
    label: string;
    os?: string;
    username?: string;
    protocol?: string;
    shellType?: string;
    deviceType?: string;
    connected: boolean;
  }>;
  // Workspace info
  workspaceId?: string;
  workspaceName?: string;
  readTerminalContext?: TerminalContextReader;
}
