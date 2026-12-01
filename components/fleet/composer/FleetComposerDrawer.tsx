/**
 * The composer drawer.
 *
 * The drawer is where a rollout is composed, and it is a drawer rather than a
 * column because a pipeline does not fit in 380px and because the canvas is
 * worth the whole window when nothing is being composed. It holds three
 * tabs: the target, the step, and the frozen plan the two of them make.
 *
 * The drawer owns no state of its own beyond which tab is open: the values
 * belong to the panel, which is also what submits them.
 */

import React, { useCallback, useRef, useState } from 'react';
import { X } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import type { RolloutFailurePolicy } from '../../../infrastructure/ai/harness/policy/planStore';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';

export type FleetGateKind = 'none' | 'exit-code' | 'command' | 'ask';

export interface FleetComposerDraft {
  goal: string;
  group: string;
  command: string;
  strategy: 'all' | 'batch';
  batchSize: number;
  canaryHostIds: string[];
  gateKind: FleetGateKind;
  gateCommand: string;
  onFailure: RolloutFailurePolicy;
}

export interface FleetComposerMember {
  hostId: string;
  label: string;
  hostname: string;
}

export interface FleetComposerPreview {
  ok: boolean;
  summary?: string;
  errors: readonly string[];
}

export interface FleetComposerDrawerProps {
  draft: FleetComposerDraft;
  onChange: (patch: Partial<FleetComposerDraft>) => void;
  groups: readonly string[];
  members: readonly FleetComposerMember[];
  preview: FleetComposerPreview;
  submitting: boolean;
  handoffError: string | null;
  onSubmit: () => void;
  onClose: () => void;
  width: number;
  onWidthChange: (width: number) => void;
}

const inputClass =
  'w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-xs text-foreground '
  + 'placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring '
  + 'disabled:pointer-events-none disabled:opacity-50';

const labelClass = 'block text-[11px] font-medium text-muted-foreground';

const MIN_WIDTH = 320;
const MAX_WIDTH = 720;

type DrawerTab = 'target' | 'step' | 'preview';

