/**
 * The pipeline editor: the steps of a release, in order.
 *
 * A release is not one command over a group — it is an ordered set of steps,
 * and each step changes the machines in its own way and carries its own
 * rollout shape. "Stop nginx, then upgrade it, then push the new config"
 * wants a different cadence per step, so the step is the unit the operator
 * edits and this list is the pipeline.
 *
 * The list is the order for the steps nothing else orders. A step that waits
 * for another says so, and the scheduler walks the waits first, so dragging
 * a card changes what runs next only for the steps that were unordered.
 *
 * The editor owns no state beyond which cards are open. The steps belong to
 * the panel, which is also what submits them, so a step the operator typed
 * survives the tab being closed and reopened.
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, GripVertical, Plus, Trash2 } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import {
  moveFleetStep,
  newFleetStepDraft,
  removeFleetStep,
  type FleetGateKind,
  type FleetStepDraft,
  type FleetStepKind,
} from '../../../domain/fleetPipeline';
import type { RolloutFailurePolicy } from '../../../infrastructure/ai/harness/policy/planStore';
import { useVaultItemReorder } from '../../vault/vaultReorderDrag';
import type { FleetComposerMember } from './FleetComposerDrawer';

/** The data the drag carries: the id of the step being moved. */
const DRAG_TYPE = 'fleet-step-id';

/** The attribute that names the step a drop lands on. */
const TARGET_ATTRIBUTE = 'data-fleet-step-id';

/**
 * How many steps stay open by default.
 *
 * A short pipeline is one the operator can read at a glance. A long one is a
 * scroll, so past this many the cards start closed and the operator opens
 * the one they are working on.
 */
const COLLAPSE_AFTER = 3;

/** The steps after a change: the list itself, or an updater over the current one. */
export type FleetStepsChange =
  | FleetStepDraft[]
  | ((current: FleetStepDraft[]) => FleetStepDraft[]);

export interface FleetPipelineEditorProps {
  steps: readonly FleetStepDraft[];
  /**
   * How the steps change.
   *
   * The change may be an updater rather than a list: a card that wrote the
   * whole list from its own copy would lose an edit made in the same tick,
   * and the draft is the panel's to merge.
   */
  onChange: (steps: FleetStepsChange) => void;
  /** The machines the release is aimed at; the canary is picked from these. */
  members: readonly FleetComposerMember[];
}

const inputClass =
  'w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-xs text-foreground '
  + 'placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring '
  + 'disabled:pointer-events-none disabled:opacity-50';

/**
 * The kind picker, in the card header.
 *
 * It does not use the shared input class: that one is full width, and a
 * full-width select in the header row squeezes the title out of the row --
 * the title is the name of the step, so it is the one thing that may not
 * lose its place.
 */
const kindSelectClass =
  'h-7 shrink-0 rounded-md border border-border/60 bg-background px-2 text-[11px] text-foreground '
  + 'focus:outline-none focus:ring-1 focus:ring-ring';

const labelClass = 'block text-[11px] font-medium text-muted-foreground';

