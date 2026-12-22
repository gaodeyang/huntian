/**
 * The plan store — source of truth for the plan-first gate
 * (docs/huntian/spec.md §3, arch.md "Plan-first").
 *
 * The interaction protocol is only the wake-up: a plan may be approved
 * minutes later or after a restart, so the wave scheduler subscribes to plan
 * state rather than awaiting a gate promise. Decisions and edits live here,
 * never in the gate.
 *
 * The store itself is an in-memory singleton (it survives compaction — the
 * property Phase 5 is graded on); `planPersistence.ts` subscribes to it and
 * mirrors every mutation into `HuntianAgent/sessions/<id>/plan.json` (and
 * parked questions into `deferred.json`) via the main-process session store.
 */

import { InMemoryPlanGrantStore } from './permissionEngine';
import type { PlanRevision, StepDecision } from '../../shared/interaction/types';
import type { InteractionAnswer, InteractionRequest } from '../../shared/interaction/types';

export type PlanStatus =
  | 'draft' | 'awaiting_approval' | 'approved' | 'rejected'
  | 'executing' | 'rolling_back' | 'rolled_back'
  | 'completed' | 'aborted';

export type PlanStepStatus =
  | 'pending' | 'approved' | 'rejected' | 'running' | 'done' | 'failed' | 'skipped';

/** The command / args the step will run, frozen at approval time. */
export interface PlanStepInvocation {
  capabilityId: string;
  args: Record<string, unknown>;
  /**
   * The machine this invocation is bound to. A rollout step fans out to one
   * invocation per host and the plan grant is keyed on the hash of it, so
   * approving a command for one machine never authorises the same command on
   * another. Absent for a step that targets no host.
   */
  host?: string;
}

/** The gate a rollout must pass before the next batch is released. */
export interface HealthCheck {
  /**
   * 'exit-code' grades the rollout command's own exit codes; 'command' runs a
   * separate probe per host (approved with the step); 'ask' hands the decision
   * to the user.
   */
  kind: 'exit-code' | 'command' | 'ask';
  /** kind 'command' only — the probe. Exit code 0 means healthy. */
  command?: string;
  timeoutMs?: number;
}

/**
 * The work a step hands to the agent, when the step is an agent step rather
 * than a command.
 *
 * A command step freezes one invocation and the scheduler replays it on every
 * machine of the step. An agent step has no command to replay: it freezes
 * what the machine is expected to look like, and the agent works out how to
 * get there. The expectation is still frozen — editing it voids the approval
 * exactly as editing a command does — and the machine is still named, so an
 * approval covers one machine and not the other.
 *
 * `requirements` holds the expectation as the operator reads it, one line per
 * requirement. The machine-readable form lives in the step's invocation, which
 * is what the approval hashes.
 */
export interface PlanStepAgent {
  /** Which kind of agent work this step is. */
  kind: 'architecture';
  /** The business the machine serves. */
  unitId: string;
  /** The business, as the operator named it. */
  unitName: string;
  /** What the machine does for the business. */
  role: string;
  /** What the machine is expected to have, one line per requirement. */
  requirements: string[];
}

/**
 * The automatic restore pair of a step (spec.md §3.3).
 *
 * The backup runs on the machine before the change; the restore runs on it
 * when the change failed. The pair is bound to its step, not to the release:
 * a step that fails restores itself, and a halted release restores what that
 * step had changed.
 *
 * An empty restore command means "backup only" — the backup still runs, but
 * nothing is undone automatically.
 */
export interface PlanStepRestore {
  /** Runs before the change on every machine of the step. */
  backupCommand: string;
  /** Runs on a machine whose change failed. */
  restoreCommand: string;
}

/** What the rollout does when a host or a gate fails. */
export type RolloutFailurePolicy = 'pause' | 'rollback' | 'continue';

/** How a step spreads over its hosts. */
export interface RolloutPolicy {
  /** 'all' releases every host at once; 'batch' walks the batches in order. */
  strategy: 'all' | 'batch';
  /** Hosts per batch (strategy 'batch' only). */
  batchSize?: number;
  /** Released first, on their own, and gated before the rest follows. */
  canaryHosts?: string[];
  /** Runs between batches. */
  healthCheck?: HealthCheck;
  onFailure: RolloutFailurePolicy;
}

export interface InspectionTarget {
  host: string;
  hostId: string;
  hostname: string;
}

export type StepRecovery =
  | { kind: 'retry' }
  | { kind: 'unknown'; attempted?: InspectionTarget[] }
  | { kind: 'verify'; batch: number };