export function FleetComposerDrawer({
  draft,
  onChange,
  groups,
  members,
  preview,
  submitting,
  handoffError,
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

  const batching = draft.strategy === 'batch';

  const toggleCanary = (hostId: string): void => {
    const current = draft.canaryHostIds;
    onChange({
      canaryHostIds: current.includes(hostId)
        ? current.filter(candidate => candidate !== hostId)
        : [...current, hostId],
    });
  };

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

            <div>
              <label className={labelClass} htmlFor="fleet-target-group">{t('vault.fleet.targetGroupLabel')}</label>
              <select
                id="fleet-target-group"
                className={`${inputClass} mt-1`}
                value={draft.group}
                onChange={event => onChange({ group: event.target.value, canaryHostIds: [] })}
                data-testid="fleet-target-group"
              >
                <option value="">{t('vault.fleet.targetGroupNone')}</option>
                {groups.map(path => (
                  <option key={path} value={path}>{path}</option>
                ))}
              </select>
            </div>

            <div className="space-y-1 rounded-md border border-border/60 p-2">
              <div className="text-[11px] text-muted-foreground">
                {t('vault.fleet.members', { count: String(members.length) })}
              </div>
              {members.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">{t('vault.fleet.emptyGroup')}</p>
              ) : null}
              {members.map(member => (
                <div
                  key={member.hostId}
                  data-testid="fleet-target-member"
                  className="flex items-center gap-2 rounded px-1 py-0.5 text-[11px]"
                >
                  <span className="min-w-0 flex-1 truncate">{member.label}</span>
                  <span className="shrink-0 truncate font-mono text-[10px] text-muted-foreground">
                    {member.hostname}
                  </span>
                </div>
              ))}
            </div>
          </>
        ) : null}

        {tab === 'step' ? (
          <>
            <div>
              <label className={labelClass} htmlFor="fleet-command">
                {t('vault.fleet.commandLabel')}
              </label>
              <textarea
                id="fleet-command"
                className={`${inputClass} mt-1 min-h-[64px] font-mono text-[11px]`}
                value={draft.command}
                onChange={event => onChange({ command: event.target.value })}
                placeholder="apt-get install -y nginx=1.25.*"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className={labelClass} htmlFor="fleet-strategy">
                  {t('vault.fleet.strategyLabel')}
                </label>
                <select
                  id="fleet-strategy"
                  className={`${inputClass} mt-1`}
                  value={draft.strategy}
                  onChange={event => onChange({ strategy: event.target.value as 'all' | 'batch' })}
                >
                  <option value="batch">{t('vault.fleet.strategy.batch')}</option>
                  <option value="all">{t('vault.fleet.strategy.all')}</option>
                </select>
              </div>
              <div>
                <label className={labelClass} htmlFor="fleet-on-failure">
                  {t('vault.fleet.onFailureLabel')}
                </label>
                <select
                  id="fleet-on-failure"
                  className={`${inputClass} mt-1`}
                  value={draft.onFailure}
                  onChange={event => onChange({ onFailure: event.target.value as RolloutFailurePolicy })}
                >
                  <option value="pause">{t('vault.fleet.onFailure.pause')}</option>
                  <option value="rollback">{t('vault.fleet.onFailure.rollback')}</option>
                  <option value="continue">{t('vault.fleet.onFailure.continue')}</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className={labelClass} htmlFor="fleet-batch-size">
                  {t('vault.fleet.batchSizeLabel')}
                </label>
                <Input
                  id="fleet-batch-size"
                  type="number"
                  min={1}
                  className="mt-1 h-8 text-xs"
                  value={draft.batchSize}
                  disabled={!batching}
                  onChange={event => onChange({ batchSize: Number(event.target.value) })}
                />
              </div>
              <div>
                <label className={labelClass} htmlFor="fleet-gate">
                  {t('vault.fleet.gateLabel')}
                </label>
                <select
                  id="fleet-gate"
                  className={`${inputClass} mt-1`}
                  value={draft.gateKind}
                  disabled={!batching}
                  onChange={event => onChange({ gateKind: event.target.value as FleetGateKind })}
                >
                  <option value="none">{t('vault.fleet.gate.none')}</option>
                  <option value="exit-code">{t('vault.fleet.gate.exit-code')}</option>
                  <option value="command">{t('vault.fleet.gate.command')}</option>
                  <option value="ask">{t('vault.fleet.gate.ask')}</option>
                </select>
              </div>
            </div>

            {draft.gateKind === 'command' && batching ? (
              <div>
                <label className={labelClass} htmlFor="fleet-gate-command">
                  {t('vault.fleet.gateCommandLabel')}
                </label>
                <Input
                  id="fleet-gate-command"
                  className="mt-1 h-8 font-mono text-[11px]"
                  value={draft.gateCommand}
                  onChange={event => onChange({ gateCommand: event.target.value })}
                  placeholder="curl -sf localhost/health"
                />
              </div>
            ) : null}

            {!batching ? (
              <p className="text-[10px] leading-4 text-amber-600" data-testid="fleet-all-hint">
                {t('vault.fleet.allStrategyHint')}
              </p>
            ) : null}

            {/* The canary list stays on screen when the strategy ignores it:
                a field that disappears reads as a field that was never there,
                and the hint above says why it is greyed out. */}
            <div className="space-y-1 rounded-md border border-border/60 p-2">
              <div className="text-[11px] text-muted-foreground">
                {t('vault.fleet.canaryTitle')}
              </div>
              {members.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">{t('vault.fleet.emptyGroup')}</p>
              ) : null}
              {members.map(member => (
                <label
                  key={member.hostId}
                  data-testid="fleet-canary"
                  className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-[11px] hover:bg-muted/40"
                >
                  <input
                    type="checkbox"
                    className="shrink-0"
                    disabled={!batching}
                    checked={draft.canaryHostIds.includes(member.hostId)}
                    onChange={() => toggleCanary(member.hostId)}
                    aria-label={t('vault.fleet.canaryAria', { label: member.label })}
                  />
                  <span className="min-w-0 flex-1 truncate">{member.label}</span>
                </label>
              ))}
              <p className="pt-1 text-[10px] leading-4 text-muted-foreground">
                {t('vault.fleet.canaryHint')}
              </p>
            </div>
          </>
        ) : null}

        {tab === 'preview' ? (
          <div className="space-y-2 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              {t('vault.fleet.previewTitle')}
            </div>
            {preview.ok ? (
              <p className="text-[11px] leading-4 text-foreground" data-testid="fleet-preview">
                {preview.summary}
              </p>
            ) : (
              <ul className="space-y-0.5 text-[11px] text-red-600" data-testid="fleet-draft-errors">
                {preview.errors.map((message, index) => (
                  <li key={`${message}:${index}`}>{message}</li>
                ))}
              </ul>
            )}
            {handoffError ? (
              <p className="text-[11px] text-red-600" data-testid="fleet-handoff-error">
                {handoffError}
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
              {submitting ? t('vault.fleet.submitting') : t('vault.fleet.submit')}
            </Button>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

export default FleetComposerDrawer;
