/**
 * InteractionCard — the single registry-facing card for the generic
 * interaction protocol (docs/huntian/interactions.md §6.1).
 *
 * It renders the stateless kinds itself:
 *  - questions shape (Codex-compatible): one select per question, label is
 *    the wire value (the Codex adapter boundary keeps it that way)
 *  - select: radio group over stable option values + optional free-text other
 *  - multiselect: checkbox group + optional free-text other
 *  - form: schema-driven via the domain/interactionForm engine
 *
 * `confirm` entries are rendered by the existing approval UI (ToolCall), so
 * this card returns null for them; `plan-approval` delegates to
 * PlanApprovalCard. CodexUserInputCard and CodebuddyElicitationCard are thin
 * wrappers that keep their own i18n keys via `labels`.
 */

import React, { useCallback, useId, useMemo, useState } from 'react';
import { Bot, MessageCircleQuestion } from 'lucide-react';
import { useI18n } from '../../application/i18n/I18nProvider';
import {
  buildInteractionFormContent,
  initialInteractionFormValues,
  parseInteractionFormFields,
  selectedInteractionFormOptionKey,
  toggleInteractionFormArrayOption,
  validateInteractionFormValues,
  type InteractionFormField,
  type InteractionFormValidationIssue,
} from '../../domain/interactionForm';
import {
  buildSurfaceMessages,
} from '../../infrastructure/ai/harness/turnDrivers/policyOps/opsTools/a2uiSurface';
import { MessageProcessor } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { A2uiSurface } from '@a2ui/react';
import type {
  InteractionRequest,
  PlanStepView,
  StepDecision,
} from '../../infrastructure/ai/shared/interaction/types';
import { Button } from '../ui/button';
import { PlanApprovalCard } from './PlanApprovalCard';

export interface InteractionCardLabels {
  title?: string;
  description?: string;
  submit?: string;
  skip?: string;
  defer?: string;
  cancel?: string;
  decline?: string;
  /** Placeholder for the free-text "other" input. */
  other?: string;
  /** Placeholder for empty select/boolean fields in forms. */
  select?: string;
  yes?: string;
  no?: string;
  note?: string;
  /** Small grey line under the fields (e.g. auto-resolution guidance). */
  footerHint?: string;
  /** i18n key prefix for validation messages; defaults to ai.interaction.validation. */
  validationKeyPrefix?: string;
}

export interface InteractionCardSubmitPayload {
  /** Primary value for select / multiselect / form kinds. */
  value?: unknown;
  /** Codex-compatible shape for the questions rendering. */
  answers?: Record<string, { answers: string[] }>;
  /** Plan approval: per-step decisions (PlanApprovalCard). */
  decisions?: Record<string, StepDecision>;
  /** Plan approval: step patches the user applied (PlanApprovalCard). */
  edits?: Record<string, Partial<PlanStepView>>;
  note?: string;
}

export interface InteractionCardProps {
  request: InteractionRequest;
  labels?: InteractionCardLabels;
  /** Offer an optional note input alongside select/multiselect answers. */
  allowNote?: boolean;
  /** May be async; a rejection renders inline and keeps the card alive. */
  onSubmit?: (payload: InteractionCardSubmitPayload) => void | Promise<void>;
  onSkip?: () => void | Promise<void>;
  onDefer?: () => void | Promise<void>;
  onCancel?: () => void | Promise<void>;
  onDecline?: () => void | Promise<void>;
}

type RenderMode = 'questions' | 'select' | 'multiselect' | 'form';

/**
 * The `a2ui` body — the same card chrome and respond contract as every other
 * interaction, with the OFFICIAL @a2ui renderer as the body. The
 * MessageProcessor validates and materializes the surface (already vetted by
 * the tool), `A2uiSurface` renders the basic catalog, and the processor's
 * actionHandler routes button presses into the one-shot interaction answer.
 * User input travels back via the renderer data model (`sendDataModel`).
 */
