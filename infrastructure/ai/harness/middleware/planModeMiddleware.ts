/**
 * Plan-mode gate (docs/huntian/spec.md §3, interactions.md §5.3): while a
 * plan is live, the model may read and plan but never write directly —
 * writes execute only as approved plan steps replayed by the wave scheduler.
 *
 * This is AgentScope's DENIED pattern: the middleware short-circuits the
 * call with a synthetic execution-denied result, and the LOOP writes it back
 * as an ordinary tool-result, keeping tool_use/tool_result pairing intact.
 */

import {
  globalOpsPlanStore,
  type OpsPlanStore,
  type PlanStatus,
} from '../policy/planStore';
import type { ActingContext, ActingOutcome, MiddlewareBase } from './types';

/**
 * Harness-local meta tools that must keep working while a plan is live.
 *
 * The fleet controls are here because a live rollout IS a live plan: pausing,
 * resuming, aborting and halting it are the model's only handle on the run, so
 * gating them would strand the user mid-rollout. They write to the rollout
 * registry, never to a machine — the machines only change through the
 * scheduler replaying approved plan steps.
 *
 * The architecture document is here for the same reason: it is the document the
 * plan is built from, so a plan that is live must not stop the model from
 * saying what the architecture is. It changes no machine either — the operator
 * still approves the plan it becomes.
 *
 * The rollout draft is here for the same reason again: the draft is the release
 * being composed, and a plan that is live must not stop the model from writing
 * down the release it is proposing. It changes no machine either, and the
 * operator still submits and approves the draft in the fleet panel.
 */
export const PLAN_MODE_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'ask_user',
  'plan_propose',
  'todo_write',
  'todo_read',
  'fleet_rollout_pause',
  'fleet_rollout_resume',
  'fleet_rollout_abort',
  'fleet_rollout_rollback',
  'fleet_architecture_set',
  'fleet_draft_set',
]);

/** Plan statuses during which direct writes are blocked. */
const GATED_STATUSES: ReadonlySet<PlanStatus> = new Set([
  'draft',
  'awaiting_approval',
  'approved',
  'executing',
  // A halted rollback is undone by a NEW approved plan, never by a direct write.
  'rolling_back',
]);

function denial(reason: string): ActingOutcome {
  return {
    output: { type: 'execution-denied', reason },
    isError: true,
    preview: reason,
  };
}

export interface PlanModeMiddlewareOptions {
  planStore?: OpsPlanStore;
  /** Audit hook: fires whenever a direct write is gated by a live plan. */
  onDenial?: (ctx: ActingContext, reason: string) => void;
}

export function createPlanModeMiddleware(options: PlanModeMiddlewareOptions = {}): MiddlewareBase {
  const store = options.planStore ?? globalOpsPlanStore;
  return {
    name: 'plan-mode',
    async onActing(ctx, next) {
      // Scheduler-driven replays carry the plan grant key — they ARE the
      // approved plan steps and must not be gated a second time.
      if (ctx.call.plan) return next();
      // Reads always pass: the model needs them to build and repair plans.
      if (!ctx.call.policy?.write) return next();
      if (PLAN_MODE_EXEMPT_TOOLS.has(ctx.call.toolName)) return next();
      const plan = store.get(ctx.chatSessionId);
      if (!plan || !GATED_STATUSES.has(plan.status)) return next();
      const reason = `Plan mode: plan ${plan.id} is ${plan.status}. Write operations execute only as`
        + ' approved plan steps through the plan scheduler — do not call write tools directly'
        + ' while a plan is active.';
      options.onDenial?.(ctx, reason);
      return denial(reason);
    },
  };
}