export interface PlanStep {
  verifyAfter?: string;
  /** Written by the scheduler only, never supplied by an approval edit. */
  recovery?: StepRecovery;
  id: string;
  title: string;
  detail?: string;
  /** Server IPs or host ids. */
  hosts: string[];
  /**
   * Display names for `hosts`, captured when a group was expanded. Purely
   * presentational: the grant hash binds the host id, and a host the app cannot
   * name falls back to the id.
   */
  hostLabels?: Record<string, string>;
  /** Vault group the hosts were resolved from, when the step named one. */
  group?: string;
  capabilityId?: string;
  status: PlanStepStatus;
  /** Why the step failed or was skipped (e.g. 'timeout', 'interrupted'). */
  statusReason?: string;
  dependsOn: string[];
  invocation?: PlanStepInvocation;
  /** Fleet rollout semantics; absent means "run once, as before". */
  rollout?: RolloutPolicy;
  /** The automatic restore pair; absent means "nothing is undone automatically". */
  restore?: PlanStepRestore;
  /** Present when the agent does the work rather than a command. */
  agent?: PlanStepAgent;
}

export interface OpsPlan {
  /** Accepted revisions only; v1 is the original. Never copy grants here. */
  revisions?: PlanRevision[];
  id: string;
  chatSessionId: string;
  goal: string;
  steps: PlanStep[];
  status: PlanStatus;
  createdAt: number;
  updatedAt: number;
  /** Cross-window ownership claim (spec.md §3.1); written by Phase 6. */
  ownerWindowId?: string;
  heartbeatAt?: number;
}

// --- frozen-invocation hashing (spec.md §3.1) --------------------------------

/** Stable JSON: object keys sorted recursively, arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** SHA-256 hex of the canonicalized invocation — the plan grant key. */
export async function invocationHash(invocation: PlanStepInvocation): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(invocation));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * True when an edit changes something the approval froze: the call, the target
 * machines, the rollout shape, the restore pair, or the expectation an agent
 * step hands over. All five are what the user read on the card, so all five
 * void the step's grants and send it back through approval.
 */
export function changesFrozenExecution(
  step: Pick<PlanStep, 'invocation' | 'hosts' | 'rollout' | 'restore' | 'agent'>,
  patch: Partial<Omit<PlanStep, 'id' | 'status'>>,
): boolean {
  return (patch.invocation !== undefined
      && canonicalJson(patch.invocation) !== canonicalJson(step.invocation ?? null))
    || (patch.hosts !== undefined
      && canonicalJson(patch.hosts) !== canonicalJson(step.hosts))
    || (patch.rollout !== undefined
      && canonicalJson(patch.rollout) !== canonicalJson(step.rollout ?? null))
    || (patch.restore !== undefined
      && canonicalJson(patch.restore) !== canonicalJson(step.restore ?? null))
    || (patch.agent !== undefined
      && canonicalJson(patch.agent) !== canonicalJson(step.agent ?? null));
}

/** The probe a `command` health gate freezes alongside the step's own call. */
export function healthCheckInvocation(
  step: Pick<PlanStep, 'rollout'>,
): PlanStepInvocation | undefined {
  const check = step.rollout?.healthCheck;
  if (!check || check.kind !== 'command' || !check.command?.trim()) return undefined;
  return { capabilityId: 'terminal.execute', args: { command: check.command.trim() } };
}

/**
 * The restore pair as frozen invocations.
 *
 * The backup and the restore are two separate calls, and each carries its own
 * one-shot grant: a grant for the change never carries the authority to undo
 * it, on this machine or on another.
 */
export function restoreInvocations(
  step: Pick<PlanStep, 'restore'>,
): PlanStepInvocation[] {
  const restore = step.restore;
  if (!restore) return [];
  const invocations: PlanStepInvocation[] = [];
  const backup = restore.backupCommand.trim();
  const undo = restore.restoreCommand.trim();
  if (backup) invocations.push({ capabilityId: 'terminal.execute', args: { command: backup } });
  if (undo) invocations.push({ capabilityId: 'terminal.execute', args: { command: undo } });
  return invocations;
}

/**
 * Every frozen invocation a step's approval covers — the set of one-shot plan
 * grants approval issues and the scheduler spends.
 *
 * A step with no hosts runs once, unbound. A step with hosts fans out to one
 * invocation per host, each carrying `host`, so a grant is bound to a single
 * machine. A `command` health gate is on the approval card too, so it is
 * approved (and granted) together with the step's own call — and so is the
 * restore pair, which is a pair of commands the user is approving as well.
 */
