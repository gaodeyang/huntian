import type { FleetTarget } from './types';

/**
 * The connection facts the fleet needs about one machine.
 *
 * Credentials are materialized here by the app (the harness never reaches
 * into the vault), and they stay inside `sessionOptions` — nothing in the
 * fleet pipeline logs or persists them.
 */
export interface FleetHostInfo {
  hostId: string;
  hostname: string;
  label: string;
  groupPath?: string;
  /** SSH options for a headless session. */
  sessionOptions: HuntianSSHOptions;
  /**
   * The host needs a renderer-side prompt (MFA / keyboard-interactive).
   * A headless fleet session has nobody to answer it, so the host is refused
   * up front instead of hanging the batch.
   */
  requiresInteraction: boolean;
}

/** An already-open session the fleet may reuse instead of dialing a second one. */
export interface FleetOpenSession {
  sessionId: string;
  hostId: string;
  hostname: string;
  label: string;
}

/**
 * The app owns the vault, so it injects the fleet's view of a machine here
 * instead of the harness reaching into application state.
 */
export interface FleetHostSource {
  /** The machine behind a fleet target. */
  resolveHost(target: FleetTarget): FleetHostResolution;
  /** An open session for this host, reused instead of dialing a second one. */
  findOpenSession?(hostId: string): FleetOpenSession | undefined;
}

/** Why a machine could not be prepared for a rollout. */
export type FleetHostResolution =
  | { ok: true; host: FleetHostInfo }
  | { ok: false; reason: 'unknown-host' | 'credentials'; message: string };

let hostSource: FleetHostSource | undefined;

export function setFleetHostSource(next: FleetHostSource | undefined): void {
  hostSource = next;
}

export function getFleetHostSource(): FleetHostSource | undefined {
  return hostSource;
}

export function _resetFleetHostSourceForTests(): void {
  hostSource = undefined;
}
