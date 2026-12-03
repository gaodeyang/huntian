/**
 * Fleet types shared by the rollout pipeline (SSH host fleets).
 *
 * A target is metadata only: the credentials are resolved at execution time
 * from the vault, and they never travel through the plan, the audit trail or
 * the model context.
 */

/** One machine in the fleet. */
export interface FleetTarget {
  hostId: string;
  hostname: string;
  /** Vault group path of the host, when it has one (e.g. 'prod/web'). */
  groupPath?: string;
  /** Human label shown in the rollout card. */
  label: string;
}

/**
 * Resolves a group path into its fleet members. The group covers the group
 * itself and every group nested below it.
 */
export type FleetTargetResolver = (group: string) => FleetTarget[];

/** Where one machine stands in a rollout. */
export type FleetHostStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'skipped'
  | 'unreachable'
  | 'auth-required'
  | 'error'
  /** The change failed on this machine and the restore command put it back. */
  | 'restored'
  /** The change failed and the restore command failed too: a human is needed. */
  | 'restore-failed';