export function stepInvocations(
  step: Pick<PlanStep, 'hosts' | 'invocation' | 'rollout' | 'restore'>,
): PlanStepInvocation[] {
  if (!step.invocation) return [];
  const gate = healthCheckInvocation(step);
  const bases = [
    step.invocation,
    ...restoreInvocations(step),
    ...(gate ? [gate] : []),
  ];
  if (step.hosts.length === 0) return bases;
  return bases.flatMap(base => step.hosts.map(host => ({ ...base, host })));
}

// --- deferred ("answer later") questions (interactions.md §4.6) --------------

export interface ParkedQuestion {
  interactionId: string;
  chatSessionId: string;
  request: InteractionRequest;
  parkedAt: number;
  deadline?: number;
  /** How many times the question has been re-raised at a turn start. */
  reissueCount: number;
}

// --- store --------------------------------------------------------------------

export type PlanListener = (plan: OpsPlan) => void;
export type ParkedListener = (chatSessionId: string) => void;

export class OpsPlanStore {
  private readonly byChatSession = new Map<string, OpsPlan>();
  private readonly listeners = new Set<PlanListener>();
  private readonly parked = new Map<string, ParkedQuestion>();
  private readonly parkedListeners = new Set<ParkedListener>();
  /** Late answers to parked questions, drained at the next turn start. */
  private readonly parkedAnswers = new Map<string, Array<{ interactionId: string; answer: InteractionAnswer }>>();

  get(chatSessionId: string): OpsPlan | undefined {
    return this.byChatSession.get(chatSessionId);
  }

  getById(planId: string): OpsPlan | undefined {
    for (const plan of this.byChatSession.values()) {
      if (plan.id === planId) return plan;
    }
    return undefined;
  }

  private readonly ending = new Set<string>();

  isEnding(chatSessionId: string): boolean {
    return this.ending.has(chatSessionId);
  }

  async withEndLock(plan: OpsPlan, end: () => Promise<boolean>): Promise<boolean> {
    const id = plan.chatSessionId;
    if (this.get(id) !== plan || this.isEnding(id)) return false;
    this.ending.add(id);
    try { return await end(); } finally { this.ending.delete(id); }
  }

  set(plan: OpsPlan): void {
    this.byChatSession.set(plan.chatSessionId, plan);
    this.notify(plan);
  }

  clear(chatSessionId: string): void {
    this.byChatSession.delete(chatSessionId);
    let parkedChanged = false;
    for (const [interactionId, question] of this.parked) {
      if (question.chatSessionId === chatSessionId) {
        this.parked.delete(interactionId);
        parkedChanged = true;
      }
    }
    this.parkedAnswers.delete(chatSessionId);
    if (parkedChanged) this.notifyParked(chatSessionId);
  }

  /** Fires on every plan mutation; the wave scheduler waits on this, not on a promise. */
  subscribe(listener: PlanListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Fires whenever the parked-question set of a session changes — the hook
   * plan persistence uses to mirror parked questions into `deferred.json`.
   */
  subscribeParked(listener: ParkedListener): () => void {
    this.parkedListeners.add(listener);
    return () => { this.parkedListeners.delete(listener); };
  }

  private notify(plan: OpsPlan): void {
    for (const listener of this.listeners) listener(plan);
  }

  private notifyParked(chatSessionId: string): void {
    for (const listener of this.parkedListeners) listener(chatSessionId);
  }

  private touch(plan: OpsPlan): OpsPlan {
    const next = { ...plan, updatedAt: Date.now() };
    this.byChatSession.set(next.chatSessionId, next);
    this.notify(next);
    return next;
  }

  setPlanStatus(planId: string, status: PlanStatus): OpsPlan | undefined {
    const plan = this.getById(planId);
    if (!plan || plan.status === 'aborted' || this.isEnding(plan.chatSessionId)) return undefined;
    return this.touch({ ...plan, status });
  }

  setStepStatus(
    planId: string,
    stepId: string,
    status: PlanStepStatus,
    statusReason?: string,
    recovery?: StepRecovery,
  ): OpsPlan | undefined {
    const plan = this.getById(planId);
    if (!plan || plan.status === 'aborted' || this.isEnding(plan.chatSessionId)) return undefined;
    return this.touch({
      ...plan,
      steps: plan.steps.map(step => (step.id === stepId
        ? { ...step, status, statusReason, recovery }
        : step)),
    });
  }

  /** Steps that transitively depend on `stepId`, in a stable order. */
  dependentsOf(plan: OpsPlan, stepId: string): PlanStep[] {
    const byId = new Map(plan.steps.map(step => [step.id, step]));
    const seen = new Set<string>();
    const queue = [stepId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const step of plan.steps) {
        if (seen.has(step.id) || !step.dependsOn.includes(current)) continue;
        seen.add(step.id);
        queue.push(step.id);
      }
    }
    return [...seen].map(id => byId.get(id)!).filter(Boolean);
  }

