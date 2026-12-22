/**
 * PlanApprovalCard — per-step approval for a frozen plan (spec.md §3,
 * docs/huntian/interactions.md §5.3).
 *
 * The card renders exactly what will run: every step shows its frozen
 * invocation (capabilityId + args) so the user approves the real call, not a
 * paraphrase. Decisions are submitted in one batch as
 * `{ decisions, edits?, note? }`; the gate answer feeds `applyPlanAnswer`,
 * which owns cascades and grants. This card mirrors two store invariants
 * client-side so bad submissions never reach the wire:
 *  - rejecting a step auto-rejects its transitive dependents (cascade wins),
 *  - a step without a frozen invocation cannot be approved.
 * Undecided steps stay pending and re-enter approval in a later round.
 */

import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, ListChecks } from 'lucide-react';
import { useI18n } from '../../application/i18n/I18nProvider';
import type {
  InteractionRequest,
  PlanStepView,
  StepDecision,
} from '../../infrastructure/ai/shared/interaction/types';
import { Button } from '../ui/button';

export interface PlanApprovalSubmitPayload {
  decisions: Record<string, StepDecision>;
  edits?: Record<string, Partial<PlanStepView>>;
  note?: string;
}

export interface PlanApprovalCardProps {
  request: InteractionRequest;
  /** May be async; a rejection renders inline and keeps the card alive. */
  onSubmit?: (payload: PlanApprovalSubmitPayload) => void | Promise<void>;
  onSkip?: () => void | Promise<void>;
  onDefer?: () => void | Promise<void>;
}

/**
 * Transitive dependents of explicitly rejected steps, mapped to the rejected
 * dependency that caused the cascade. Mirrors OpsPlanStore.dependentsOf +
 * applyDecisions cascade semantics.
 */
export function collectAutoRejected(
  steps: PlanStepView[],
  decisions: Record<string, StepDecision>,
): Map<string, string> {
  const rejected = new Set(
    Object.entries(decisions)
      .filter(([, decision]) => decision === 'rejected')
      .map(([stepId]) => stepId),
  );
  const auto = new Map<string, string>();
  const queue = [...rejected];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const step of steps) {
      if (rejected.has(step.id) || auto.has(step.id)) continue;
      if (!step.dependsOn?.includes(current)) continue;
      auto.set(step.id, current);
      queue.push(step.id);
    }
  }
  return auto;
}

/**
 * Mirrors OpsPlanStore.detectContradictions over the effective decisions
 * (cascade applied). Empty by construction when the cascade is respected —
 * kept as the pre-submit backstop the spec asks for.
 */
export function findDecisionContradictions(
  steps: PlanStepView[],
  effective: Record<string, StepDecision>,
): Array<{ stepId: string; dependencyId: string }> {
  const contradictions: Array<{ stepId: string; dependencyId: string }> = [];
  for (const step of steps) {
    if (effective[step.id] !== 'approved') continue;
    for (const dependencyId of step.dependsOn ?? []) {
      if (effective[dependencyId] === 'rejected') {
        contradictions.push({ stepId: step.id, dependencyId });
      }
    }
  }
  return contradictions;
}

interface EditDraft {
  title: string;
  detail: string;
  argsText: string;
  /** i18n key of the parse problem; '' when the draft is valid. */
  errorKey: string;
}

const inputClass = 'h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring';

const decisionClass = (tone: 'approve' | 'reject' | 'edit', active: boolean): string => {
  if (!active) return '';
  if (tone === 'approve') return 'border-green-600/50 bg-green-600/10 text-green-600 hover:bg-green-600/15 hover:text-green-600';
  if (tone === 'reject') return 'border-red-600/50 bg-red-600/10 text-red-600 hover:bg-red-600/15 hover:text-red-600';
  return 'border-blue-600/50 bg-blue-600/10 text-blue-600 hover:bg-blue-600/15 hover:text-blue-600';
};

