/**
 * The composer drawer.
 *
 * The drawer is where a rollout is composed, and it is a drawer rather than a
 * column because a pipeline does not fit in 380px and because the canvas is
 * worth the whole window when nothing is being composed. It holds three
 * tabs: the target, the steps, and the frozen plan the two of them make.
 *
 * The drawer owns no state of its own beyond which tab is open: the values
 * belong to the panel, which is also what submits them.
 */

import React, { useCallback, useRef, useState } from 'react';
import { X } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import type { FleetStepDraft } from '../../../domain/fleetPipeline';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import FleetPipelineEditor from './FleetPipelineEditor';
import FleetTargetBuilder, { type FleetTargetClusterOption } from './FleetTargetBuilder';

/** The kinds of thing a release can be aimed at. */
export type FleetTargetKind = 'group' | 'cluster' | 'tags' | 'hosts';

export interface FleetComposerDraft {
  goal: string;
  /** Which kind of target the operator picked. */
  targetKind: FleetTargetKind;
  groupPath: string;
  clusterId: string;
  /** Every one of these tags. */
  tagAll: string;
  /** At least one of these tags. */
  tagAny: string;
  /** The machines picked by hand. */
  pickedHostIds: string[];
  /** The machines taken back out of the rule. */
  excludedHostIds: string[];
  /** The steps of the release, in the order the operator wrote them. */
  steps: FleetStepDraft[];
}

export interface FleetComposerMember {
  hostId: string;
  label: string;
  hostname: string;
}

/**
 * A change to the draft.
 *
 * The steps may be given as an updater rather than as a list: a card that
 * wrote the whole list from its own copy would lose an edit made in the same
 * tick, and the draft is the panel's to merge.
 */
export type FleetComposerPatch =
  Partial<Omit<FleetComposerDraft, 'steps'>>
  & { steps?: FleetStepDraft[] | ((current: FleetStepDraft[]) => FleetStepDraft[]) };

export interface FleetComposerPreview {
  ok: boolean;
  /** One line per step: what it does, to how many machines, in what cadence. */
  lines?: readonly string[];
  errors: readonly string[];
}

export interface FleetComposerDrawerProps {
  draft: FleetComposerDraft;
  onChange: (patch: FleetComposerPatch) => void;
  groups: readonly string[];
  clusters: readonly FleetTargetClusterOption[];
  /** The tags the fleet knows, for the operator to click rather than type. */
  tags: readonly string[];
  members: readonly FleetComposerMember[];
  preview: FleetComposerPreview;
  /** True while a release is in flight: the button waits for it. */
  submitting: boolean;
  /** What the submit button says — the phase the release is in. */
  submitLabel: string;
  /** What the release said when it refused to start, if it did. */
  error: string | null;
  onSubmit: () => void;
  onClose: () => void;
  width: number;
  onWidthChange: (width: number) => void;
}

const labelClass = 'block text-[11px] font-medium text-muted-foreground';

const MIN_WIDTH = 320;
const MAX_WIDTH = 720;

type DrawerTab = 'target' | 'step' | 'preview';

export function FleetComposerDrawer({
  draft,
  onChange,
  groups,
  clusters,
  tags,
  members,
  preview,
  submitting,
  submitLabel,
  error,
  onSubmit,
  onClose,
  width,
  onWidthChange,
}: FleetComposerDrawerProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<DrawerTab>('target');
  const dragging = useRef(false);

  const startResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    const startX = event.clientX;
    const startWidth = width;
    const move = (moveEvent: PointerEvent): void => {
      if (!dragging.current) return;
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth - (moveEvent.clientX - startX)));
      onWidthChange(next);
    };
    const stop = (): void => {
      dragging.current = false;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  }, [onWidthChange, width]);

  const tabButton = (id: DrawerTab, label: string): React.ReactElement => (
    <button
      key={id}
      type="button"
      data-testid={`fleet-drawer-tab-${id}`}
      aria-pressed={tab === id}
      onClick={() => setTab(id)}
      className={`cursor-pointer rounded px-2 py-1 text-[11px] ${
        tab === id ? 'bg-foreground/10 font-medium text-foreground' : 'text-muted-foreground hover:bg-muted/60'
      }`}
    >
      {label}
    </button>
  );

  return (
    <aside
      className="flex h-full min-h-0 shrink-0 flex-col border-l border-border/60 bg-background"
      style={{ width: `${width}px` }}
      data-testid="fleet-drawer"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        onPointerDown={startResize}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize"
        data-testid="fleet-drawer-resize"
      />

      <div className="flex items-center gap-1 border-b border-border/60 px-3 py-2">
        {tabButton('target', t('vault.fleet.drawer.target'))}
        {tabButton('step', t('vault.fleet.drawer.step'))}
        {tabButton('preview', t('vault.fleet.drawer.preview'))}
        <div className="flex-1" />
        <Button
          size="sm"
          variant="ghost"
          className="h-6 w-6 p-0"
          onClick={onClose}
          aria-label={t('vault.fleet.drawer.close')}
          data-testid="fleet-drawer-close"
        >
          <X size={13} />
        </Button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {tab === 'target' ? (
          <>
            <div>
              <label className={labelClass} htmlFor="fleet-goal">{t('vault.fleet.goalLabel')}</label>
              <Input
                id="fleet-goal"
                className="mt-1 h-8 text-xs"
                value={draft.goal}
                onChange={event => onChange({ goal: event.target.value })}
                placeholder={t('vault.fleet.goalPlaceholder')}
              />
            </div>

            <FleetTargetBuilder
              draft={draft}
              onChange={onChange}
              groups={groups}
              clusters={clusters}
              tags={tags}
              members={members}
            />
          </>
        ) : null}

        {tab === 'step' ? (
          <FleetPipelineEditor
            steps={draft.steps}
            onChange={steps => onChange({ steps })}
            members={members}
          />
        ) : null}

        {tab === 'preview' ? (
          <div className="space-y-2 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              {t('vault.fleet.previewTitle')}
            </div>
            {preview.ok ? (
              <ul className="space-y-0.5 text-[11px] leading-4 text-foreground" data-testid="fleet-preview">
                {(preview.lines ?? []).map((line, index) => (
                  <li key={`${line}:${index}`}>{line}</li>
                ))}
              </ul>
            ) : (
              <ul className="space-y-0.5 text-[11px] text-red-600" data-testid="fleet-draft-errors">
                {preview.errors.map((message, index) => (
                  <li key={`${message}:${index}`}>{message}</li>
                ))}
              </ul>
            )}
            {error ? (
              <p className="text-[11px] text-red-600" data-testid="fleet-rollout-error">
                {error}
              </p>
            ) : null}
            <p className="text-[10px] leading-4 text-muted-foreground">
              {t('vault.fleet.approvalHint')}
            </p>
            <Button
              size="sm"
              className="w-full"
              disabled={submitting || !preview.ok}
              onClick={onSubmit}
              data-testid="fleet-submit"
            >
              {submitLabel}
            </Button>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

export default FleetComposerDrawer;
