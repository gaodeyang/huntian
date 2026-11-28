/**
 * Hands a panel-composed rollout to the Huntian agent.
 *
 * The fleet panel sits in the vault; the agent chat owns the session, the
 * provider and the send path. The panel does not reach into either — it calls
 * this, and the chat registers the handoff while it is mounted. Same shape as
 * `quickConnectBridge`: one owner, one registry, callers that do not know where
 * the owner lives.
 *
 * What crosses the boundary is the draft, not a finished plan: writing the plan
 * needs the active chat session id, and only the chat knows it.
 */

import type { FleetRolloutDraft, FleetRolloutDraftError } from './state/fleetRolloutDraft';

/**
 * Why a handoff did not reach the agent. Codes, not sentences — the panel
 * renders them through i18n.
 *
 * - `unavailable` — no Huntian chat is mounted to receive the draft.
 * - `not-huntian` — the chat's active agent is not the Huntian policy-ops one,
 *   which is the only agent that has the plan tools.
 * - `busy` — a turn is streaming; the plan would be overwritten before the
 *   model ever saw it.
 * - `plan-in-flight` — the session already has an unfinished plan. The store
 *   holds one plan per session, so the draft would have replaced it.
 * - `invalid` — the draft did not build; `errors` says why.
 * - `send-failed` — the plan was written but the model could not be asked.
 */
export type FleetRolloutHandoffFailure =
  | 'unavailable'
  | 'not-huntian'
  | 'busy'
  | 'plan-in-flight'
  | 'invalid'
  | 'send-failed';

export type FleetRolloutHandoffResult =
  | { ok: true; chatSessionId: string; planId: string }
  | { ok: false; reason: FleetRolloutHandoffFailure; errors?: FleetRolloutDraftError[] };

export type FleetRolloutHandoff = (
  draft: FleetRolloutDraft,
) => FleetRolloutHandoffResult | Promise<FleetRolloutHandoffResult>;

let handoff: FleetRolloutHandoff | null = null;

/** The Huntian chat owns plan approval; the fleet panel asks it to raise one. */
export function registerFleetRolloutHandoff(next: FleetRolloutHandoff): () => void {
  handoff = next;
  return () => {
    if (handoff === next) handoff = null;
  };
}

export async function submitFleetRolloutDraft(
  draft: FleetRolloutDraft,
): Promise<FleetRolloutHandoffResult> {
  if (!handoff) return { ok: false, reason: 'unavailable' };
  return handoff(draft);
}

export function isFleetRolloutHandoffAvailable(): boolean {
  return handoff !== null;
}