const A2UIInteractionBody: React.FC<{
  request: InteractionRequest;
  labels?: InteractionCardLabels;
  /** The A2UI declaration: kind 'a2ui' carries it; migrated kinds build one. */
  surfaceInput: { components?: unknown; dataModel?: unknown };
  /** Maps the renderer's (action, values) into the kind's answer payload. */
  buildPayload: (action: { name: string; sourceComponentId: string }, values: Record<string, unknown>) => InteractionCardSubmitPayload;
  /** Gate for the generic submit button when the surface has no Button. */
  isComplete: (values: Record<string, unknown>) => boolean;
  allowNote?: boolean;
  onSubmit?: (payload: InteractionCardSubmitPayload) => void | Promise<void>;
  onSkip?: () => void | Promise<void>;
  onDefer?: () => void | Promise<void>;
  onCancel?: () => void | Promise<void>;
}> = ({ request, labels, surfaceInput, buildPayload, isComplete, allowNote, onSubmit, onSkip, onDefer, onCancel }) => {
  const { t } = useI18n();
  const surfaceId = `surface_${request.interactionId}`;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const [processor] = useState(() => {
    const instance = new MessageProcessor([basicCatalog], action => {
      void respondRef.current?.(action.name, action.sourceComponentId);
    });
    instance.processMessages(buildSurfaceMessages(surfaceId, surfaceInput) as never);
    return instance;
  });
  const renderedSurface = processor.getSurface(surfaceId);
  const [noteText, setNoteText] = useState('');
  const [liveValues, setLiveValues] = useState<Record<string, unknown>>({});

  const respondRef = React.useRef<((name: string, sourceComponentId: string) => Promise<void>) | null>(null);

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

  const hasButton = useMemo(() => Array.isArray(surfaceInput.components)
    && surfaceInput.components.some(entry => (entry as { component?: unknown })?.component === 'Button'),
    [surfaceInput]);

  const currentValues = () => {
    const reported = processor.getRendererDataModel('1.0') as
      | { surfaces?: Record<string, unknown> }
      | undefined;
    const model = reported?.surfaces?.[surfaceId];
    return { ...(liveValues ?? {}), ...((model as Record<string, unknown>) ?? {}) };
  };
  const submitWith = (name: string, sourceComponentId: string) => respond(() =>
    onSubmit?.(buildPayload({ name, sourceComponentId }, currentValues())));
  respondRef.current = submitWith;

  return (
    <div className="rounded-lg border border-border/70 bg-card/70 p-3 space-y-3" data-testid="a2ui-card">
      <div className="flex items-start gap-2">
        <MessageCircleQuestion size={16} className="mt-0.5 shrink-0 text-blue-500" />
        <div className="min-w-0">
          <div className="text-sm font-medium">{labels?.title ?? request.title}</div>
          {(labels?.description ?? request.why ?? request.description) ? (
            <div className="text-xs text-muted-foreground leading-5">{labels?.description ?? request.why ?? request.description}</div>
          ) : null}
          {request.badge ? (
            <div className="mt-1 inline-flex items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-[10px] text-muted-foreground">
              <Bot size={10} />
              {request.badge}
            </div>
          ) : null}
        </div>
      </div>

      {renderedSurface ? (
        <A2uiSurface surface={renderedSurface} />
      ) : (
        <p className="text-xs text-destructive" data-testid="a2ui-invalid">{t('ai.a2ui.invalid')}</p>
      )}

      {allowNote ? (
        <input
          type="text"
          disabled={submitting}
          value={noteText}
          onChange={event => setNoteText(event.target.value)}
          placeholder={labels?.note ?? t('ai.interaction.notePlaceholder')}
          className={inputClass}
        />
      ) : null}

      {error ? <p className="text-xs text-destructive">{error}</p> : null}

      <div className="flex flex-wrap justify-end gap-2">
        {onCancel ? (
          <Button variant="ghost" size="sm" disabled={submitting} onClick={() => void respond(onCancel)}>
            {labels?.cancel ?? t('common.cancel')}
          </Button>
        ) : null}
        {onSkip ? (
          <Button variant="ghost" size="sm" disabled={submitting} onClick={() => void respond(onSkip)}>
            {labels?.skip ?? t('ai.interaction.skip')}
          </Button>
        ) : null}
        {onDefer ? (
          <Button variant="outline" size="sm" disabled={submitting} onClick={() => void respond(onDefer)}>
            {labels?.defer ?? t('ai.interaction.defer')}
          </Button>
        ) : null}
        {onSubmit && !hasButton ? (
          <Button
            size="sm"
            disabled={submitting || !isComplete(currentValues())}
            onClick={() => submitWith('submit', 'surface')}
          >
            {labels?.submit ?? t('ai.interaction.submit')}
          </Button>
        ) : null}
      </div>
    </div>
  );
};

