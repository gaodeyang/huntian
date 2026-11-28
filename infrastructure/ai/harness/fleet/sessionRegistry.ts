/**
 * The app-registered fleet session factory.
 *
 * The pool needs the bridge and the vault, both of which only the app owns, so
 * AppSideEffects registers a factory here. The plan driver calls it once per
 * execution and reads the result as the fallback behind `resolveSession`: an
 * already-open user session is reused, and anything else is dialed headless —
 * no tab, closed again when the rollout ends.
 *
 * One scope per execution rather than one shared pool: a rollout that halts in
 * one chat must close exactly the connections it dialed, and never another
 * chat's.
 */

import type { FleetSessionProvider } from './sessionPool';

/** Returns undefined when the app cannot provide one (no bridge yet). */
export type FleetSessionFactory = () => FleetSessionProvider | undefined;

let factory: FleetSessionFactory | undefined;

export function setFleetSessionFactory(next: FleetSessionFactory | undefined): void {
  factory = next;
}

/**
 * A fresh session scope, or undefined when no factory is registered (a harness
 * running outside the app) — the caller then falls back to open sessions only.
 */
export function createFleetSessions(): FleetSessionProvider | undefined {
  return factory?.();
}

export function _resetFleetSessionFactoryForTests(): void {
  factory = undefined;
}
