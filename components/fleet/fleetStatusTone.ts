/**
 * How a per-machine rollout status reads, shared by the fleet panel's member
 * list and history and by the topology canvas's host nodes. Both follow the
 * same run store, so a machine that turns red in one has to turn red in the
 * other in the same colour and with the same wording.
 */

import type { FleetRunsSnapshot } from '../../application/state/fleetRunsStore';
import type { FleetHostStatus } from '../../infrastructure/ai/harness/fleet/types';

export const STATUS_TONE: Record<FleetHostStatus, string> = {
  pending: 'text-muted-foreground',
  running: 'text-blue-500',
  succeeded: 'text-green-600',
  failed: 'text-red-600',
  denied: 'text-amber-600',
  skipped: 'text-muted-foreground',
  unreachable: 'text-amber-600',
  'auth-required': 'text-amber-600',
  error: 'text-red-600',
  // The change failed but the restore command put the machine back: the
  // machine is whole again, so it reads green — the badge says "restored" so
  // the failure is still visible.
  restored: 'text-green-600',
  // The change failed and the restore failed too: the machine may be half
  // changed and a human has to look at it.
  'restore-failed': 'text-red-600',
};

/**
 * The same statuses as a dot, for the places that show a state without room for
 * the word. Kept beside STATUS_TONE so the two cannot drift apart.
 */
export const STATUS_DOT: Record<FleetHostStatus, string> = {
  pending: 'bg-muted-foreground/40',
  running: 'animate-pulse bg-blue-500',
  succeeded: 'bg-green-600',
  failed: 'bg-red-600',
  denied: 'bg-amber-600',
  skipped: 'bg-muted-foreground/40',
  unreachable: 'bg-amber-600',
  'auth-required': 'bg-amber-600',
  error: 'bg-red-600',
  restored: 'bg-green-600',
  'restore-failed': 'bg-red-600',
};

/** The newest outcome the history holds for one machine, if it has one. */
export function lastOutcomeFor(
  runs: FleetRunsSnapshot['runs'],
  hostId: string,
): FleetHostStatus | undefined {
  for (const run of runs) {
    const host = run.hosts.find(candidate => candidate.hostId === hostId);
    if (host && host.status !== 'pending') return host.status;
  }
  return undefined;
}
