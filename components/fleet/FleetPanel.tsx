/**
 * The fleet panel: pick a group, compose a rollout, read the history.
 *
 * The panel never executes anything and never grows its own approval step. It
 * hands the composed draft to the Huntian chat through `fleetRolloutBridge`;
 * the chat writes it into the plan store exactly as `plan_propose` would and
 * asks the model to raise it with `plan_resume`. So a rollout composed here is
 * approved on the same `PlanApprovalCard`, granted by the same permission
 * engine and walked by the same scheduler as one the model composed in chat —
 * the only difference is who wrote the plan.
 *
 * What the panel does own is the reading side: the group tree, the members with
 * their last outcome, and the rollout history. All three come from stores the
 * registry already publishes, so this section re-renders on rollout transitions
 * without polling and without the App vault bag knowing about them.
 *
 * The one thing it writes is cluster membership, and only through the vault's
 * own door: dragging a machine onto a group in the topology asks first, then
 * calls the same `moveHostsToGroup` the host tree uses. Nothing here writes a
 * host object itself, so managed-source semantics cannot drift between the two
 * surfaces.
 */

import React, { Suspense, lazy, useCallback, useMemo, useState } from 'react';
import { Download, Network, Radar, Server } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { submitFleetRolloutDraft } from '../../application/fleetRolloutBridge';
import { useFleetRuns } from '../../application/state/fleetRunsStore';
import { releaseTopologyPositions } from '../../application/state/fleetTopologyStore';
import {
  buildFleetRolloutPlan,
  type FleetRolloutDraft,
  type FleetRolloutDraftError,
} from '../../application/state/fleetRolloutDraft';
import { buildFleetTopology, topologyHostId } from '../../domain/fleetTopology';
import { applyGroupDefaults, resolveGroupDefaults } from '../../domain/groupConfig';
import { buildHostGroupTree, collectGroupTreePaths } from '../../domain/hostGroupTree';
import { dispatchVaultHostGroupMove } from '../../domain/vaultHostDrag';
import { buildFleetTargets } from '../../infrastructure/ai/harness/fleet/targetRegistry';
import { describeRollout } from '../../infrastructure/ai/harness/orchestration/rollout';
import { getGlobalAuditLog } from '../../infrastructure/ai/harness/policy/auditLog';
import type { RolloutFailurePolicy } from '../../infrastructure/ai/harness/policy/planStore';
import type { GroupConfig, Host, ProxyProfile } from '../../types';
import { VaultPageHeader, vaultSectionTitleClass } from '../vault/VaultPageHeader';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Input } from '../ui/input';
import { LazyLoadBoundary } from '../ui/lazy-load-boundary';
import { lastOutcomeFor, STATUS_TONE } from './fleetStatusTone';
import type { PendingGroupMove } from './topology/dropTarget';

/** The canvas pulls in React Flow and ELK, so it is its own chunk. */
const FleetTopologyCanvas = lazy(() => import('./topology/FleetTopologyCanvas'));

const inputClass =
  'w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-xs text-foreground '
  + 'placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring '
  + 'disabled:pointer-events-none disabled:opacity-50';

const labelClass = 'block text-[11px] font-medium text-muted-foreground';

type GateKind = 'none' | 'exit-code' | 'command' | 'ask';

export interface FleetPanelProps {
  hosts: Host[];
  customGroups: string[];
  groupConfigs: GroupConfig[];
  /** Needed to turn a host's `proxyProfileId` into an egress the topology can draw. */
  proxyProfiles?: ProxyProfile[];
  /** False while the section is retained but hidden: drops the store subscription. */
  isActive: boolean;
  /**
   * The vault's own group-move door, the one the host tree drags into. Without
   * them the topology is read-only and dragging a machine onto a container only
   * tidies the picture.
   */
  moveHostToGroup?: (hostId: string, groupPath: string | null) => void;
  moveHostsToGroup?: (hostIds: ReadonlySet<string>, groupPath: string | null) => void;
  onNotify?: (message: string, tone?: 'info' | 'error') => void;
}

function DraftErrorList({ errors }: { errors: readonly FleetRolloutDraftError[] }) {
  const { t } = useI18n();
  return (
    <ul className="space-y-0.5 text-[11px] text-red-600" data-testid="fleet-draft-errors">
      {errors.map((error, index) => (
        <li key={`${error.code}:${index}`}>
          {t(`vault.fleet.error.${error.code}`)}
          {error.code === 'rollout-invalid' ? ` — ${error.detail}` : ''}
        </li>
      ))}
    </ul>
  );
}