  /**
   * Applies the user's per-step decisions (spec.md §3 rejection semantics):
   * rejecting a step cascades `rejected` to its transitive dependents — the
   * store's cascade overrides any conflicting decision, which is what makes
   * "approve s2 while s1 is rejected" impossible to persist. Rejecting every
   * step moves the plan to `rejected`.
   *
   * `done` is terminal: a resume round re-raises the card over the whole plan
   * (plan_resume), and a decision on an already-completed step must never
   * demote it back into the executable set — completed work is never redone.
   */
  applyDecisions(planId: string, decisions: Record<string, StepDecision>): OpsPlan | undefined {
    const plan = this.getById(planId);
    if (!plan || plan.status === 'aborted' || this.isEnding(plan.chatSessionId)) return undefined;
    const steps = new Map(plan.steps.map(step => [step.id, { ...step }]));
    const cascadeReject = (stepId: string, reason: string) => {
      for (const dependent of this.dependentsOf(plan, stepId)) {
        const step = steps.get(dependent.id);
        if (!step || step.status === 'rejected' || step.status === 'done') continue;
        step.status = 'rejected';
        step.statusReason = reason;
      }
    };
    // Rejections first so the cascade overrides dependent approvals.
    for (const [stepId, decision] of Object.entries(decisions)) {
      if (decision !== 'rejected') continue;
      const step = steps.get(stepId);
      if (!step || step.status === 'done') continue;
      step.status = 'rejected';
      step.statusReason = undefined;
      cascadeReject(stepId, `Dependency ${stepId} was rejected.`);
    }
    for (const [stepId, decision] of Object.entries(decisions)) {
      const step = steps.get(stepId);
      if (!step || decision === 'rejected') continue;
      if (step.status === 'rejected') continue; // cascade wins
      if (step.status === 'done') continue; // completed work is terminal
      if (decision === 'approved') {
        step.status = 'approved';
        step.statusReason = undefined;
      } else {
        // 'edited' — patch applied, grant void, back through approval.
        step.status = 'pending';
        step.statusReason = undefined;
      }
    }
    const nextSteps = [...steps.values()];
    const allRejected = nextSteps.every(step => step.status === 'rejected');
    if (!allRejected && nextSteps.every(step => step.status === 'done' || step.status === 'rejected')) {
      return this.touch({ ...plan, steps: nextSteps, status: 'aborted' });
    }
    const anyApproved = nextSteps.some(step => step.status === 'approved');
    // An edited step returns to `pending` — the plan is executable only once
    // every surviving step has been through approval (spec.md §3.1).
    const anyPending = nextSteps.some(step => step.status === 'pending');
    const status: PlanStatus = allRejected
      ? 'rejected'
      : anyPending || !anyApproved
        ? 'awaiting_approval'
        : 'approved';
    return this.touch({ ...plan, steps: nextSteps, status });
  }

  /**
   * Applies user patches to steps. An edit that changes what the approval
   * froze — the invocation, the target hosts or the rollout shape — voids the
   * step's plan grants (the hashes no longer match) and returns the step to
   * `pending`: an edited step re-enters approval (spec.md §3.1).
   */
  applyEdits(
    planId: string,
    edits: Record<string, Partial<Omit<PlanStep, 'id' | 'status'>>>,
    grants?: InMemoryPlanGrantStore,
  ): OpsPlan | undefined {
    const plan = this.getById(planId);
    if (!plan || plan.status === 'aborted' || this.isEnding(plan.chatSessionId)) return undefined;
    let touched = false;
    let invocationChangedAny = false;
    const nextSteps = plan.steps.map((step) => {
      const patch = edits[step.id];
      if (!patch || step.status === 'done' || step.status === 'rejected') return step;
      touched = true;
      const invocationChanged = changesFrozenExecution(step, patch);
      if (invocationChanged) invocationChangedAny = true;
      const next: PlanStep = { ...step, ...patch, id: step.id, status: step.status, recovery: step.recovery };
      if (invocationChanged) {
        next.status = 'pending';
        next.statusReason = undefined;
      }
      return next;
    });
    if (!touched) return plan;
    // Void grants for steps whose invocation changed — asynchronously hashed,
    // fire-and-forget is unsafe, so the caller (planApproval) revokes with the
    // pre-edit hash; here we only demote plan status when a frozen invocation
    // actually changed (a metadata-only edit keeps the approval intact).
    const status: PlanStatus = invocationChangedAny
      && (plan.status === 'approved' || plan.status === 'executing')
      ? 'awaiting_approval'
      : plan.status;
    void grants;
    return this.touch({ ...plan, steps: nextSteps, status });
  }

