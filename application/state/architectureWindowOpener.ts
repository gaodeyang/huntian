/**
 * The window a machine's work happens in.
 *
 * A batch rollout runs headless: the fleet dials a machine, runs a command and
 * closes the connection, and the operator never sees a terminal. An
 * architecture run is the opposite — the point is to watch 浑天 configure the
 * machine, so each machine gets a real window and a real turn inside it.
 *
 * Opening that window is the app's business, not the executor's: the app owns
 * the tabs, the session state and the connection. So the app registers an
 * opener here and the executor asks for one, the same way the fleet's target
 * resolver is registered for the harness.
 */

import type { Host } from '../../types';

/**
 * How long a window may take to connect.
 *
 * A machine that needs an MFA prompt never connects on its own, so the wait
 * has an end: a run that opened twenty windows and waited on twenty prompts
 * would hang forever, and the operator would see nothing.
 */
export const ARCHITECTURE_WINDOW_CONNECT_TIMEOUT_MS = 45_000;

/** How often the opener checks whether the session is connected. */
export const ARCHITECTURE_WINDOW_POLL_MS = 250;

/** A window that is open and connected. */
export interface ArchitectureOpenedWindow {
  sessionId: string;
}

/** Why a window could not be opened. */
export interface ArchitectureWindowFailure {
  error: string;
}

export type ArchitectureWindowResult = ArchitectureOpenedWindow | ArchitectureWindowFailure;

/** How the app opens a machine's window. */
export interface ArchitectureWindowOpener {
  /**
   * Opens a visible window for a machine.
   *
   * The result is a failure rather than a throw: a machine that will not
   * connect is one machine's problem, and the rest of the run continues.
   */
  open(host: Host, options?: { timeoutMs?: number }): Promise<ArchitectureWindowResult>;
}

let opener: ArchitectureWindowOpener | undefined;

/** Registers the app's opener; `undefined` removes it. */
export function setArchitectureWindowOpener(next: ArchitectureWindowOpener | undefined): void {
  opener = next;
}

/** The app's opener, when one is registered. */
export function getArchitectureWindowOpener(): ArchitectureWindowOpener | undefined {
  return opener;
}

/** Test helper: drops the registered opener. */
export function _resetArchitectureWindowOpenerForTests(): void {
  opener = undefined;
}