export function FleetPanel({
  hosts,
  customGroups,
  groupConfigs,
  proxyProfiles,
  isActive,
  moveHostToGroup,
  moveHostsToGroup,
  onNotify,
}: FleetPanelProps) {
  const { t } = useI18n();
  const { runs } = useFleetRuns({ enabled: isActive });

  const [group, setGroup] = useState('');
  const [goal, setGoal] = useState('');
  const [command, setCommand] = useState('');
  const [strategy, setStrategy] = useState<'all' | 'batch'>('batch');
  const [batchSize, setBatchSize] = useState(2);
  const [canaryHostIds, setCanaryHostIds] = useState<string[]>([]);
  const [gateKind, setGateKind] = useState<GateKind>('none');
  const [gateCommand, setGateCommand] = useState('');
  const [onFailure, setOnFailure] = useState<RolloutFailurePolicy>('pause');
  const [submitting, setSubmitting] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);

  const groupPaths = useMemo(() => {
    const { groupTree } = buildHostGroupTree(hosts, customGroups, groupConfigs);
    return collectGroupTreePaths(groupTree);
  }, [hosts, customGroups, groupConfigs]);

  // The same inheritance the host tree applies, so a proxy set on a group shows
  // up as an egress here rather than only on machines that override it.
  const topology = useMemo(() => buildFleetTopology({
    hosts,
    customGroups,
    groupConfigs,
    ...(proxyProfiles ? { proxyProfiles } : {}),
    // An ungrouped machine has no ancestor chain to walk, and `resolveGroupDefaults`
    // splits the path it is given -- the same guard every other caller has.
    resolveEffectiveHost: host => applyGroupDefaults(
      host,
      host.group ? resolveGroupDefaults(host.group, groupConfigs) : {},
    ),
  }), [hosts, customGroups, groupConfigs, proxyProfiles]);

  const statusFor = useCallback(
    (hostId: string) => lastOutcomeFor(runs, hostId),
    [runs],
  );

  // A drop inside a group container is a real change to `host.group`, so it is
  // held here until the operator confirms it. The canvas has already undone the
  // drawing, so cancelling leaves nothing behind.
  const [pendingMove, setPendingMove] = useState<PendingGroupMove | null>(null);
  const canMoveHosts = Boolean(moveHostsToGroup) || Boolean(moveHostToGroup);

  const handleConfirmMove = useCallback(() => {
    const move = pendingMove;
    setPendingMove(null);
    if (!move) return;
    const moved = dispatchVaultHostGroupMove({
      hostIds: move.hostIds,
      groupPath: move.groupPath,
      ...(moveHostToGroup ? { moveHostToGroup } : {}),
      ...(moveHostsToGroup ? { moveHostsToGroup } : {}),
    });
    // `moveHostsToGroup` reports its own success toast; a refusal has no voice.
    if (!moved) {
      onNotify?.(t('vault.fleet.topology.moveFailed'), 'error');
      return;
    }
    // The machines are about to be re-parented, and a hand placement is stored
    // relative to the container it was made in, so let the next layout seat
    // them with their new group rather than at a stale offset.
    releaseTopologyPositions(move.hostIds.map(topologyHostId));
  }, [pendingMove, moveHostToGroup, moveHostsToGroup, onNotify, t]);

  const moveMessage = pendingMove
    ? (pendingMove.hostIds.length === 1
      ? t('vault.fleet.topology.moveOne', {
        label: pendingMove.labels[0],
        group: pendingMove.groupPath,
      })
      : t('vault.fleet.topology.moveMany', {
        count: pendingMove.hostIds.length,
        group: pendingMove.groupPath,
      }))
    : '';

  // The same resolver the agent's `fleet.targets.resolve` uses, on the same
  // vault hosts: what the composer previews is what the plan will freeze.
  const targets = useMemo(() => buildFleetTargets(hosts, group), [hosts, group]);

  const draft: FleetRolloutDraft = useMemo(() => ({
    goal,
    group,
    command,
    strategy,
    ...(strategy === 'batch' ? { batchSize } : {}),
    ...(strategy === 'batch' && canaryHostIds.length > 0 ? { canaryHostIds } : {}),
    ...(strategy === 'batch' && gateKind !== 'none'
      ? {
        healthCheck: gateKind === 'command'
          ? { kind: 'command' as const, command: gateCommand }
          : { kind: gateKind },
      }
      : {}),
    onFailure,
  }), [goal, group, command, strategy, batchSize, canaryHostIds, gateKind, gateCommand, onFailure]);

  // Built on every keystroke rather than only on submit, so the composer shows
  // the harness's own verdict — the same validation `plan_propose` runs.
  const preview = useMemo(
    () => buildFleetRolloutPlan(draft, { chatSessionId: 'preview', targets }),
    [draft, targets],
  );
  const summary = preview.ok
    ? describeRollout(
      preview.plan.steps[0].hosts,
      preview.plan.steps[0].rollout,
      hostId => targets.find(target => target.hostId === hostId)?.label ?? hostId,
    )
    : undefined;

  const toggleCanary = (hostId: string): void => {
    setCanaryHostIds(current => (
      current.includes(hostId)
        ? current.filter(candidate => candidate !== hostId)
        : [...current, hostId]
    ));
  };

  // The two buttons on the topology toolbar. The canvas reports a selection
  // rather than binding it live, so nothing here can overwrite a canary list the
  // operator ticked by hand when they click empty canvas by accident.
  const applySelectionAsTarget = (groupPath: string): void => {
    // A new target invalidates the canaries picked for the old one, which is
    // what clicking a group in the list above already does.
    setGroup(groupPath);
    setCanaryHostIds([]);
  };

  const applySelectionAsCanaries = (hostIds: string[]): void => {
    // A canary only exists in the batched strategy, so applying one switches to
    // it rather than writing state nothing will read.
    setStrategy('batch');
    setCanaryHostIds(hostIds);
  };

  const handleSubmit = async (): Promise<void> => {
    setHandoffError(null);
    setSubmitting(true);
    try {
      const result = await submitFleetRolloutDraft(draft);
      if ('reason' in result) {
        const detail = result.errors?.length
          ? result.errors.map(error => t(`vault.fleet.error.${error.code}`)).join(' ')
          : '';
        setHandoffError(detail || t(`vault.fleet.handoff.${result.reason}`));
        return;
      }
      onNotify?.(t('vault.fleet.sentToAgent'), 'info');
    } finally {
      setSubmitting(false);
    }
  };

  const handleExport = async (chatSessionId: string): Promise<void> => {
    setExporting(chatSessionId);
    try {
      const result = await getGlobalAuditLog()?.exportAudit(chatSessionId);
      onNotify?.(
        result?.ok
          ? t('vault.fleet.auditExported', { count: String(result.recordCount ?? 0) })
          : t('vault.fleet.auditExportFailed'),
        result?.ok ? 'info' : 'error',
      );
    } finally {
      setExporting(null);
    }
  };

  const batching = strategy === 'batch';

  return (
    <div className="flex h-full min-h-0 flex-col">
      <VaultPageHeader dataSection="fleet">
        <Radar size={16} className="shrink-0 text-blue-500" />
        <span className={vaultSectionTitleClass}>{t('vault.fleet.title')}</span>
      </VaultPageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          {/* Groups and their members */}
          <section className="space-y-2" data-testid="fleet-groups">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('vault.fleet.groupsTitle')}
            </h2>
            <div className="max-h-64 space-y-0.5 overflow-y-auto rounded-md border border-border/60 p-1">
              {groupPaths.length === 0 ? (
                <p className="px-2 py-1.5 text-[11px] text-muted-foreground">
                  {t('vault.fleet.noGroups')}
                </p>
              ) : null}
              {groupPaths.map(path => (
                <button
                  key={path}
                  type="button"
                  data-testid="fleet-group"
                  onClick={() => {
                    setGroup(current => (current === path ? '' : path));
                    setCanaryHostIds([]);
                  }}
                  className={`flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-[11px] transition-colors hover:bg-muted/60 ${
                    group === path ? 'bg-foreground/10 font-medium text-foreground' : 'text-muted-foreground'
                  }`}
                  style={{ paddingLeft: `${8 + (path.split('/').length - 1) * 12}px` }}
                >
                  <Server size={12} className="shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{path}</span>
                </button>
              ))}
            </div>

            {group ? (
              <div className="space-y-1 rounded-md border border-border/60 p-2">
                <div className="text-[11px] text-muted-foreground">
                  {t('vault.fleet.members', { count: String(targets.length) })}
                </div>
                {targets.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground">{t('vault.fleet.emptyGroup')}</p>
                ) : null}
                {targets.map(target => {
                  const outcome = lastOutcomeFor(runs, target.hostId);
                  return (
                    <label
                      key={target.hostId}
                      data-testid="fleet-member"
                      className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-[11px] hover:bg-muted/40"
                    >
                      <input
                        type="checkbox"
                        className="shrink-0"
                        disabled={!batching}
                        checked={canaryHostIds.includes(target.hostId)}
                        onChange={() => toggleCanary(target.hostId)}
                        aria-label={t('vault.fleet.canaryAria', { label: target.label })}
                      />
                      <span className="min-w-0 flex-1 truncate">{target.label}</span>
                      <span className="shrink-0 truncate font-mono text-[10px] text-muted-foreground">
                        {target.hostname}
                      </span>
                      {outcome ? (
                        <span className={`shrink-0 text-[10px] ${STATUS_TONE[outcome]}`}>
                          {t(`vault.fleet.status.${outcome}`)}
                        </span>
                      ) : null}
                    </label>
                  );
                })}
                <p className="pt-1 text-[10px] leading-4 text-muted-foreground">
                  {t('vault.fleet.canaryHint')}
                </p>
              </div>
            ) : null}
          </section>

          {/* The composer */}
          <section className="space-y-3" data-testid="fleet-composer">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('vault.fleet.composerTitle')}
            </h2>

            <div>
              <label className={labelClass} htmlFor="fleet-goal">{t('vault.fleet.goalLabel')}</label>
              <Input
                id="fleet-goal"
                className="mt-1 h-8 text-xs"
                value={goal}
                onChange={event => setGoal(event.target.value)}
                placeholder={t('vault.fleet.goalPlaceholder')}
              />
            </div>

            <div>
              <label className={labelClass} htmlFor="fleet-command">
                {t('vault.fleet.commandLabel')}
              </label>
              <textarea
                id="fleet-command"
                className={`${inputClass} mt-1 min-h-[64px] font-mono text-[11px]`}
                value={command}
                onChange={event => setCommand(event.target.value)}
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
                  value={strategy}
                  onChange={event => setStrategy(event.target.value as 'all' | 'batch')}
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
                  value={onFailure}
                  onChange={event => setOnFailure(event.target.value as RolloutFailurePolicy)}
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
                  value={batchSize}
                  disabled={!batching}
                  onChange={event => setBatchSize(Number(event.target.value))}
                />
              </div>
              <div>
                <label className={labelClass} htmlFor="fleet-gate">
                  {t('vault.fleet.gateLabel')}
                </label>
                <select
                  id="fleet-gate"
                  className={`${inputClass} mt-1`}
                  value={gateKind}
                  disabled={!batching}
                  onChange={event => setGateKind(event.target.value as GateKind)}
                >
                  <option value="none">{t('vault.fleet.gate.none')}</option>
                  <option value="exit-code">{t('vault.fleet.gate.exit-code')}</option>
                  <option value="command">{t('vault.fleet.gate.command')}</option>
                  <option value="ask">{t('vault.fleet.gate.ask')}</option>
                </select>
              </div>
            </div>

            {gateKind === 'command' && batching ? (
              <div>
                <label className={labelClass} htmlFor="fleet-gate-command">
                  {t('vault.fleet.gateCommandLabel')}
                </label>
                <Input
                  id="fleet-gate-command"
                  className="mt-1 h-8 font-mono text-[11px]"
                  value={gateCommand}
                  onChange={event => setGateCommand(event.target.value)}
                  placeholder="curl -sf localhost/health"
                />
              </div>
            ) : null}

            {/* 'all' is one batch: a batch size, a canary and a between-batch gate
                have nothing to act on, so the fields are disabled rather than
                silently dropped from the frozen plan. */}
            {!batching ? (
              <p className="text-[10px] leading-4 text-amber-600" data-testid="fleet-all-hint">
                {t('vault.fleet.allStrategyHint')}
              </p>
            ) : null}

            <div className="space-y-2 rounded-md border border-border/60 bg-muted/20 p-2">
              <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t('vault.fleet.previewTitle')}
              </div>
              {'errors' in preview ? (
                <DraftErrorList errors={preview.errors} />
              ) : (
                <p className="text-[11px] leading-4 text-foreground" data-testid="fleet-preview">
                  {summary}
                </p>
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
                onClick={() => { void handleSubmit(); }}
                data-testid="fleet-submit"
              >
                {submitting ? t('vault.fleet.submitting') : t('vault.fleet.submit')}
              </Button>
            </div>
          </section>
        </div>

        {/* The cluster, drawn from the vault rather than described by a dropdown */}
        <section className="mt-4 space-y-2" data-testid="fleet-topology">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <Network size={13} className="shrink-0" />
            {t('vault.fleet.topology.title')}
          </h2>
          <Suspense
            fallback={
              <div className="flex h-[420px] items-center justify-center rounded-md border border-border/60 text-xs text-muted-foreground">
                {t('vault.fleet.topology.loading')}
              </div>
            }
          >
            <LazyLoadBoundary name={t('vault.fleet.topology.title')}>
              <FleetTopologyCanvas
                topology={topology}
                statusFor={statusFor}
                onUseSelectionAsTarget={applySelectionAsTarget}
                onUseSelectionAsCanaries={applySelectionAsCanaries}
                {...(canMoveHosts ? { onPlanGroupMove: setPendingMove } : {})}
              />
            </LazyLoadBoundary>
          </Suspense>
        </section>

        {/* History */}
        <section className="mt-4 space-y-2" data-testid="fleet-history">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t('vault.fleet.historyTitle')}
          </h2>
          {runs.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">{t('vault.fleet.noRuns')}</p>
          ) : null}
          {runs.map(run => {
            const succeeded = run.hosts.filter(host => host.status === 'succeeded').length;
            const failed = run.hosts.filter(host => (
              host.status === 'failed' || host.status === 'error'
              || host.status === 'unreachable' || host.status === 'denied'
            )).length;
            return (
              <div
                key={run.runId}
                data-testid="fleet-run"
                className="space-y-1.5 rounded-md border border-border/60 p-2"
              >
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-xs font-medium" title={run.title}>
                    {run.title}
                  </span>
                  <span className="shrink-0 rounded bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    {t(`vault.fleet.phase.${run.phase}`)}
                  </span>
                  {run.chatSessionId ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 shrink-0 gap-1 px-1.5 text-[10px]"
                      disabled={exporting === run.chatSessionId}
                      onClick={() => { void handleExport(run.chatSessionId!); }}
                      data-testid="fleet-export-audit"
                    >
                      <Download size={11} />
                      {t('vault.fleet.exportAudit')}
                    </Button>
                  ) : null}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {t('vault.fleet.runSummary', {
                    ok: String(succeeded),
                    failed: String(failed),
                    total: String(run.hosts.length),
                  })}
                  {run.groupPath ? ` · ${run.groupPath}` : ''}
                </div>
                <div className="flex flex-wrap gap-1">
                  {run.hosts.map(host => (
                    <span
                      key={`${host.hostId}:${host.stepId ?? ''}`}
                      className={`rounded border border-border/40 px-1.5 py-0.5 text-[10px] ${STATUS_TONE[host.status]}`}
                      title={host.reason ?? host.hostname ?? host.label}
                    >
                      {host.label}
                    </span>
                  ))}
                </div>
                {run.gates.length > 0 ? (
                  <div className="space-y-0.5">
                    {run.gates.map((gate, index) => (
                      <div
                        key={`${gate.batch}:${gate.kind}:${index}`}
                        className={`text-[10px] ${gate.passed ? 'text-green-600' : 'text-red-600'}`}
                      >
                        {t('vault.fleet.gateLine', {
                          batch: String(gate.batch),
                          kind: gate.kind,
                          verdict: t(gate.passed ? 'vault.fleet.gatePassed' : 'vault.fleet.gateFailed'),
                        })}
                        {gate.reason ? ` — ${gate.reason}` : ''}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </section>
      </div>

      <ConfirmDialog
        open={pendingMove !== null}
        title={t('vault.fleet.topology.moveTitle')}
        {...(moveMessage ? { message: moveMessage } : {})}
        confirmLabel={t('vault.fleet.topology.moveConfirm')}
        onOpenChange={open => {
          if (!open) setPendingMove(null);
        }}
        onConfirm={handleConfirmMove}
      />
    </div>
  );
}

export default FleetPanel;