export function FleetPipelineEditor({
  steps,
  onChange,
  members,
}: FleetPipelineEditorProps) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement | null>(null);
  // null means "follow the default": open while the pipeline is short, closed
  // once it is long. A set means the operator has said otherwise.
  const [openIds, setOpenIds] = useState<ReadonlySet<string> | null>(null);

  const defaultOpen = useMemo(
    () => new Set(steps.length <= COLLAPSE_AFTER ? steps.map(step => step.id) : []),
    [steps],
  );
  const open = openIds ?? defaultOpen;

  const reorder = useVaultItemReorder({
    containerRef: listRef,
    viewMode: 'list',
    dragType: DRAG_TYPE,
    targetAttribute: TARGET_ATTRIBUTE,
    onReorder: (sourceId, targetId, position) => {
      onChange(current => moveFleetStep(current, sourceId, targetId, position));
    },
  });

  /**
   * One step changes.
   *
   * The change is a function of the step rather than a set of fields: two
   * fields of the same card can be edited in one tick, and a card that built
   * the new step from the copy it last rendered would drop the first edit.
   */
  const patchStep = useCallback(
    (stepId: string, change: (step: FleetStepDraft) => FleetStepDraft): void => {
      onChange(current => current.map(step => (step.id === stepId ? change(step) : step)));
    },
    [onChange],
  );

  const addStep = useCallback((): void => {
    const fresh = newFleetStepDraft();
    onChange(current => [...current, fresh]);
    // A step that was just added is the one being worked on, so it opens.
    setOpenIds(current => {
      const next = new Set(current ?? defaultOpen);
      next.add(fresh.id);
      return next;
    });
  }, [defaultOpen, onChange]);

  const removeStep = useCallback((stepId: string): void => {
    onChange(current => removeFleetStep(current, stepId));
  }, [onChange]);

  const toggleOpen = useCallback((stepId: string): void => {
    setOpenIds(current => {
      const next = new Set(current ?? defaultOpen);
      if (next.has(stepId)) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
  }, [defaultOpen]);

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className={labelClass}>{t('vault.fleet.pipeline.title')}</span>
        <span className="text-[10px] text-muted-foreground">
          {t('vault.fleet.pipeline.count', { count: String(steps.length) })}
        </span>
      </div>

      {steps.length === 0 ? (
        <p className="text-[11px] text-muted-foreground" data-testid="fleet-pipeline-empty">
          {t('vault.fleet.pipeline.empty')}
        </p>
      ) : null}

      <div
        ref={listRef}
        className="space-y-2"
        onDragOverCapture={reorder.handleDragOverCapture}
        onDragOver={reorder.handleDragOver}
        onDropCapture={reorder.handleDropCapture}
        onDragEndCapture={reorder.handleDragEndCapture}
        data-testid="fleet-pipeline"
      >
        {steps.map((step, index) => {
          const expanded = open.has(step.id);
          const handleProps = reorder.getItemReorderProps(step.id);
          const dragging = handleProps['data-vault-reorder-dragging'] === 'true';
          // A rollback is only a promise the plan can keep when the step has a
          // restore command to keep it with.
          const canRollBack = Boolean(
            step.restore?.autoRestore && step.restore.restoreCommand.trim(),
          );
          return (
            <div
              key={step.id}
              data-fleet-step-id={step.id}
              data-testid="fleet-step"
              className={`vault-drop-indicator-row relative rounded-md border border-border/60 ${
                dragging ? 'opacity-45' : ''
              }`}
            >
              <div className="flex items-center gap-1.5 px-2 py-1.5">
                <button
                  type="button"
                  {...handleProps}
                  // The card is the drop target and the handle is the drag
                  // source, so the handle must not claim the target attribute:
                  // a drop over the handle has to find the card behind it.
                  data-fleet-step-id={undefined}
                  data-vault-grid-item={undefined}
                  className="cursor-grab touch-none rounded p-0.5 text-muted-foreground hover:bg-muted/60"
                  aria-label={t('vault.fleet.pipeline.drag')}
                  data-testid="fleet-step-drag"
                >
                  <GripVertical size={12} />
                </button>

                <span className="shrink-0 text-[10px] text-muted-foreground" data-testid="fleet-step-number">
                  {index + 1}
                </span>

                <input
                  className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-border/60 focus:outline-none"
                  value={step.title}
                  placeholder={t('vault.fleet.pipeline.namePlaceholder')}
                  aria-label={t('vault.fleet.pipeline.nameLabel')}
                  onChange={event => patchStep(step.id, current => ({ ...current, title: event.target.value }))}
                  data-testid="fleet-step-title"
                />

                <select
                  className={`${kindSelectClass} w-[104px]`}
                  value={step.kind}
                  aria-label={t('vault.fleet.pipeline.kindLabel')}
                  onChange={event => patchStep(step.id, current => ({ ...current, kind: event.target.value as FleetStepKind }))}
                  data-testid="fleet-step-kind"
                >
                  <option value="command">{t('vault.fleet.pipeline.kind.command')}</option>
                  <option value="upload">{t('vault.fleet.pipeline.kind.upload')}</option>
                </select>

                <button
                  type="button"
                  className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-muted/60"
                  aria-label={expanded
                    ? t('vault.fleet.pipeline.collapse')
                    : t('vault.fleet.pipeline.expand')}
                  aria-expanded={expanded}
                  onClick={() => toggleOpen(step.id)}
                  data-testid="fleet-step-toggle"
                >
                  {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </button>

                <button
                  type="button"
                  className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-red-600 hover:text-red-50"
                  aria-label={t('vault.fleet.pipeline.remove')}
                  onClick={() => removeStep(step.id)}
                  data-testid="fleet-step-remove"
                >
                  <Trash2 size={13} />
                </button>
              </div>

              {expanded ? (
                <div className="space-y-2 border-t border-border/60 px-2 pb-2 pt-2" data-testid="fleet-step-body">
                  {step.kind === 'command' ? (
                    <div>
                      <label className={labelClass} htmlFor={`fleet-step-command-${step.id}`}>
                        {t('vault.fleet.commandLabel')}
                      </label>
                      <textarea
                        id={`fleet-step-command-${step.id}`}
                        className={`${inputClass} mt-1 min-h-[56px] font-mono text-[11px]`}
                        value={step.command}
                        placeholder="apt-get install -y nginx=1.25.*"
                        onChange={event => patchStep(step.id, current => ({ ...current, command: event.target.value }))}
                        data-testid="fleet-step-command"
                      />
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div>
                        <label className={labelClass} htmlFor={`fleet-step-local-${step.id}`}>
                          {t('vault.fleet.pipeline.localPathLabel')}
                        </label>
                        <input
                          id={`fleet-step-local-${step.id}`}
                          className={`${inputClass} mt-1 font-mono text-[11px]`}
                          value={step.upload.localPath}
                          placeholder="/tmp/nginx.conf"
                          onChange={event => patchStep(step.id, current => ({
                            ...current,
                            upload: { ...current.upload, localPath: event.target.value },
                          }))}
                          data-testid="fleet-step-local"
                        />
                      </div>
                      <div>
                        <label className={labelClass} htmlFor={`fleet-step-remote-${step.id}`}>
                          {t('vault.fleet.pipeline.remotePathLabel')}
                        </label>
                        <input
                          id={`fleet-step-remote-${step.id}`}
                          className={`${inputClass} mt-1 font-mono text-[11px]`}
                          value={step.upload.remotePath}
                          placeholder="/etc/nginx/nginx.conf"
                          onChange={event => patchStep(step.id, current => ({
                            ...current,
                            upload: { ...current.upload, remotePath: event.target.value },
                          }))}
                          data-testid="fleet-step-remote"
                        />
                      </div>
                      <div>
                        <label className={labelClass} htmlFor={`fleet-step-mode-${step.id}`}>
                          {t('vault.fleet.pipeline.modeLabel')}
                        </label>
                        <input
                          id={`fleet-step-mode-${step.id}`}
                          className={`${inputClass} mt-1 font-mono text-[11px]`}
                          value={step.upload.mode}
                          placeholder="644"
                          onChange={event => patchStep(step.id, current => ({
                            ...current,
                            upload: { ...current.upload, mode: event.target.value },
                          }))}
                          data-testid="fleet-step-mode"
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-2 rounded-md border border-border/60 p-2">
                    <span className={labelClass}>{t('vault.fleet.pipeline.batchTitle')}</span>

                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className={labelClass} htmlFor={`fleet-step-strategy-${step.id}`}>
                          {t('vault.fleet.strategyLabel')}
                        </label>
                        <select
                          id={`fleet-step-strategy-${step.id}`}
                          className={`${inputClass} mt-1`}
                          value={step.strategy}
                          onChange={event => patchStep(step.id, current => ({
                            ...current,
                            strategy: event.target.value as 'all' | 'batch',
                          }))}
                          data-testid="fleet-step-strategy"
                        >
                          <option value="batch">{t('vault.fleet.strategy.batch')}</option>
                          <option value="all">{t('vault.fleet.strategy.all')}</option>
                        </select>
                      </div>
                      <div>
                        <label className={labelClass} htmlFor={`fleet-step-batch-${step.id}`}>
                          {t('vault.fleet.batchSizeLabel')}
                        </label>
                        <input
                          id={`fleet-step-batch-${step.id}`}
                          type="number"
                          min={1}
                          className={`${inputClass} mt-1`}
                          value={step.batchSize}
                          disabled={step.strategy !== 'batch'}
                          onChange={event => patchStep(step.id, current => ({
                            ...current,
                            batchSize: Number(event.target.value),
                          }))}
                          data-testid="fleet-step-batch-size"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className={labelClass} htmlFor={`fleet-step-gate-${step.id}`}>
                          {t('vault.fleet.gateLabel')}
                        </label>
                        <select
                          id={`fleet-step-gate-${step.id}`}
                          className={`${inputClass} mt-1`}
                          value={step.gateKind}
                          disabled={step.strategy !== 'batch'}
                          onChange={event => patchStep(step.id, current => ({
                            ...current,
                            gateKind: event.target.value as FleetGateKind,
                          }))}
                          data-testid="fleet-step-gate"
                        >
                          <option value="none">{t('vault.fleet.gate.none')}</option>
                          <option value="exit-code">{t('vault.fleet.gate.exit-code')}</option>
                          <option value="command">{t('vault.fleet.gate.command')}</option>
                          <option value="ask">{t('vault.fleet.gate.ask')}</option>
                        </select>
                      </div>
                      <div>
                        <label className={labelClass} htmlFor={`fleet-step-failure-${step.id}`}>
                          {t('vault.fleet.onFailureLabel')}
                        </label>
                        <select
                          id={`fleet-step-failure-${step.id}`}
                          className={`${inputClass} mt-1`}
                          value={step.onFailure}
                          onChange={event => patchStep(step.id, current => ({
                            ...current,
                            onFailure: event.target.value as RolloutFailurePolicy,
                          }))}
                          data-testid="fleet-step-on-failure"
                        >
                          <option value="pause">{t('vault.fleet.onFailure.pause')}</option>
                          {/* A rollback needs a restore command: without one
                              there is nothing to put back, and the plan would
                              be refused. */}
                          <option value="rollback" disabled={!canRollBack}>
                            {t('vault.fleet.onFailure.rollback')}
                          </option>
                          <option value="continue">{t('vault.fleet.onFailure.continue')}</option>
                        </select>
                      </div>
                    </div>

                    {step.gateKind === 'command' && step.strategy === 'batch' ? (
                      <div>
                        <label className={labelClass} htmlFor={`fleet-step-gate-command-${step.id}`}>
                          {t('vault.fleet.gateCommandLabel')}
                        </label>
                        <input
                          id={`fleet-step-gate-command-${step.id}`}
                          className={`${inputClass} mt-1 font-mono text-[11px]`}
                          value={step.gateCommand}
                          placeholder="curl -sf localhost/health"
                          onChange={event => patchStep(step.id, current => ({
                            ...current,
                            gateCommand: event.target.value,
                          }))}
                          data-testid="fleet-step-gate-command"
                        />
                      </div>
                    ) : null}

                    {step.strategy !== 'batch' ? (
                      <p className="text-[10px] leading-4 text-amber-600" data-testid="fleet-all-hint">
                        {t('vault.fleet.allStrategyHint')}
                      </p>
                    ) : null}

                    <div className="space-y-1 rounded-md border border-border/60 p-2">
                      <span className={labelClass}>{t('vault.fleet.canaryTitle')}</span>
                      {members.length === 0 ? (
                        <p className="text-[11px] text-muted-foreground">{t('vault.fleet.emptyGroup')}</p>
                      ) : null}
                      {members.map(member => (
                        <label
                          key={member.hostId}
                          className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-[11px] hover:bg-muted/40"
                        >
                          <input
                            type="checkbox"
                            className="shrink-0"
                            disabled={step.strategy !== 'batch'}
                            checked={step.canaryHostIds.includes(member.hostId)}
                            onChange={() => {
                              patchStep(step.id, current => ({
                                ...current,
                                canaryHostIds: current.canaryHostIds.includes(member.hostId)
                                  ? current.canaryHostIds.filter(candidate => candidate !== member.hostId)
                                  : [...current.canaryHostIds, member.hostId],
                              }));
                            }}
                            aria-label={t('vault.fleet.canaryAria', { label: member.label })}
                            data-testid="fleet-canary"
                          />
                          <span className="min-w-0 flex-1 truncate">{member.label}</span>
                        </label>
                      ))}
                      <p className="pt-1 text-[10px] leading-4 text-muted-foreground">
                        {t('vault.fleet.canaryHint')}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2 rounded-md border border-border/60 p-2">
                    <span className={labelClass}>{t('vault.fleet.restoreTitle')}</span>

                    <div>
                      <label className={labelClass} htmlFor={`fleet-step-backup-${step.id}`}>
                        {t('vault.fleet.restoreBackupLabel')}
                      </label>
                      <input
                        id={`fleet-step-backup-${step.id}`}
                        className={`${inputClass} mt-1 font-mono text-[11px]`}
                        value={step.restore?.backupCommand ?? ''}
                        placeholder="cp /etc/nginx/nginx.conf /etc/nginx/nginx.conf.bak"
                        onChange={event => patchStep(step.id, current => ({
                          ...current,
                          restore: {
                            backupCommand: event.target.value,
                            restoreCommand: current.restore?.restoreCommand ?? '',
                            autoRestore: current.restore?.autoRestore ?? true,
                          },
                        }))}
                        data-testid="fleet-step-backup"
                      />
                    </div>

                    <div>
                      <label className={labelClass} htmlFor={`fleet-step-restore-${step.id}`}>
                        {t('vault.fleet.restoreCommandLabel')}
                      </label>
                      <input
                        id={`fleet-step-restore-${step.id}`}
                        className={`${inputClass} mt-1 font-mono text-[11px]`}
                        value={step.restore?.restoreCommand ?? ''}
                        placeholder="cp /etc/nginx/nginx.conf.bak /etc/nginx/nginx.conf"
                        disabled={step.restore?.autoRestore === false}
                        onChange={event => patchStep(step.id, current => ({
                          ...current,
                          restore: {
                            backupCommand: current.restore?.backupCommand ?? '',
                            restoreCommand: event.target.value,
                            autoRestore: current.restore?.autoRestore ?? true,
                          },
                        }))}
                        data-testid="fleet-step-restore"
                      />
                    </div>

                    <label className="flex cursor-pointer items-center gap-2 text-[11px]">
                      <input
                        type="checkbox"
                        className="shrink-0"
                        checked={step.restore?.autoRestore ?? true}
                        onChange={event => patchStep(step.id, current => ({
                          ...current,
                          restore: {
                            backupCommand: current.restore?.backupCommand ?? '',
                            restoreCommand: current.restore?.restoreCommand ?? '',
                            autoRestore: event.target.checked,
                          },
                          // Without the automatic restore there is nothing to
                          // roll back with, so the policy falls back to pausing.
                          ...(event.target.checked || current.onFailure !== 'rollback'
                            ? {}
                            : { onFailure: 'pause' as RolloutFailurePolicy }),
                        }))}
                        data-testid="fleet-step-auto-restore"
                      />
                      <span>{t('vault.fleet.restoreAutoLabel')}</span>
                    </label>

                    <p className="text-[10px] leading-4 text-muted-foreground">
                      {t('vault.fleet.restoreHint')}
                    </p>
                  </div>

                  <div className="space-y-1 rounded-md border border-border/60 p-2">
                    <span className={labelClass}>{t('vault.fleet.pipeline.dependsOnLabel')}</span>
                    {steps.length < 2 ? (
                      <p className="text-[11px] text-muted-foreground">
                        {t('vault.fleet.pipeline.dependsOnEmpty')}
                      </p>
                    ) : null}
                    {steps
                      .filter(other => other.id !== step.id)
                      .map(other => {
                        const otherIndex = steps.findIndex(candidate => candidate.id === other.id);
                        return (
                          <label
                            key={other.id}
                            className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-[11px] hover:bg-muted/40"
                          >
                            <input
                              type="checkbox"
                              className="shrink-0"
                              checked={step.dependsOn.includes(other.id)}
                              onChange={() => {
                                patchStep(step.id, current => ({
                                  ...current,
                                  dependsOn: current.dependsOn.includes(other.id)
                                    ? current.dependsOn.filter(candidate => candidate !== other.id)
                                    : [...current.dependsOn, other.id],
                                }));
                              }}
                              aria-label={t('vault.fleet.pipeline.dependsOnAria', {
                                label: other.title.trim() || String(otherIndex + 1),
                              })}
                              data-testid="fleet-step-dependency"
                            />
                            <span className="min-w-0 flex-1 truncate">
                              {other.title.trim() || t('vault.fleet.pipeline.untitled', { n: String(otherIndex + 1) })}
                            </span>
                          </label>
                        );
                      })}
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className="w-full cursor-pointer rounded-md border border-dashed border-border/60 px-2 py-1.5 text-[11px] text-muted-foreground hover:bg-muted/40"
        onClick={addStep}
        data-testid="fleet-step-add"
      >
        <Plus size={12} className="mr-1 inline align-[-1px]" />
        {t('vault.fleet.pipeline.add')}
      </button>
    </div>
  );
}

export default FleetPipelineEditor;
