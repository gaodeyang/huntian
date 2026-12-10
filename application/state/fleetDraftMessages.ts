/**
 * The words a fleet draft is read in.
 *
 * The panel's preview, the chat's card and the agent's answer all show the same
 * draft, so they have to say the same things about it. One set of sentences
 * lives here, so the two surfaces cannot drift into telling the operator two
 * different stories about the release they are composing.
 *
 * The sentences are the operator's, not the harness's: a release is composed in
 * their language, and the shape of a step reads as "3 host(s), 2 batches of
 * <=2" rather than as a rollout policy.
 */

import type { FleetPipelineError, FleetStepDraft } from '../../domain/fleetPipeline';
import type { FleetRolloutDraftError, FleetStepShape } from './fleetRolloutDraft';

/** The translator the app hands out; the same shape as the provider's. */
export type FleetTranslate = (
  key: string,
  values?: Record<string, string | number | boolean | null | undefined>,
) => string;

/**
 * What one step of the release looks like.
 *
 * The batches are the harness's own — the planner that will walk them counts
 * them here — so the number the reader sees before the release is the number
 * the scheduler walks.
 */
export function fleetStepShapeLine(shape: FleetStepShape, t: FleetTranslate): string {
  const parts = [
    t('vault.fleet.preview.hosts', { count: String(shape.hostCount) }),
    ...(shape.canaryLabels.length
      ? [t('vault.fleet.preview.canary', { labels: shape.canaryLabels.join(', ') })]
      : []),
    shape.strategy === 'batch'
      ? t('vault.fleet.preview.batches', {
        count: String(shape.batchCount),
        size: String(shape.batchSize),
      })
      : t('vault.fleet.preview.all'),
  ];
  if (shape.gateKind !== 'none') {
    const gate = shape.gateKind === 'command'
      ? t('vault.fleet.preview.gate.command', { command: shape.gateCommand })
      : t(`vault.fleet.gate.${shape.gateKind}`);
    parts.push(t('vault.fleet.preview.gate', { gate }));
  }
  parts.push(t('vault.fleet.preview.onFailure', {
    policy: t(`vault.fleet.onFailure.${shape.onFailure}`),
  }));
  if (shape.backupCommand) {
    parts.push(t('vault.fleet.preview.backup', { command: shape.backupCommand }));
  }
  if (shape.restoreCommand) {
    parts.push(t('vault.fleet.preview.restore', { command: shape.restoreCommand }));
  }
  return parts.join(' · ');
}

/**
 * What one broken step says.
 *
 * The pipeline's errors name a step by its id, which is a handle for the
 * machine and not for the reader, so the id is turned into the position the
 * operator sees.
 */
export function fleetPipelineErrorLine(
  error: FleetPipelineError,
  steps: readonly FleetStepDraft[],
  t: FleetTranslate,
): string {
  if (error.code === 'no-steps') return t('vault.fleet.error.no-steps');
  if (error.code === 'dependency-cycle') {
    const numbers = error.stepIds
      .map(stepId => steps.findIndex(step => step.id === stepId) + 1)
      .filter(number => number > 0);
    const message = t('vault.fleet.error.dependency-cycle');
    return numbers.length
      ? `${message} (${numbers.map(number => t('vault.fleet.error.step', { n: String(number) })).join(', ')})`
      : message;
  }
  const number = steps.findIndex(step => step.id === error.stepId) + 1;
  const message = t(`vault.fleet.error.${error.code}`);
  return number > 0
    ? `${t('vault.fleet.error.step', { n: String(number) })}: ${message}`
    : message;
}

/**
 * What is missing from the draft, in the words of whoever reads it.
 *
 * The same list the panel's preview shows, so an operator who reads the card
 * in the conversation knows exactly what the drawer is refusing and why.
 */
export function fleetDraftErrorLines(
  error: FleetRolloutDraftError,
  steps: readonly FleetStepDraft[],
  t: FleetTranslate,
): string[] {
  if (error.code === 'pipeline-invalid') {
    return error.errors.map(pipelineError => fleetPipelineErrorLine(pipelineError, steps, t));
  }
  if (error.code === 'rollout-invalid') {
    return [`${t('vault.fleet.error.rollout-invalid')} — ${error.detail}`];
  }
  return [t(`vault.fleet.error.${error.code}`)];
}