export const PlanApprovalCard: React.FC<PlanApprovalCardProps> = ({
  request,
  onSubmit,
  onSkip,
  onDefer,
}) => {
  const { t } = useI18n();
  const steps = useMemo(() => request.steps ?? [], [request.steps]);
  const [decisions, setDecisions] = useState<Record<string, StepDecision>>({});
  const [edits, setEdits] = useState<Record<string, Partial<PlanStepView>>>({});
  const [editingStepId, setEditingStepId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditDraft | null>(null);
  const [expandedSteps, setExpandedSteps] = useState<Set<string>>(() =>
    new Set(request.metadata?.probeOnly === true || request.revision ? steps.map(step => step.id) : []));
  const [noteText, setNoteText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const autoRejected = useMemo(
    () => collectAutoRejected(steps, decisions),
    [steps, decisions],
  );
  // Cascade wins over any conflicting local decision (store invariant).
  const effective = useMemo(() => {
    const result: Record<string, StepDecision> = {};
    for (const step of steps) {
      if (autoRejected.has(step.id)) {
        result[step.id] = 'rejected';
        continue;
      }
      const decision = decisions[step.id];
      if (decision) result[step.id] = decision;
    }
    for (const check of steps) {
      if (check.verifyAfter && result[check.id] === 'rejected' && steps.some(step => step.id === check.verifyAfter)) {
        result[check.verifyAfter] = 'rejected';
      }
    }
    return result;
  }, [steps, autoRejected, decisions]);
  const contradictions = useMemo(
    () => findDecisionContradictions(steps, effective),
    [steps, effective],
  );

  const counts = useMemo(() => {
    let approved = 0;
    let rejected = 0;
    let edited = 0;
    for (const step of steps) {
      const decision = effective[step.id];
      if (decision === 'approved') approved += 1;
      else if (decision === 'rejected') rejected += 1;
      else if (decision === 'edited') edited += 1;
    }
    return { approved, rejected, edited, pending: steps.length - approved - rejected - edited };
  }, [steps, effective]);

  const hasDecisions = Object.keys(effective).length > 0;
  const canSubmit = hasDecisions && contradictions.length === 0
    && (!request.revision || counts.approved === steps.length || counts.rejected > 0);

  const setDecision = (stepId: string, decision: StepDecision) => {
    setDecisions((current) => {
      const next = { ...current };
      // Clicking the active decision again clears it (back to undecided).
      if (next[stepId] === decision) delete next[stepId];
      else next[stepId] = decision;
      return next;
    });
  };

  const decideAll = (decision: StepDecision) => {
    setDecisions(() => {
      const next: Record<string, StepDecision> = {};
      for (const step of steps) {
        // A step without a frozen invocation can never be approved.
        if (decision === 'approved' && !step.invocation) continue;
        next[step.id] = decision;
      }
      return next;
    });
  };

  const beginEdit = (step: PlanStepView) => {
    const saved = edits[step.id];
    setEditingStepId(step.id);
    setDraft({
      title: saved?.title ?? step.title,
      detail: saved?.detail ?? step.detail ?? '',
      argsText: JSON.stringify(
        saved?.invocation?.args ?? step.invocation?.args ?? {},
        null,
        2,
      ),
      errorKey: '',
    });
  };

  const setDraftError = (errorKey: string) => {
    setDraft((current) => (current ? { ...current, errorKey } : current));
  };

  const saveEdit = (step: PlanStepView) => {
    if (!draft) return;
    let parsedArgs: Record<string, unknown> | undefined;
    if (step.invocation) {
      try {
        const parsed: unknown = JSON.parse(draft.argsText);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setDraftError('ai.plan.argsNotObject');
          return;
        }
        parsedArgs = parsed as Record<string, unknown>;
      } catch {
        setDraftError('ai.plan.argsNotJson');
        return;
      }
    }
    const title = draft.title.trim();
    if (!title) {
      setDraftError('ai.plan.titleRequired');
      return;
    }
    const detail = draft.detail.trim();
    setEdits((current) => ({
      ...current,
      [step.id]: {
        title,
        ...(detail ? { detail } : {}),
        ...(step.invocation && parsedArgs
          ? { invocation: { capabilityId: step.invocation.capabilityId, args: parsedArgs } }
          : {}),
      },
    }));
    // An edited step re-enters approval by default (spec.md §3.1); the user
    // can still flip it straight to approved/rejected afterwards.
    setDecisions((current) => ({ ...current, [step.id]: 'edited' }));
    setEditingStepId(null);
    setDraft(null);
  };

  const toggleExpanded = (stepId: string) => {
    setExpandedSteps((current) => {
      const next = new Set(current);
      if (next.has(stepId)) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
  };

  // Success keeps `submitting` (the gate clears the card); a failure re-enables
  // and renders inline — same contract as InteractionCard.
  const respond = async (action: () => void | Promise<void> | undefined) => {
    if (submitting || !action) return;
    setSubmitting(true);
    setError('');
    try {
      await action();
    } catch (responseError) {
      setError(responseError instanceof Error ? responseError.message : String(responseError));
      setSubmitting(false);
    }
  };

  const submit = () => {
    const note = noteText.trim();
    return onSubmit?.({
      decisions: effective,
      ...(Object.keys(edits).length ? { edits } : {}),
      ...(note ? { note } : {}),
    });
  };

  const headerTitle = request.title || t('ai.plan.header');

  return (
    <div className="rounded-lg border border-border/70 bg-card/70 p-3 space-y-3">
      <div className="flex items-start gap-2">
        <ListChecks size={16} className="mt-0.5 shrink-0 text-blue-500" />
        <div className="min-w-0">
          <div className="text-sm font-medium">{headerTitle}</div>
          <div className="text-xs text-muted-foreground leading-5">
            {request.why ?? request.description ?? t('ai.plan.introduction')}
          </div>
        </div>
      </div>

      {request.revision && (
        <div data-testid="plan-revision" className="space-y-1 rounded-md border border-primary/30 p-2 text-xs break-words">
          <strong>v{request.revision.version - 1} → v{request.revision.version}</strong> · {request.revision.reason}
          {!!request.revision.completed.length && <div>{t('ai.plan.kept')}: {request.revision.completed.join(', ')}</div>}
          {request.revision.changes.map(change => (
            <div key={change.stepId} className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono">
              <div className="text-red-600">− {change.before}</div>
              <div className="text-primary">+ {change.after}</div>
            </div>
          ))}
          <div>{t('ai.plan.repairReview')}</div>
        </div>
      )}
      <div className="space-y-2">
        {steps.map((step) => {
          const decision = effective[step.id];
          const cascadeSource = autoRejected.get(step.id);
          const isEditing = editingStepId === step.id && draft !== null;
          const expanded = expandedSteps.has(step.id);
          const savedEdit = edits[step.id];
          const displayedTitle = savedEdit?.title ?? step.title;
          const displayedDetail = savedEdit?.detail ?? step.detail;
          const invocation = savedEdit?.invocation ?? step.invocation;
          return (
            <div
              key={step.id}
              className={`rounded-md border px-2.5 py-2 space-y-1.5 ${decision === 'rejected' || cascadeSource ? 'border-red-600/30' : decision === 'approved' ? 'border-green-600/30' : decision === 'edited' ? 'border-blue-600/30' : 'border-border/50'}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 text-xs">
                  <span className="font-mono text-[10px] text-muted-foreground">{step.id}</span>
                  {step.verifyAfter && <strong className="ml-2 text-primary">{t('ai.plan.checkAfter', { step: step.verifyAfter })}</strong>}
                  <span className="ml-2 font-medium">{displayedTitle}</span>
                  {step.hosts?.length ? (
                    <span className="ml-2 text-muted-foreground">
                      {t('ai.plan.hostsLabel')}: {step.hosts.map(host => step.hostLabels?.[host] ?? host).join(', ')}
                    </span>
                  ) : null}
                  {step.group ? (
                    <span className="ml-2 text-muted-foreground">
                      {t('ai.plan.groupLabel')}: {step.group}
                    </span>
                  ) : null}
                  {step.dependsOn?.length ? (
                    <span className="ml-2 text-muted-foreground">
                      {t('ai.plan.dependsOnLabel')}: {step.dependsOn.join(', ')}
                    </span>
                  ) : null}
                </div>
                {decision ? (
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${decision === 'approved' ? 'bg-green-600/10 text-green-600' : decision === 'rejected' ? 'bg-red-600/10 text-red-600' : 'bg-blue-600/10 text-blue-600'}`}
                  >
                    {decision === 'approved'
                      ? t('ai.plan.approve')
                      : decision === 'rejected'
                        ? t('ai.plan.reject')
                        : t('ai.plan.editedBadge')}
                  </span>
                ) : null}
              </div>
              {displayedDetail ? (
                <div className="text-[11px] text-muted-foreground leading-4">{displayedDetail}</div>
              ) : null}
              {/* An agent step has no command to show, so it shows what the
                  machine is expected to look like instead — the expectation the
                  approval covers. */}
              {step.agent ? (
                <div className="space-y-0.5">
                  <div className="text-[11px] text-muted-foreground leading-4">
                    {t('ai.plan.agentLabel')}: {step.agent.unitName} · {step.agent.role}
                  </div>
                  <ul className="space-y-0.5" data-testid="plan-agent-requirements">
                    {step.agent.requirements.map((requirement, index) => (
                      <li key={`${requirement}:${index}`} className="font-mono text-[10px] leading-4 text-foreground">
                        {requirement}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {step.rollout?.summary ? (
                <div className="text-[11px] text-muted-foreground leading-4">
                  {t('ai.plan.rolloutLabel')}: {step.rollout.summary}
                </div>
              ) : null}
              {/* The restore pair is a promise about what runs on its own when
                  the change fails, so it is shown before the approval, not
                  only in the transcript after the fact. */}
              {step.restore ? (
                <div className="space-y-0.5 text-[11px] text-muted-foreground leading-4">
                  <div>{t('ai.plan.restoreLabel')}</div>
                  <div className="pl-2">
                    {t('ai.plan.restoreBackupLabel')}:{' '}
                    <span className="font-mono text-[10px]">{step.restore.backupCommand}</span>
                  </div>
                  {step.restore.restoreCommand ? (
                    <div className="pl-2">
                      {t('ai.plan.restoreCommandLabel')}:{' '}
                      <span className="font-mono text-[10px]">{step.restore.restoreCommand}</span>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {invocation ? (
                <div className="space-y-1">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => toggleExpanded(step.id)}
                    className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span className="font-mono">
                      {t('ai.plan.invocationLabel')}: {invocation.capabilityId}
                    </span>
                  </button>
                  {expanded ? (
                    <pre className="max-h-40 overflow-auto rounded bg-muted/50 p-2 font-mono text-[10px] leading-4">
                      {JSON.stringify(invocation.args ?? {}, null, 2)}
                    </pre>
                  ) : null}
                </div>
              ) : (
                <div className="text-[11px] text-amber-600">{t('ai.plan.missingInvocation')}</div>
              )}
              {cascadeSource ? (
                <div className="text-[11px] text-red-600">
                  {t('ai.plan.autoRejected', { stepId: cascadeSource })}
                </div>
              ) : null}

              {isEditing ? (
                <div className="space-y-1.5 rounded-md border border-blue-600/30 p-2">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium">{t('ai.plan.stepTitleLabel')}</span>
                    <input
                      type="text"
                      disabled={submitting}
                      value={draft.title}
                      onChange={(event) => setDraft((current) => (current ? { ...current, title: event.target.value, errorKey: '' } : current))}
                      className={inputClass}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium">{t('ai.plan.stepDetailLabel')}</span>
                    <textarea
                      disabled={submitting}
                      value={draft.detail}
                      rows={2}
                      onChange={(event) => setDraft((current) => (current ? { ...current, detail: event.target.value } : current))}
                      className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    />
                  </label>
                  {step.invocation ? (
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium">{t('ai.plan.stepArgsLabel')}</span>
                      <textarea
                        disabled={submitting}
                        value={draft.argsText}
                        rows={5}
                        onChange={(event) => setDraft((current) => (current ? { ...current, argsText: event.target.value, errorKey: '' } : current))}
                        className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      />
                    </label>
                  ) : null}
                  {draft.errorKey ? (
                    <p role="alert" className="text-[11px] text-destructive">{t(draft.errorKey)}</p>
                  ) : null}
                  <div className="flex justify-end gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={submitting}
                      onClick={() => { setEditingStepId(null); setDraft(null); }}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      size="sm"
                      disabled={submitting}
                      onClick={() => saveEdit(step)}
                    >
                      {t('ai.plan.saveEdit')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={submitting || cascadeSource !== undefined || !invocation}
                    className={decisionClass('approve', decision === 'approved')}
                    onClick={() => setDecision(step.id, 'approved')}
                  >
                    {t('ai.plan.approve')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={submitting || cascadeSource !== undefined}
                    className={decisionClass('reject', decision === 'rejected')}
                    onClick={() => setDecision(step.id, 'rejected')}
                  >
                    {t('ai.plan.reject')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={submitting || cascadeSource !== undefined || !!request.revision || request.metadata?.probeOnly === true}
                    className={decisionClass('edit', decision === 'edited')}
                    onClick={() => beginEdit(step)}
                  >
                    {t('ai.interaction.editStep')}
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {contradictions.length ? (
        <div className="space-y-0.5">
          {contradictions.map(({ stepId, dependencyId }) => (
            <p key={`${stepId}:${dependencyId}`} role="alert" className="text-[11px] text-destructive">
              {t('ai.plan.contradiction', { stepId, dependencyId })}
            </p>
          ))}
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>
          {t('ai.plan.summaryCounts', {
            approved: counts.approved,
            rejected: counts.rejected,
            edited: counts.edited,
            pending: counts.pending,
          })}
        </span>
        <div className="flex gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => decideAll('approved')}
          >
            {t('ai.interaction.approveAll')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => decideAll('rejected')}
          >
            {t('ai.interaction.rejectAll')}
          </Button>
        </div>
      </div>

      {counts.pending > 0 && hasDecisions && !request.revision ? (
        <p className="text-[11px] text-muted-foreground">{t('ai.plan.undecidedHint')}</p>
      ) : null}

      <input
        type="text"
        disabled={submitting}
        value={noteText}
        onChange={(event) => setNoteText(event.target.value)}
        placeholder={t('ai.interaction.notePlaceholder')}
        className={inputClass}
      />

      {error ? <p className="text-xs text-destructive">{error}</p> : null}

      <div className="flex flex-wrap justify-end gap-2">
        {onSkip ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => void respond(onSkip)}
          >
            {t('ai.interaction.skip')}
          </Button>
        ) : null}
        {onDefer && !request.revision ? (
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => void respond(onDefer)}
          >
            {t('ai.interaction.defer')}
          </Button>
        ) : null}
        {onSubmit ? (
          <Button
            size="sm"
            disabled={submitting || !canSubmit}
            onClick={() => void respond(submit)}
          >
            {t('ai.plan.submit')}
          </Button>
        ) : null}
      </div>
    </div>
  );
};