function validationMessage(
  validationIssue: InteractionFormValidationIssue,
  keyPrefix: string,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const values = {
    field: validationIssue.fieldTitle,
    limit: validationIssue.limit,
    format: validationIssue.format,
  };
  return t(`${keyPrefix}.${validationIssue.code}`, values);
}

function inputType(field: InteractionFormField): React.HTMLInputTypeAttribute {
  if (field.type === 'number' || field.type === 'integer') return 'number';
  if (field.format === 'email') return 'email';
  if (field.format === 'uri') return 'url';
  if (field.format === 'date') return 'date';
  return 'text';
}

const inputClass = 'h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring';

export const InteractionCard: React.FC<InteractionCardProps> = ({
  request,
  labels,
  allowNote,
  onSubmit,
  onSkip,
  onDefer,
  onCancel,
  onDecline,
}) => {
  const { t } = useI18n();
  const formId = useId();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const questions = useMemo(() => request.questions ?? [], [request.questions]);
  const options = useMemo(() => request.options ?? [], [request.options]);
  const mode: RenderMode = questions.length > 0
    ? 'questions'
    : request.kind === 'multiselect'
      ? 'multiselect'
      : request.kind === 'form'
        ? 'form'
        : 'select';

  // --- questions mode state (Codex-compatible: label is the wire value) -----
  const [questionValues, setQuestionValues] = useState<Record<string, string>>({});
  // --- select / multiselect mode state --------------------------------------
  const [selectValue, setSelectValue] = useState('');
  const [multiValues, setMultiValues] = useState<string[]>([]);
  const [otherText, setOtherText] = useState('');
  const [noteText, setNoteText] = useState('');
  // --- form mode state -------------------------------------------------------
  const fields = useMemo(
    () => (mode === 'form' ? parseInteractionFormFields(request.schema) : []),
    [mode, request.schema],
  );
  const [formValues, setFormValues] = useState<Record<string, unknown>>(
    () => initialInteractionFormValues(fields),
  );
  const [touchedFields, setTouchedFields] = useState<Set<string>>(() => new Set());

  const validationIssues = mode === 'form' ? validateInteractionFormValues(fields, formValues) : [];
  const validationByField = new Map(
    validationIssues.map((validationIssue) => [validationIssue.fieldId, validationIssue]),
  );

  const questionsComplete = questions.every(
    (question) => String(questionValues[question.id] || '').trim().length > 0,
  );
  const otherTrimmed = otherText.trim();
  const choiceComplete = mode === 'multiselect'
    ? multiValues.length > 0 || otherTrimmed.length > 0
    : selectValue.trim().length > 0 || otherTrimmed.length > 0;
  const complete = mode === 'questions'
    ? questionsComplete
    : mode === 'form'
      ? validationIssues.length === 0
      : choiceComplete;
  const showNote = allowNote === true && mode !== 'form';

  const markFieldTouched = useCallback((fieldId: string) => {
    setTouchedFields((current) => {
      if (current.has(fieldId)) return current;
      const next = new Set(current);
      next.add(fieldId);
      return next;
    });
  }, []);

  const buildPayload = (): InteractionCardSubmitPayload => {
    if (mode === 'questions') {
      const answers: Record<string, { answers: string[] }> = {};
      for (const question of questions) {
        const value = String(questionValues[question.id] || '');
        answers[question.id] = { answers: [question.isSecret ? value : value.trim()] };
      }
      return { answers };
    }
    if (mode === 'form') {
      return { value: buildInteractionFormContent(formValues, fields) };
    }
    const note = showNote && noteText.trim() ? noteText.trim() : undefined;
    if (mode === 'multiselect') {
      const value = otherTrimmed ? [...multiValues, otherTrimmed] : [...multiValues];
      return { value, ...(note ? { note } : {}) };
    }
    // Radio selection and free-text other are mutually exclusive by onChange.
    const value = selectValue || otherTrimmed;
    return { value, ...(note ? { note } : {}) };
  };

  // Success keeps `submitting` (the gate clears the card); a failure re-enables
  // and renders inline — the codebuddy "failed response keeps the card alive"
  // contract, generalized.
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

  // `confirm` belongs to the existing approval UI (ToolCall card).
  if (request.kind === 'confirm') return null;
  if (request.kind === 'plan-approval') {
    return (
      <PlanApprovalCard
        request={request}
        onSubmit={onSubmit ? (payload) => onSubmit(payload) : undefined}
        onSkip={onSkip}
        onDefer={onDefer}
      />
    );
  }
  if (request.kind === 'a2ui' && request.surface) {
    return (
      <A2UIInteractionBody
        request={request}
        labels={labels}
        surfaceInput={request.surface}
        buildPayload={(action, values) => ({ value: { action, values } })}
        isComplete={() => true}
        onSubmit={onSubmit}
        onSkip={onSkip}
        onDefer={onDefer}
        onCancel={onCancel}
      />
    );
  }

  const headerTitle = labels?.title ?? request.title ?? t('ai.interaction.title');
  const headerDescription = labels?.description ?? request.why ?? request.description;
  const validationKeyPrefix = labels?.validationKeyPrefix ?? 'ai.interaction.validation';

  return (
    <div className={`rounded-lg border bg-card/70 p-3 space-y-3 ${request.source === 'codebuddy' ? 'border-blue-500/30' : 'border-border/70'}`}>
      <div className="flex items-start gap-2">
        <MessageCircleQuestion size={16} className="mt-0.5 shrink-0 text-blue-500" />
        <div className="min-w-0">
          <div className="text-sm font-medium">{headerTitle}</div>
          {headerDescription ? (
            <div className="text-xs text-muted-foreground leading-5">{headerDescription}</div>
          ) : null}
          {request.badge ? (
            <div className="mt-1 inline-flex items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-[10px] text-muted-foreground">
              <Bot size={10} />
              {request.badge}
            </div>
          ) : null}
        </div>
      </div>

      {mode === 'questions' ? questions.map((question) => (
        <fieldset key={question.id} className="space-y-2">
          <legend className="text-xs font-medium">
            {question.header ? `${question.header}: ` : ''}{question.question}
          </legend>
          {question.options?.length ? (
            <div className="space-y-1.5">
              {question.options.map((option) => (
                <label
                  key={option.label}
                  className="flex cursor-pointer items-start gap-2 rounded-md border border-border/50 px-2.5 py-2 text-xs hover:bg-muted/40"
                >
                  <input
                    type="radio"
                    name={`${request.interactionId}:${question.id}`}
                    value={option.label}
                    disabled={submitting}
                    checked={questionValues[question.id] === option.label}
                    onChange={() => setQuestionValues((current) => ({ ...current, [question.id]: option.label }))}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block font-medium">{option.label}</span>
                    {option.description ? (
                      <span className="block text-muted-foreground leading-5">{option.description}</span>
                    ) : null}
                  </span>
                </label>
              ))}
              {question.isOther ? (
                <input
                  type={question.isSecret ? 'password' : 'text'}
                  disabled={submitting}
                  value={question.options.some((option) => option.label === questionValues[question.id]) ? '' : (questionValues[question.id] || '')}
                  onChange={(event) => setQuestionValues((current) => ({ ...current, [question.id]: event.target.value }))}
                  placeholder={labels?.other ?? t('ai.interaction.other')}
                  className={inputClass}
                />
              ) : null}
            </div>
          ) : (
            <input
              type={question.isSecret ? 'password' : 'text'}
              disabled={submitting}
              value={questionValues[question.id] || ''}
              onChange={(event) => setQuestionValues((current) => ({ ...current, [question.id]: event.target.value }))}
              className={inputClass}
            />
          )}
        </fieldset>
      )) : null}

      {mode === 'select' || mode === 'multiselect' ? (
        <fieldset className="space-y-2">
          <div className="space-y-1.5">
            {options.map((option) => {
              const checked = mode === 'multiselect'
                ? multiValues.includes(option.value)
                : selectValue === option.value;
              return (
                <label
                  key={option.value}
                  className={`flex items-start gap-2 rounded-md border border-border/50 px-2.5 py-2 text-xs ${option.disabled ? 'opacity-50' : 'cursor-pointer hover:bg-muted/40'}`}
                >
                  <input
                    type={mode === 'multiselect' ? 'checkbox' : 'radio'}
                    name={`${request.interactionId}:choice`}
                    value={option.value}
                    disabled={submitting || option.disabled === true}
                    checked={checked}
                    onChange={(event) => {
                      if (mode === 'multiselect') {
                        setMultiValues((current) => (event.target.checked
                          ? [...current, option.value]
                          : current.filter((value) => value !== option.value)));
                      } else {
                        setSelectValue(option.value);
                        setOtherText('');
                      }
                    }}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block font-medium">{option.label}</span>
                    {option.description ? (
                      <span className="block text-muted-foreground leading-5">{option.description}</span>
                    ) : null}
                  </span>
                </label>
              );
            })}
            {request.allowOther ? (
              <input
                type="text"
                disabled={submitting}
                value={otherText}
                onChange={(event) => {
                  setOtherText(event.target.value);
                  if (mode !== 'multiselect') setSelectValue('');
                }}
                placeholder={labels?.other ?? t('ai.interaction.other')}
                className={inputClass}
              />
            ) : null}
          </div>
        </fieldset>
      ) : null}

      {mode === 'form' ? fields.map((field, fieldIndex) => {
        const validationIssue = validationByField.get(field.id);
        const visibleValidationIssue = validationIssue
          && (formValues[field.id] !== undefined || touchedFields.has(field.id))
          ? validationIssue
          : undefined;
        const errorId = visibleValidationIssue
          ? `${formId}-field-${fieldIndex}-error`
          : undefined;
        return (
          <div key={field.id} className="block space-y-1.5">
            <span className="text-xs font-medium">
              {field.title}{field.required ? ' *' : ''}
            </span>
            {field.description ? (
              <span className="block text-[11px] text-muted-foreground">{field.description}</span>
            ) : null}
            {field.type === 'array' && field.options.length > 0 ? (
              <div
                className="space-y-1.5"
                role="group"
                aria-invalid={Boolean(visibleValidationIssue)}
                aria-describedby={errorId}
              >
                {field.options.map((option) => {
                  const selected = Array.isArray(formValues[field.id])
                    ? formValues[field.id] as unknown[]
                    : [];
                  const checked = selected.some((value) => Object.is(value, option.value));
                  const maximumReached = field.maxItems !== undefined
                    && selected.length >= field.maxItems;
                  return (
                    <label
                      key={option.key}
                      className="flex items-center gap-2 rounded-md border border-border/50 px-2.5 py-2 text-xs"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={submitting || (!checked && maximumReached)}
                        onChange={(event) => {
                          markFieldTouched(field.id);
                          setFormValues((current) => {
                            const next = toggleInteractionFormArrayOption(
                              current[field.id],
                              option.value,
                              event.target.checked,
                            );
                            return {
                              ...current,
                              [field.id]: next.length === 0 && !field.required
                                ? undefined
                                : next,
                            };
                          });
                        }}
                      />
                      <span>{option.label}</span>
                    </label>
                  );
                })}
              </div>
            ) : field.options.length > 0 ? (
              <select
                value={selectedInteractionFormOptionKey(field.options, formValues[field.id])}
                disabled={submitting}
                aria-invalid={Boolean(visibleValidationIssue)}
                aria-describedby={errorId}
                onChange={(event) => {
                  markFieldTouched(field.id);
                  const option = field.options.find(
                    (candidate) => candidate.key === event.target.value,
                  );
                  setFormValues((current) => ({
                    ...current,
                    [field.id]: option?.value,
                  }));
                }}
                className={inputClass}
              >
                <option value="">{labels?.select ?? t('ai.interaction.select')}</option>
                {field.options.map((option) => (
                  <option key={option.key} value={option.key}>{option.label}</option>
                ))}
              </select>
            ) : field.type === 'boolean' ? (
              <select
                value={formValues[field.id] === undefined ? '' : String(formValues[field.id])}
                disabled={submitting}
                aria-invalid={Boolean(visibleValidationIssue)}
                aria-describedby={errorId}
                onChange={(event) => {
                  markFieldTouched(field.id);
                  const value = event.target.value === ''
                    ? undefined
                    : event.target.value === 'true';
                  setFormValues((current) => ({ ...current, [field.id]: value }));
                }}
                className={inputClass}
              >
                <option value="">{labels?.select ?? t('ai.interaction.select')}</option>
                <option value="true">{labels?.yes ?? t('ai.interaction.yes')}</option>
                <option value="false">{labels?.no ?? t('ai.interaction.no')}</option>
              </select>
            ) : (
              <input
                type={inputType(field)}
                min={field.minimum}
                max={field.maximum}
                minLength={field.type === 'string' ? field.minLength : undefined}
                maxLength={field.type === 'string' ? field.maxLength : undefined}
                step={field.type === 'integer' ? 1 : undefined}
                value={String(formValues[field.id] ?? '')}
                disabled={submitting}
                aria-invalid={Boolean(visibleValidationIssue)}
                aria-describedby={errorId}
                onChange={(event) => {
                  markFieldTouched(field.id);
                  const raw = event.target.value;
                  const value = raw === ''
                    ? field.type === 'string' && field.required
                      ? ''
                      : undefined
                    : field.type === 'number' || field.type === 'integer'
                      ? Number(raw)
                      : raw;
                  setFormValues((current) => ({ ...current, [field.id]: value }));
                }}
                className={inputClass}
              />
            )}
            {visibleValidationIssue ? (
              <p id={errorId} role="alert" className="text-[11px] text-destructive">
                {validationMessage(visibleValidationIssue, validationKeyPrefix, t)}
              </p>
            ) : null}
          </div>
        );
      }) : null}

      {showNote ? (
        <input
          type="text"
          disabled={submitting}
          value={noteText}
          onChange={(event) => setNoteText(event.target.value)}
          placeholder={labels?.note ?? t('ai.interaction.notePlaceholder')}
          className={inputClass}
        />
      ) : null}

      {labels?.footerHint ? (
        <p className="text-[11px] text-muted-foreground">{labels.footerHint}</p>
      ) : null}

      {error ? <p className="text-xs text-destructive">{error}</p> : null}

      <div className="flex flex-wrap justify-end gap-2">
        {onCancel ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => void respond(onCancel)}
          >
            {labels?.cancel ?? t('common.cancel')}
          </Button>
        ) : null}
        {onDecline ? (
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => void respond(onDecline)}
          >
            {labels?.decline ?? t('ai.interaction.decline')}
          </Button>
        ) : null}
        {onSkip ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => void respond(onSkip)}
          >
            {labels?.skip ?? t('ai.interaction.skip')}
          </Button>
        ) : null}
        {onDefer ? (
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => void respond(onDefer)}
          >
            {labels?.defer ?? t('ai.interaction.defer')}
          </Button>
        ) : null}
        {onSubmit ? (
          <Button
            size="sm"
            disabled={submitting || !complete}
            onClick={() => void respond(() => onSubmit(buildPayload()))}
          >
            {labels?.submit ?? t('ai.interaction.submit')}
          </Button>
        ) : null}
      </div>
    </div>
  );
};