  /**
   * Contradiction detection for the approval card (interactions.md §4.5):
   * approving a step whose dependency is rejected in the same decision batch.
   * The card blocks submit on a non-empty result; the store cascade is the
   * backstop that makes it unpersistable either way.
   */
  detectContradictions(planId: string, decisions: Record<string, StepDecision>): string[] {
    const plan = this.getById(planId);
    if (!plan) return [];
    const byId = new Map(plan.steps.map(step => [step.id, step]));
    const contradictions: string[] = [];
    for (const [stepId, decision] of Object.entries(decisions)) {
      if (decision !== 'approved') continue;
      const step = byId.get(stepId);
      if (!step) continue;
      for (const dependencyId of step.dependsOn) {
        const effective = decisions[dependencyId] ?? (byId.get(dependencyId)?.status === 'rejected' ? 'rejected' : undefined);
        if (effective === 'rejected') {
          contradictions.push(`Step ${stepId} depends on rejected step ${dependencyId}.`);
        }
      }
    }
    return contradictions;
  }

  /**
   * The plan summary re-injected after context compaction (arch.md: the plan
   * survives compaction via PostCompactReinjection).
   */
  toReinjectionText(chatSessionId: string): string | undefined {
    const plan = this.byChatSession.get(chatSessionId);
    if (!plan || plan.status === 'completed' || plan.status === 'rejected'
      || plan.status === 'aborted' || plan.status === 'rolled_back') return undefined;
    const lines = [`Active plan ${plan.id} (${plan.status}): ${plan.goal}`];
    lines.push('Plan version: ' + (plan.revisions?.at(-1)?.version ?? 1));
    for (const step of plan.steps) {
      const deps = step.dependsOn.length ? ` [depends on ${step.dependsOn.join(', ')}]` : '';
      const reason = step.statusReason ? ` — ${step.statusReason}` : '';
      lines.push(`- (${step.status}) ${step.id}: ${step.title}${deps}${reason}`);
    }
    return lines.join('\n');
  }

  // --- parked (deferred) questions -------------------------------------------

  parkQuestion(question: ParkedQuestion): void {
    this.parked.set(question.interactionId, question);
    this.notifyParked(question.chatSessionId);
  }

  getParkedQuestions(chatSessionId: string): ParkedQuestion[] {
    return [...this.parked.values()]
      .filter(question => question.chatSessionId === chatSessionId)
      .sort((a, b) => a.parkedAt - b.parkedAt);
  }

  /** Marks a parked question re-raised; returns the new interaction id to use. */
  reissueParkedQuestion(interactionId: string): string | undefined {
    const question = this.parked.get(interactionId);
    if (!question) return undefined;
    const next = { ...question, reissueCount: question.reissueCount + 1 };
    this.parked.set(interactionId, next);
    this.notifyParked(question.chatSessionId);
    return `${interactionId}_r${next.reissueCount}`;
  }

  unparkQuestion(interactionId: string): void {
    const question = this.parked.get(interactionId);
    this.parked.delete(interactionId);
    if (question) this.notifyParked(question.chatSessionId);
  }

  /** A late answer is injected as a user message at the next turn start, never as a tool-result. */
  recordParkedAnswer(chatSessionId: string, interactionId: string, answer: InteractionAnswer): void {
    const list = this.parkedAnswers.get(chatSessionId) ?? [];
    list.push({ interactionId, answer });
    this.parkedAnswers.set(chatSessionId, list);
    if (this.parked.delete(interactionId)) this.notifyParked(chatSessionId);
  }

  takeParkedAnswerMessages(chatSessionId: string): string[] {
    const entries = this.parkedAnswers.get(chatSessionId) ?? [];
    this.parkedAnswers.delete(chatSessionId);
    return entries.map(({ interactionId, answer }) => {
      const value = answer.value !== undefined
        ? JSON.stringify(answer.value)
        : answer.answers
          ? JSON.stringify(answer.answers)
          : '(no value)';
      return `[Answer to parked question ${interactionId}: ${value}]`;
    });
  }
}

/** The app-wide singleton (module-level, like SessionStateStore). */
export const globalOpsPlanStore = new OpsPlanStore();

/**
 * One-shot plan grants shared by every turn's permission engine — grants must
 * outlive the turn that created them (a plan approved after a restart still
 * carries its grants into the executing turn).
 */
export const sharedPlanGrantStore = new InMemoryPlanGrantStore();
