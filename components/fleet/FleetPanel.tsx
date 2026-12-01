/**
 * The fleet panel: the topology is the panel.
 *
 * v1.4.0 put a picture of the cluster below a two-column form. That made the
 * picture the smaller half of the page and the form the bigger one, which is
 * backwards: an operator composing a rollout is looking at *their machines* —
 * where they sit, which jump host reaches them, what happened to them last
 * time — and picks from that picture. So the topology fills the page, the
 * composer became a drawer beside it, and the group tree and the member list
 * retired: the tree survives as the scope picker, and the members as the
 * drawer's target box.
 *
 * The unit of isolation is the top-level group. The scope picker says which
 * environment is on screen, and everything the fleet *owns* — the canvas
 * layout, the rollout history — belongs to that environment alone. The
 * aggregate view is a read-only union: it shows every machine, and anything
 * written from it still lands in one environment's slot.
 *
 * The panel never executes anything and never grows its own approval step. It
 * hands the composed draft to the Huntian chat through `fleetRolloutBridge`;
 * the chat writes it into the plan store exactly as `plan_propose` would and
 * asks the model to raise it with `plan_resume`. So a rollout composed here is
 * approved on the same `PlanApprovalCard`, granted by the same permission
 * engine and walked by the same scheduler as one the model composed in chat —
 * the only difference is who wrote the plan.
 *
 * The one thing it writes to the vault is cluster membership, and only through
 * the vault's own door: dragging a machine onto a group in the topology asks
 * first, then calls the same `moveHostsToGroup` the host tree uses. Nothing
 * here writes a host object itself, so managed-source semantics cannot drift
 * between the two surfaces.
 */

import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { Radar } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { submitFleetRolloutDraft } from '../../application/fleetRolloutBridge';
import { selectRunsInScope, useFleetRuns } from '../../application/state/fleetRunsStore';
import {
  clearTopologyPositions,
  getFleetTopologyScope,
  releaseTopologyPositions,
  releaseTopologyPositionsInScope,
  setFleetTopologyScope,
} from '../../application/state/fleetTopologyStore';
import {
  buildFleetRolloutPlan,
  type FleetRolloutDraft,
} from '../../application/state/fleetRolloutDraft';
import { listClusters, resolveCluster } from '../../domain/fleetCluster';
import {
  fleetFilterOptions,
  groupPathsForHosts,
  hostTags,
  hostsMatchingFleetFilter,
  type FleetFilter,
} from '../../domain/fleetFilters';
import {
  collectScopePaths,
  hostScopePath,
  scopeContainsGroup,
  scopeView,
  topLevelGroupPath,
  type FleetScope,
} from '../../domain/fleetScope';
import { buildFleetTopology, topologyHostId } from '../../domain/fleetTopology';
import { applyGroupDefaults, resolveGroupDefaults } from '../../domain/groupConfig';
import { dispatchVaultHostGroupMove } from '../../domain/vaultHostDrag';
import { buildFleetTargets } from '../../infrastructure/ai/harness/fleet/targetRegistry';
import { describeRollout } from '../../infrastructure/ai/harness/orchestration/rollout';
import { getGlobalAuditLog } from '../../infrastructure/ai/harness/policy/auditLog';
import type { GroupConfig, Host, ProxyProfile } from '../../types';
import { VaultPageHeader, vaultSectionTitleClass } from '../vault/VaultPageHeader';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { LazyLoadBoundary } from '../ui/lazy-load-boundary';
import FleetFilterChips from './FleetFilterChips';
import FleetHistoryList from './FleetHistoryList';
import { type FleetScopeOption } from './FleetScopePicker';
import FleetStatusStrip from './FleetStatusStrip';
import FleetToolbar from './FleetToolbar';
import {
  FleetComposerDrawer,
  type FleetComposerDraft,
  type FleetComposerMember,
  type FleetComposerPreview,
} from './composer/FleetComposerDrawer';
import { lastOutcomeFor } from './fleetStatusTone';
import type { PendingGroupMove } from './topology/dropTarget';

