/**
 * The architecture declaration, turned into a plan.
 *
 * A rollout plan is a pipeline of commands: every step freezes one command
 * and the scheduler replays it on every machine of the step. An architecture
 * plan is a different animal — each machine needs something else, and what it
 * needs is not a command but an expectation. So each machine gets its own
 * step, and the step freezes the expectation rather than a command.
 *
 * One step per machine is what makes the approval honest. The card shows
 * every machine, every requirement and every business the machine serves, so
 * what the operator approves is exactly the set of machines that will be
 * configured. A single step naming every machine could not say that: the
 * requirements differ per machine, and the operator would be approving a
 * shape rather than a list.
 *
 * The plan is a normal plan. It lives in the plan store, it is approved on the
 * same card, and the approval freezes the same way — editing a requirement
 * sends that machine back for approval.
 */

import { generateId } from '../../infrastructure/ai/aiChatStreamingSupport';
import { architectureRequirementSummaries } from '../../domain/models/architecture';
import type { ArchitectureResolution, ArchitectureWorkItem } from '../../domain/architecturePlan';
import type { ArchitectureDeclaration } from '../../domain/models/architecture';
import type { OpsPlan, PlanStep } from '../../infrastructure/ai/harness/policy/planStore';
import type { Host } from '../../types';

/**
 * The marker of a step the agent does.
 *
 * It is not a capability in the catalog, because no tool implements it: the
 * step is not a call the scheduler replays, it is a machine with an
 * expectation. The name says what the step is, and the frozen arguments say
 * what the machine is expected to have.
 */
export const ARCHITECTURE_STEP_CAPABILITY = 'agent.architecture.configure';

/** What the panel hands over to be turned into a plan. */
export interface ArchitecturePlanDraft {
  declaration: ArchitectureDeclaration;
  /** The work the declaration resolved to, against the vault. */
  resolution: ArchitectureResolution;
  /** The goal the approval card shows. */
  goal: string;
  /**
   * The vault's machines.
   *
   * The plan names the machines by id, but the executor needs the machine
   * itself — a window can only be opened for a host the vault knows — so the
   * machines travel with the draft.
   */
  hosts: readonly Host[];
}

/** Why a draft could not become a plan. */
export type ArchitecturePlanDraftError =
  /** The declaration resolved to no machine at all. */
  | { code: 'no-work' };

export interface ArchitecturePlanContext {
  chatSessionId: string;
  planId?: string;
  now?: () => number;
}

export type ArchitecturePlanResult =
  | { ok: true; plan: OpsPlan }
  | { ok: false; errors: ArchitecturePlanDraftError[] };

/**
 * The step one machine gets.
 *
 * The title is the machine's name, because the card is read machine by
 * machine. The business and the role live in the agent block, and the
 * requirements are frozen twice: as the machine-readable payload the agent
 * will work from, and as the lines the operator reads.
 */
function architectureStep(item: ArchitectureWorkItem): PlanStep {
  return {
    id: `arch-${item.hostId}`,
    title: item.hostLabel,
    hosts: [item.hostId],
    hostLabels: { [item.hostId]: item.hostLabel },
    status: 'pending',
    dependsOn: [],
    invocation: {
      capabilityId: ARCHITECTURE_STEP_CAPABILITY,
      args: {
        unitId: item.unitId,
        unitName: item.unitName,
        role: item.role,
        requirements: item.requirements,
      },
    },
    rollout: { strategy: 'all', onFailure: 'pause' },
    agent: {
      kind: 'architecture',
      unitId: item.unitId,
      unitName: item.unitName,
      role: item.role,
      requirements: architectureRequirementSummaries(item.requirements),
    },
  };
}

/**
 * Builds the plan a declaration asks for.
 *
 * A declaration that resolved to no machine has no plan: there is nothing to
 * approve. The issues the resolution reported are not an obstacle — they say
 * that some machines could not be found, and the plan names every machine that
 * could, which the card shows.
 */
export function buildArchitecturePlan(
  draft: ArchitecturePlanDraft,
  context: ArchitecturePlanContext,
): ArchitecturePlanResult {
  const workItems = draft.resolution.workItems;
  if (workItems.length === 0) {
    return { ok: false, errors: [{ code: 'no-work' }] };
  }

  const now = (context.now ?? Date.now)();
  return {
    ok: true,
    plan: {
      id: context.planId ?? `plan_${generateId()}`,
      chatSessionId: context.chatSessionId,
      goal: draft.goal.trim() || draft.declaration.name,
      steps: workItems.map(architectureStep),
      status: 'awaiting_approval',
      createdAt: now,
      updatedAt: now,
    },
  };
}
