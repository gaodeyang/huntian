/**
 * What an architecture run asks of the agent, and what it is allowed to do.
 *
 * A rollout replays a frozen command. An architecture run does something else:
 * the operator approved a *machine* and an *expectation*, and the work of
 * meeting that expectation is the agent's to work out. So the run is not a
 * frozen invocation — it is a turn, with a prompt that states the expectation
 * and a scope that says which machine the turn may touch.
 *
 * The scope is the whole safety story. The operator's card said "this machine,
 * these requirements", and the turn may therefore do anything at all *on that
 * machine* — install a package, write a file, restart a service — because the
 * alternative (freezing every command the agent might choose) is not something
 * a card can show. What the turn may not do is touch another machine, and the
 * scope is what says so.
 *
 * The capabilities listed here are the ones a machine can be configured with.
 * Reading and writing the machine's files, running commands on it, and asking
 * about the ports it listens on — and nothing that would reach past it.
 */

import {
  architectureRequirementSummaries,
  type ArchitectureRequirement,
} from './models/architecture';

/**
 * The capabilities an architecture turn may use.
 *
 * The list is deliberately short: everything a machine can be configured with,
 * and nothing that reaches another machine or the vault. Destructive file
 * operations (`sftp.delete`, `sftp.rename`, `sftp.chmod`) are absent on
 * purpose — satisfying an expectation never needs them, and their absence is
 * one less thing to reason about at the moment a turn is unsupervised.
 */
export const ARCHITECTURE_EXECUTION_CAPABILITIES: readonly string[] = Object.freeze([
  'terminal.execute',
  'terminal.start',
  'terminal.poll',
  'sftp.list',
  'sftp.read',
  'sftp.stat',
  'sftp.home',
  'sftp.write',
  'sftp.upload',
  'sftp.mkdir',
]);

/**
 * How many tool-use steps one machine's turn may take.
 *
 * The chat's limit is a runaway guard for a conversation, where twenty steps
 * is already a long answer. Configuring a machine is a longer job — a
 * download, a build, a start and a check — and a turn cut off in the middle
 * leaves the machine half-configured and the operator told nothing about it.
 *
 * So the fleet's budget is its own, and the operator's own limit still wins
 * when they have set one: an unattended turn with a shell is exactly the case
 * a deliberately low limit is meant to cover.
 */
export const ARCHITECTURE_MAX_STEPS = 60;

/**
 * The scope one machine's turn is confined to.
 *
 * The scope belongs to the turn, not to a store: it is created when the turn
 * starts and dies with it, so an approval can never leak into a later run.
 */
export interface ArchitectureExecutionScope {
  /** The plan the operator approved. */
  planId: string;
  /** The plan's step for this machine. */
  stepId: string;
  /** The machine the turn may touch. */
  hostId: string;
  /** The capabilities it may use on it. */
  capabilityIds: readonly string[];
}

/** The scope of one machine's turn. */
export function buildArchitectureExecutionScope(input: {
  planId: string;
  stepId: string;
  hostId: string;
  capabilityIds?: readonly string[];
}): ArchitectureExecutionScope {
  return {
    planId: input.planId,
    stepId: input.stepId,
    hostId: input.hostId,
    capabilityIds: input.capabilityIds ?? ARCHITECTURE_EXECUTION_CAPABILITIES,
  };
}

/** What the turn is told about the machine it works on. */
export interface ArchitectureExecutionPromptInput {
  /** The machine's name, the way the operator wrote it. */
  hostLabel: string;
  /** Where the machine is. */
  hostname: string;
  /** The business the machine serves. */
  unitName: string;
  /** What the machine does for that business. */
  role: string;
  /** What the machine is expected to have. */
  requirements: readonly ArchitectureRequirement[];
  /** The goal the operator gave the run, when they gave one. */
  goal?: string;
}

/**
 * The turn's report, without the reasoning that led to it.
 *
 * Some providers deliver their reasoning inline in the answer, wrapped in
 * `<think>` tags. That trace is the agent thinking out loud; the report is what
 * the agent claims it did, and the report is what the window's caption is for.
 *
 * An unterminated tag is treated as a trace that ran to the end of the
 * message — a stream that was cut off mid-thought has no report in it, and
 * half a thought is worse to show the operator than none.
 */
export function extractArchitectureReport(text: string): string {
  const trimmed = text.trim();
  const closed = trimmed.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const report = closed.replace(/<think>[\s\S]*$/i, '').trim();
  return report;
}

/**
 * The turn's own words.
 *
 * The prompt states the expectation and nothing else: what the machine should
 * have, and what the agent is to do about it. It does not tell the agent how —
 * the whole point of the declaration is that the operator wrote the *what* and
 * the agent works out the *how*.
 *
 * The last paragraph is the part that makes the result trustworthy: the agent
 * has to look before it changes and look again after, and it has to say plainly
 * which requirement it could not meet. A turn that reports a requirement as met
 * without having seen it met is worse than a turn that fails.
 */
export function buildArchitectureExecutionPrompt(input: ArchitectureExecutionPromptInput): string {
  const requirements = architectureRequirementSummaries(input.requirements);
  const lines: string[] = [];
  lines.push('Configure this machine so that it meets the expectation below.');
  lines.push('');
  lines.push(`Machine: ${input.hostLabel} (${input.hostname})`);
  lines.push(`Business: ${input.unitName}`);
  lines.push(`Role: ${input.role}`);
  if (input.goal) {
    lines.push(`Goal: ${input.goal}`);
  }
  lines.push('');
  lines.push('The machine is expected to have:');
  for (const requirement of requirements) {
    lines.push(`- ${requirement}`);
  }
  lines.push('');
  lines.push(
    'You are working on this machine and no other: every command you run runs in this '
    + "machine's terminal, and nothing outside it is reachable. Look at what the machine "
    + 'actually has before you change anything, make the change, and then check that the '
    + 'result is true — a requirement is met only once you have seen it met.',
  );
  lines.push('');
  lines.push(
    'Finish with one short paragraph: what you changed, what you verified, and anything you '
    + 'could not do and why. If a requirement cannot be met, say so plainly. Never report a '
    + 'requirement as met that you did not see met.',
  );
  return lines.join('\n');
}