/** The canvas pulls in React Flow and ELK, so it is its own chunk. */
const FleetTopologyCanvas = lazy(() => import('./topology/FleetTopologyCanvas'));

const DRAWER_WIDTH = 420;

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

const EMPTY_DRAFT: FleetComposerDraft = {
  goal: '',
  group: '',
  command: '',
  strategy: 'batch',
  batchSize: 2,
  canaryHostIds: [],
  gateKind: 'none',
  gateCommand: '',
  onFailure: 'pause',
};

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

  // The scope the operator was last in is the scope the panel opens in: the
  // fleet remembers which environment a person works in.
  const [scope, setScope] = useState<FleetScope>(() => getFleetTopologyScope());
  const [filter, setFilter] = useState<FleetFilter | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [drawerWidth, setDrawerWidth] = useState(DRAWER_WIDTH);
  const [draft, setDraft] = useState<FleetComposerDraft>(EMPTY_DRAFT);
  const [submitting, setSubmitting] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);

  // The store keeps one picture at a time, so the panel tells it which scope
  // is on screen. Changing it is a read, not a write: the other scopes'
  // pictures are left exactly as they were.
  useEffect(() => {
    setFleetTopologyScope(scope);
  }, [scope]);

  const scopeOptions = useMemo<FleetScopeOption[]>(() => {
    const counts = new Map<string, number>();
    for (const host of hosts) {
      const path = hostScopePath(host);
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
    const options: FleetScopeOption[] = [
      { scope: null, label: t('vault.fleet.scope.all'), hostCount: hosts.length },
    ];
    for (const path of collectScopePaths(hosts)) {
      options.push({
        scope: path,
        label: path || t('vault.fleet.scope.ungrouped'),
        hostCount: counts.get(path) ?? 0,
      });
    }
    return options;
  }, [hosts, t]);

  const scoped = useMemo(
    () => scopeView(hosts, customGroups, scope),
    [hosts, customGroups, scope],
  );

  const scopedGroupConfigs = useMemo(
    () => groupConfigs.filter(config => scope === null || scopeContainsGroup(scope, config.path)),
    [groupConfigs, scope],
  );

  // The groups on offer: the ones the scope holds, plus the groups above them,
  // because a person may well want to target the whole environment.
  const scopeGroupPaths = useMemo(() => {
    const paths = new Set(scoped.groupPaths);
    for (const path of groupPathsForHosts(scoped.hosts)) paths.add(path);
    return [...paths].sort((a, b) => a.localeCompare(b));
  }, [scoped]);

  const filterOptions = useMemo(
    () => fleetFilterOptions(scoped.hosts, scopeGroupPaths, scopedGroupConfigs),
    [scoped.hosts, scopeGroupPaths, scopedGroupConfigs],
  );

  const visibleHosts = useMemo(
    () => (filter ? hostsMatchingFleetFilter(scoped.hosts, filter, scopedGroupConfigs) : scoped.hosts),
    [scoped.hosts, filter, scopedGroupConfigs],
  );

  // A filter narrows the picture, and the containers around the machines that
  // are left are what makes the narrowed picture readable.
  const visibleGroups = useMemo(() => {
    if (!filter) return scopeGroupPaths;
    return groupPathsForHosts(visibleHosts);
  }, [filter, scopeGroupPaths, visibleHosts]);

  // The same inheritance the host tree applies, so a proxy set on a group shows
  // up as an egress here rather than only on machines that override it.
  const topology = useMemo(() => buildFleetTopology({
    hosts: visibleHosts,
    customGroups: visibleGroups,
    groupConfigs: scopedGroupConfigs,
    ...(proxyProfiles ? { proxyProfiles } : {}),
    // An ungrouped machine has no ancestor chain to walk, and `resolveGroupDefaults`
    // splits the path it is given -- the same guard every other caller has.
    resolveEffectiveHost: host => applyGroupDefaults(
      host,
      host.group ? resolveGroupDefaults(host.group, scopedGroupConfigs) : {},
    ),
  }), [visibleHosts, visibleGroups, scopedGroupConfigs, proxyProfiles]);

  const statusFor = useCallback(
    (hostId: string) => lastOutcomeFor(runs, hostId),
    [runs],
  );

  // A drop inside a group container is a real change to `host.group`, so it is
  // held here until the operator confirms it. The canvas has already undone the
  // drawing, so cancelling leaves nothing behind.
  const [pendingMove, setPendingMove] = useState<PendingGroupMove | null>(null);
  const canMoveHosts = Boolean(moveHostsToGroup) || Boolean(moveHostToGroup);

  const hostsById = useMemo(() => new Map(hosts.map(host => [host.id, host])), [hosts]);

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
    // them with their new group rather than at a stale offset. A machine can
    // leave one environment for another, so every scope it touches is let go.
    const nodeIds = move.hostIds.map(topologyHostId);
    releaseTopologyPositions(nodeIds);
    const touched = new Set<string>([topLevelGroupPath(move.groupPath)]);
    for (const hostId of move.hostIds) {
      const host = hostsById.get(hostId);
      if (host) touched.add(hostScopePath(host));
    }
    for (const path of touched) releaseTopologyPositionsInScope(path, nodeIds);
  }, [pendingMove, moveHostToGroup, moveHostsToGroup, onNotify, t, hostsById]);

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
  const targets = useMemo(() => buildFleetTargets(scoped.hosts, draft.group), [scoped.hosts, draft.group]);

  const members = useMemo<FleetComposerMember[]>(
    () => targets.map(target => ({
      hostId: target.hostId,
      label: target.label,
      hostname: target.hostname,
    })),
    [targets],
  );

  const rolloutDraft = useMemo<FleetRolloutDraft>(() => ({
    goal: draft.goal,
    group: draft.group,
    command: draft.command,
    strategy: draft.strategy,
    ...(draft.strategy === 'batch' ? { batchSize: draft.batchSize } : {}),
    ...(draft.strategy === 'batch' && draft.canaryHostIds.length > 0
      ? { canaryHostIds: draft.canaryHostIds }
      : {}),
    ...(draft.strategy === 'batch' && draft.gateKind !== 'none'
      ? {
        healthCheck: draft.gateKind === 'command'
          ? { kind: 'command' as const, command: draft.gateCommand }
          : { kind: draft.gateKind },
      }
      : {}),
    onFailure: draft.onFailure,
  }), [draft]);

  // Built on every keystroke rather than only on submit, so the composer shows
  // the harness's own verdict — the same validation `plan_propose` runs.
  const preview = useMemo<FleetComposerPreview>(() => {
    const result = buildFleetRolloutPlan(rolloutDraft, { chatSessionId: 'preview', targets });
    if (!result.ok) {
      return {
        ok: false,
        errors: result.errors.map(error => (
          `${t(`vault.fleet.error.${error.code}`)}`
          + (error.code === 'rollout-invalid' ? ` — ${error.detail}` : '')
        )),
      };
    }
    const step = result.plan.steps[0];
    const summary = describeRollout(
      step.hosts,
      step.rollout,
      hostId => targets.find(target => target.hostId === hostId)?.label ?? hostId,
    );
    return { ok: true, errors: [], ...(summary ? { summary } : {}) };
  }, [rolloutDraft, targets, t]);

  const scopedRuns = useMemo(() => selectRunsInScope(runs, scope), [runs, scope]);

  const liveRun = useMemo(() => {
    const live = scopedRuns.find(run => run.live);
    if (!live) return null;
    return {
      title: live.title,
      done: live.hosts.filter(host => host.status === 'succeeded').length,
      total: live.hosts.length,
    };
  }, [scopedRuns]);

  const clusterCount = useMemo(() => {
    let count = 0;
    for (const config of scopedGroupConfigs) {
      for (const cluster of listClusters(config)) {
        if (resolveCluster(cluster, config.path, scoped.hosts).hostIds.length > 0) count += 1;
      }
    }
    return count;
  }, [scopedGroupConfigs, scoped.hosts]);

  const tagCount = useMemo(() => {
    const tags = new Set<string>();
    for (const host of scoped.hosts) {
      for (const tag of hostTags(host, scopedGroupConfigs)) tags.add(tag);
    }
    return tags.size;
  }, [scoped.hosts, scopedGroupConfigs]);

  const handleScopeChange = useCallback((next: FleetScope) => {
    setScope(next);
    // A filter names a group of one environment; it means nothing in another.
    setFilter(null);
    setDraft(current => ({ ...current, group: '', canaryHostIds: [] }));
  }, []);

  const handleResetLayout = useCallback(() => {
    clearTopologyPositions();
  }, []);

  const updateDraft = useCallback((patch: Partial<FleetComposerDraft>) => {
    setDraft(current => ({ ...current, ...patch }));
  }, []);

  // The two buttons on the topology toolbar. The canvas reports a selection
  // rather than binding it live, so nothing here can overwrite a canary list the
  // operator ticked by hand when they click empty canvas by accident.
  const applySelectionAsTarget = useCallback((groupPath: string) => {
    // A new target invalidates the canaries picked for the old one.
    updateDraft({ group: groupPath, canaryHostIds: [] });
  }, [updateDraft]);

  const applySelectionAsCanaries = useCallback((hostIds: string[]) => {
    // A canary only exists in the batched strategy, so applying one switches to
    // it rather than writing state nothing will read.
    updateDraft({ strategy: 'batch', canaryHostIds: hostIds });
  }, [updateDraft]);

  const handleSubmit = async (): Promise<void> => {
    setHandoffError(null);
    setSubmitting(true);
    try {
      const result = await submitFleetRolloutDraft(rolloutDraft);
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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <VaultPageHeader dataSection="fleet">
        <Radar size={16} className="shrink-0 text-blue-500" />
        <span className={vaultSectionTitleClass}>{t('vault.fleet.title')}</span>
      </VaultPageHeader>

      <FleetToolbar
        scopeOptions={scopeOptions}
        scope={scope}
        onScopeChange={handleScopeChange}
        onResetLayout={handleResetLayout}
        onCompose={() => setComposeOpen(open => !open)}
        composeOpen={composeOpen}
      />

      <FleetFilterChips options={filterOptions} active={filter} onChange={setFilter} />

      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 flex-1 overflow-hidden p-3" data-testid="fleet-topology">
          <Suspense
            fallback={
              <div className="flex h-full min-h-[320px] items-center justify-center rounded-md border border-border/60 text-xs text-muted-foreground">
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
        </div>

        {composeOpen ? (
          <FleetComposerDrawer
            draft={draft}
            onChange={updateDraft}
            groups={scopeGroupPaths}
            members={members}
            preview={preview}
            submitting={submitting}
            handoffError={handoffError}
            onSubmit={() => { void handleSubmit(); }}
            onClose={() => setComposeOpen(false)}
            width={drawerWidth}
            onWidthChange={setDrawerWidth}
          />
        ) : null}
      </div>

      <FleetStatusStrip
        hostCount={scoped.hosts.length}
        clusterCount={clusterCount}
        tagCount={tagCount}
        liveRun={liveRun}
        historyOpen={historyOpen}
        onToggleHistory={() => setHistoryOpen(open => !open)}
      />

      {historyOpen ? (
        <div className="max-h-[40vh] shrink-0 overflow-y-auto border-t border-border/60 p-3">
          <FleetHistoryList runs={scopedRuns} exporting={exporting} onExport={handleExport} />
        </div>
      ) : null}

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
