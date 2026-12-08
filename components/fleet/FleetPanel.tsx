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
 * The panel approves and executes its own releases. It composes the plan,
 * raises the approval card itself — on the same `PlanApprovalCard` the chat
 * uses — and the answer is applied by the same `applyPlanAnswer`, which is
 * what issues the one-shot grants. The run then walks the same scheduler the
 * chat walks. So a rollout composed here is granted by the same permission
 * engine and audited in the same trail as one the model composed in chat; the
 * only difference is who raised the card.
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
import {
  cancelFleetPanelRollout,
  reapproveFleetPanelRollout,
  startFleetPanelRollout,
  useFleetPanelRollout,
  type FleetPanelGateLabels,
} from '../../application/state/fleetPlanController';
import { selectRunsInScope, useFleetRuns } from '../../application/state/fleetRunsStore';
import {
  answerArchitectureInteraction,
  skipArchitectureInteraction,
  useArchitectureRun,
} from '../../application/state/architectureRunController';
import {
  clearTopologyPositions,
  getFleetTopologyScope,
  releaseTopologyPositions,
  releaseTopologyPositionsInScope,
  setFleetTopologyScope,
} from '../../application/state/fleetTopologyStore';
import {
  buildFleetRolloutPlan,
  summarizeFleetStep,
  type FleetRolloutDraft,
  type FleetRolloutDraftError,
} from '../../application/state/fleetRolloutDraft';
import { listClusters, resolveCluster, withClusterHosts } from '../../domain/fleetCluster';
import { clusterRegions } from '../../domain/fleetClusterRegion';
import {
  newFleetStepDraft,
  withoutFleetCanaries,
  type FleetPipelineError,
  type FleetStepDraft,
} from '../../domain/fleetPipeline';
import {
  fleetFilterOptions,
  groupPathsForHosts,
  hostTags,
  hostsMatchingFleetFilter,
  type FleetFilter,
} from '../../domain/fleetFilters';
import {
  fleetSelectorOf,
  parseTagList,
  resolveSelector,
} from '../../domain/fleetSelector';
import {
  collectScopePaths,
  hostScopePath,
  scopeContainsGroup,
  scopeView,
  topLevelGroupPath,
  type FleetScope,
} from '../../domain/fleetScope';
import {
  buildFleetTopology,
  topologyHostId,
} from '../../domain/fleetTopology';
import { applyGroupDefaults, resolveGroupDefaults } from '../../domain/groupConfig';
import { dispatchVaultHostGroupMove } from '../../domain/vaultHostDrag';
import { buildFleetTargetsByIds } from '../../infrastructure/ai/harness/fleet/targetRegistry';
import { getGlobalAuditLog } from '../../infrastructure/ai/harness/policy/auditLog';
import type { RolloutGateRequest } from '../../infrastructure/ai/harness/orchestration/waveScheduler';
import type { GroupConfig, Host, ProxyProfile } from '../../types';
import { VaultPageHeader, vaultSectionTitleClass } from '../vault/VaultPageHeader';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { LazyLoadBoundary } from '../ui/lazy-load-boundary';
import FleetApprovalDialog from './FleetApprovalDialog';
import FleetFilterChips from './FleetFilterChips';
import FleetHistoryList from './FleetHistoryList';
import { type FleetScopeOption } from './FleetScopePicker';
import FleetStatusStrip from './FleetStatusStrip';
import FleetToolbar, { type FleetViewMode } from './FleetToolbar';
import FleetArchitectureArea from './architecture/FleetArchitectureArea';
import {
  FleetComposerDrawer,
  type FleetComposerDraft,
  type FleetComposerMember,
  type FleetComposerPatch,
  type FleetComposerPreview,
} from './composer/FleetComposerDrawer';
import { lastOutcomeFor } from './fleetStatusTone';
import type { PendingClusterMove, PendingGroupMove } from './topology/dropTarget';
import type { TopologyTarget } from './topology/selection';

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
  /**
   * The vault's own group-config door. Cluster membership lives on the group
   * config, so this is how a machine joins a cluster.
   */
  onUpdateGroupConfigs?: (configs: GroupConfig[]) => void;
  onNotify?: (message: string, tone?: 'info' | 'error') => void;
}

const EMPTY_DRAFT: FleetComposerDraft = {
  goal: '',
  targetKind: 'group',
  groupPath: '',
  clusterId: '',
  tagAll: '',
  tagAny: '',
  pickedHostIds: [],
  excludedHostIds: [],
  steps: [],
};

/**
 * A fresh draft, with one blank step to fill in.
 *
 * The step is created per draft rather than shared: its id is the operator's
 * handle on it, and two panels must not hand out the same one.
 */
function newComposerDraft(): FleetComposerDraft {
  return { ...EMPTY_DRAFT, steps: [newFleetStepDraft()] };
}

export function FleetPanel({
  hosts,
  customGroups,
  groupConfigs,
  proxyProfiles,
  isActive,
  moveHostToGroup,
  moveHostsToGroup,
  onUpdateGroupConfigs,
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
  const [draft, setDraft] = useState<FleetComposerDraft>(newComposerDraft);
  const [exporting, setExporting] = useState<string | null>(null);
  // The picture of the cluster, or the architecture that says what each of its
  // machines is for. They are two views of the same fleet, not two panels.
  const [mode, setMode] = useState<FleetViewMode>('topology');

  // The panel's own release: the phase it is in, the card the operator has to
  // answer, and what is left to approve if it stopped early.
  const rollout = useFleetPanelRollout();

  // The architecture run: the plan it composed, the card the operator has to
  // answer, and what was decided about each machine.
  const architecture = useArchitectureRun();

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

  // The clusters of the scope, resolved against the whole scope rather than
  // against the machines a filter happens to be showing: a membership is a fact
  // about the vault, and a narrowed picture still has to know it.
  const scopeClusters = useMemo(
    () => clusterRegions(scopedGroupConfigs, scoped.hosts),
    [scopedGroupConfigs, scoped.hosts],
  );

  // The same inheritance the host tree applies, so a proxy set on a group shows
  // up as an egress here rather than only on machines that override it.
  const topology = useMemo(() => buildFleetTopology({
    hosts: visibleHosts,
    customGroups: visibleGroups,
    groupConfigs: scopedGroupConfigs,
    clusters: scopeClusters,
    ...(proxyProfiles ? { proxyProfiles } : {}),
    // An ungrouped machine has no ancestor chain to walk, and `resolveGroupDefaults`
    // splits the path it is given -- the same guard every other caller has.
    resolveEffectiveHost: host => applyGroupDefaults(
      host,
      host.group ? resolveGroupDefaults(host.group, scopedGroupConfigs) : {},
    ),
  }), [visibleHosts, visibleGroups, scopedGroupConfigs, scopeClusters, proxyProfiles]);

  const statusFor = useCallback(
    (hostId: string) => lastOutcomeFor(runs, hostId),
    [runs],
  );

  // A drop inside a group container is a real change to `host.group`, so it is
  // held here until the operator confirms it. The canvas has already undone the
  // drawing, so cancelling leaves nothing behind.
  const [pendingMove, setPendingMove] = useState<PendingGroupMove | null>(null);
  // A drop inside a cluster container is a real change to that cluster's
  // membership, and it asks the same way.
  const [pendingClusterMove, setPendingClusterMove] = useState<PendingClusterMove | null>(null);
  const canMoveHosts = Boolean(moveHostsToGroup) || Boolean(moveHostToGroup);
  const canEditClusters = Boolean(onUpdateGroupConfigs);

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

  const handleConfirmClusterMove = useCallback(() => {
    const move = pendingClusterMove;
    setPendingClusterMove(null);
    if (!move || !onUpdateGroupConfigs) return;
    const region = scopeClusters.find(entry => entry.clusterId === move.clusterId);
    if (!region) {
      onNotify?.(t('vault.fleet.topology.clusterMissing'), 'error');
      return;
    }
    const config = groupConfigs.find(entry => entry.path === region.groupPath);
    if (!config) {
      onNotify?.(t('vault.fleet.topology.clusterMissing'), 'error');
      return;
    }
    // The membership is the cluster's own list plus the machines the gesture
    // added; `withClusterHosts` refuses a machine that is not in the group,
    // because a cluster is a subset of its group.
    const next = withClusterHosts(
      config,
      move.clusterId,
      [...region.hostIds, ...move.hostIds],
      hosts,
    );
    onUpdateGroupConfigs(groupConfigs.map(entry => (entry.path === config.path ? next : entry)));
    // The machines now sit in a different box, so their old placement is stale.
    releaseTopologyPositions(move.hostIds.map(topologyHostId));
  }, [pendingClusterMove, onUpdateGroupConfigs, scopeClusters, groupConfigs, hosts, onNotify, t]);

  const clusterMessage = pendingClusterMove
    ? (pendingClusterMove.hostIds.length === 1
      ? t('vault.fleet.topology.clusterMoveOne', {
        label: pendingClusterMove.labels[0],
        cluster: scopeClusters.find(entry => entry.clusterId === pendingClusterMove.clusterId)?.name
          ?? pendingClusterMove.clusterId,
      })
      : t('vault.fleet.topology.clusterMoveMany', {
        count: pendingClusterMove.hostIds.length,
        cluster: scopeClusters.find(entry => entry.clusterId === pendingClusterMove.clusterId)?.name
          ?? pendingClusterMove.clusterId,
      }))
    : '';

  // The rule the operator picked, and the machines it resolves to.
  //
  // The rule is resolved here, once, when the release is composed. What it
  // resolves to is what the plan freezes, so a group that gains a machine after
  // this moment cannot widen a release the operator has already seen.
  const selector = useMemo(() => fleetSelectorOf({
    kind: draft.targetKind,
    groupPath: draft.groupPath,
    clusterId: draft.clusterId,
    tagsAll: parseTagList(draft.tagAll),
    tagsAny: parseTagList(draft.tagAny),
    hostIds: draft.pickedHostIds,
    exceptHostIds: draft.excludedHostIds,
  }), [draft]);

  const resolvedHostIds = useMemo(
    () => (selector
      ? resolveSelector(selector, { hosts: scoped.hosts, groupConfigs: scopedGroupConfigs })
      : []),
    [selector, scoped.hosts, scopedGroupConfigs],
  );

  // The same resolver the agent's `fleet.targets.resolve` uses, on the same
  // vault hosts: what the composer previews is what the plan will freeze.
  const targets = useMemo(
    () => buildFleetTargetsByIds(scoped.hosts, resolvedHostIds),
    [scoped.hosts, resolvedHostIds],
  );

  const members = useMemo<FleetComposerMember[]>(
    () => targets.map(target => ({
      hostId: target.hostId,
      label: target.label,
      hostname: target.hostname,
    })),
    [targets],
  );

  // The clusters on offer as targets, and the tags the operator can click
  // instead of typing.
  const clusterOptions = useMemo(
    () => scopeClusters
      .filter(region => region.hostIds.length > 0)
      .map(region => ({
        clusterId: region.clusterId,
        name: region.name,
        groupPath: region.groupPath,
        memberCount: region.hostIds.length,
      })),
    [scopeClusters],
  );

  const tagOptions = useMemo(() => {
    const tags = new Set<string>();
    for (const host of scoped.hosts) {
      for (const tag of hostTags(host, scopedGroupConfigs)) tags.add(tag);
    }
    return [...tags].sort((a, b) => a.localeCompare(b));
  }, [scoped.hosts, scopedGroupConfigs]);

  const rolloutDraft = useMemo<FleetRolloutDraft>(() => ({
    goal: draft.goal,
    ...(selector ? { selector } : {}),
    hostIds: resolvedHostIds,
    steps: draft.steps,
  }), [draft, selector, resolvedHostIds]);

  /**
   * The number a step carries in the panel.
   *
   * The pipeline's errors name a step by its id, which is a handle for the
   * machine and not for the reader, so the id is turned into the position the
   * operator sees.
   */
  const stepNumber = useCallback((stepId: string): number => (
    draft.steps.findIndex(step => step.id === stepId) + 1
  ), [draft.steps]);

  /** What a broken step says, in the panel's own words. */
  const pipelineErrorText = useCallback((error: FleetPipelineError): string => {
    if (error.code === 'no-steps') return t('vault.fleet.error.no-steps');
    if (error.code === 'dependency-cycle') {
      const numbers = error.stepIds
        .map(stepNumber)
        .filter(number => number > 0);
      const message = t('vault.fleet.error.dependency-cycle');
      return numbers.length
        ? `${message} (${numbers.map(number => t('vault.fleet.error.step', { n: String(number) })).join(', ')})`
        : message;
    }
    const number = stepNumber(error.stepId);
    const message = t(`vault.fleet.error.${error.code}`);
    return number > 0
      ? `${t('vault.fleet.error.step', { n: String(number) })}: ${message}`
      : message;
  }, [stepNumber, t]);

  /** The errors of a draft, one line each. */
  const draftErrorLines = useCallback((error: FleetRolloutDraftError): string[] => {
    if (error.code === 'pipeline-invalid') {
      return error.errors.map(pipelineErrorText);
    }
    if (error.code === 'rollout-invalid') {
      return [`${t('vault.fleet.error.rollout-invalid')} — ${error.detail}`];
    }
    return [t(`vault.fleet.error.${error.code}`)];
  }, [pipelineErrorText, t]);

  // Built on every keystroke rather than only on submit, so the composer shows
  // the harness's own verdict — the same validation `plan_propose` runs.
  const preview = useMemo<FleetComposerPreview>(() => {
    const result = buildFleetRolloutPlan(rolloutDraft, { chatSessionId: 'preview', targets });
    if (result.ok === false) {
      return {
        ok: false,
        errors: result.errors.flatMap(draftErrorLines),
      };
    }
    // One line per step: the pipeline is what will be approved, so the preview
    // is the pipeline and not its first step.
    const lines = result.plan.steps.map((step, index) => {
      const shape = summarizeFleetStep(
        step.hosts,
        step.rollout,
        hostId => targets.find(target => target.hostId === hostId)?.label ?? hostId,
        step.restore,
      );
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
      return `${index + 1}. ${step.title} — ${parts.join(' · ')}`;
    });
    return { ok: true, errors: [], lines };
  }, [draftErrorLines, rolloutDraft, t, targets]);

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
    // A target names machines of one environment; another environment's scope
    // holds different machines, so the old rule means nothing here either.
    setDraft(current => ({
      ...current,
      groupPath: '',
      clusterId: '',
      pickedHostIds: [],
      excludedHostIds: [],
      steps: withoutFleetCanaries(current.steps),
    }));
  }, []);

  const handleResetLayout = useCallback(() => {
    clearTopologyPositions();
  }, []);

  const updateDraft = useCallback((patch: FleetComposerPatch) => {
    setDraft(current => {
      const { steps, ...rest } = patch;
      return {
        ...current,
        ...rest,
        ...(steps ? { steps: typeof steps === 'function' ? steps(current.steps) : steps } : {}),
      };
    });
  }, []);

  // The buttons on the topology toolbar. The canvas reports a selection rather
  // than binding it live, so nothing here can overwrite a canary list the
  // operator ticked by hand when they click empty canvas by accident.
  const applySelectionAsTarget = useCallback((target: TopologyTarget) => {
    // A new target invalidates the canaries picked for the old one.
    const cleared = { excludedHostIds: [], steps: (current: FleetStepDraft[]) => withoutFleetCanaries(current) };
    if (target.kind === 'group') {
      updateDraft({ targetKind: 'group', groupPath: target.groupPath, ...cleared });
      return;
    }
    if (target.kind === 'cluster') {
      updateDraft({ targetKind: 'cluster', clusterId: target.clusterId, ...cleared });
      return;
    }
    updateDraft({ targetKind: 'hosts', pickedHostIds: target.hostIds, ...cleared });
  }, [updateDraft]);

  const applySelectionAsCanaries = useCallback((hostIds: string[]) => {
    // A canary only exists in the batched strategy, so applying one switches to
    // it rather than writing state nothing will read. Every step runs on the
    // same machines, so the selection is the canary of every step.
    updateDraft({
      steps: (current: FleetStepDraft[]) => current.map(
        step => ({ ...step, strategy: 'batch' as const, canaryHostIds: hostIds }),
      ),
    });
  }, [updateDraft]);

  /**
   * Keep the picked machines out of the release.
   *
   * An exclusion is subtracted from whatever the target resolves to, so it is
   * the way to say "every machine in this group but not that one".
   */
  const applySelectionAsExcluded = useCallback((hostIds: string[]) => {
    setDraft(current => ({
      ...current,
      excludedHostIds: [...new Set([...current.excludedHostIds, ...hostIds])],
    }));
  }, []);

  /**
   * The words of the health gate a rollout asks between batches.
   *
   * The gate is the operator's, not the harness's: it is the one moment in a
   * release where a person decides whether the next machines are touched.
   */
  const gateLabels = useCallback((request: RolloutGateRequest): FleetPanelGateLabels => ({
    title: t('vault.fleet.rollout.gate.title', { title: request.title }),
    why: t('vault.fleet.rollout.gate.why', {
      batch: String(request.batch + 1),
      hosts: request.hosts.length ? request.hosts.join(', ') : t('vault.fleet.rollout.gate.noHosts'),
    }),
    options: [
      { value: 'continue', label: t('vault.fleet.rollout.gate.continue') },
      {
        value: 'halt',
        label: t('vault.fleet.rollout.gate.halt'),
        description: t('vault.fleet.rollout.gate.haltHint'),
      },
    ],
  }), [t]);

  /**
   * Starts the release.
   *
   * The panel does not wait for it: the controller publishes the phase, the
   * card and the outcome, and the panel renders what the controller says. The
   * operator's approval arrives as its own card, not as a return value here.
   */
  const handleSubmit = useCallback(() => {
    void startFleetPanelRollout(rolloutDraft, { targets, gateLabels });
  }, [rolloutDraft, targets, gateLabels]);

  /** What the release is doing, in the operator's language. */
  const rolloutBusy = rollout.phase === 'awaiting-approval' || rollout.phase === 'running';

  const submitLabel = rollout.phase === 'running'
    ? t('vault.fleet.submitting')
    : rollout.phase === 'awaiting-approval'
      ? t('vault.fleet.awaitingApproval')
      : t('vault.fleet.submit');

  /** What went wrong, in the operator's language where the harness said a code. */
  const rolloutError = useMemo(() => {
    if (rollout.errorCodes.length > 0) {
      return rollout.errorCodes.map(code => t(`vault.fleet.error.${code}`)).join(' ');
    }
    return rollout.error ?? '';
  }, [rollout.error, rollout.errorCodes, t]);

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
    <div className="relative flex h-full min-h-0 flex-col">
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
        mode={mode}
        onModeChange={setMode}
      />

      <FleetFilterChips options={filterOptions} active={filter} onChange={setFilter} />

      {rollout.phase !== 'idle' ? (
        <div
          className="flex items-center gap-2 border-b border-border/60 px-3 py-1.5 text-[11px]"
          data-testid="fleet-rollout-status"
        >
          <span
            className={rollout.phase === 'succeeded'
              ? 'font-medium text-green-600'
              : rollout.phase === 'failed' || rollout.phase === 'rejected'
                ? 'font-medium text-red-600'
                : 'font-medium text-foreground'}
          >
            {t(`vault.fleet.rollout.phase.${rollout.phase}`)}
          </span>
          {rolloutError ? (
            <span className="min-w-0 flex-1 truncate text-red-600" data-testid="fleet-rollout-error">
              {rolloutError}
            </span>
          ) : (
            <span className="flex-1" />
          )}
          {rollout.resumable ? (
            <Button
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => { void reapproveFleetPanelRollout(); }}
              data-testid="fleet-reapprove"
            >
              {t('vault.fleet.rollout.reapprove')}
            </Button>
          ) : null}
          {rollout.phase === 'running' ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={cancelFleetPanelRollout}
              data-testid="fleet-rollout-stop"
            >
              {t('vault.fleet.rollout.stop')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        {mode === 'architecture' ? (
          <div className="min-h-0 flex-1 overflow-hidden" data-testid="fleet-architecture-panel">
            <FleetArchitectureArea hosts={hosts} {...(onNotify ? { onNotify } : {})} />
          </div>
        ) : (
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
                  onUseSelectionAsExcluded={applySelectionAsExcluded}
                  {...(canMoveHosts ? { onPlanGroupMove: setPendingMove } : {})}
                  {...(canEditClusters ? { onPlanClusterMove: setPendingClusterMove } : {})}
                />
              </LazyLoadBoundary>
            </Suspense>
          </div>
        )}

        {composeOpen && mode === 'topology' ? (
          <FleetComposerDrawer
            draft={draft}
            onChange={updateDraft}
            groups={scopeGroupPaths}
            clusters={clusterOptions}
            tags={tagOptions}
            members={members}
            preview={preview}
            submitting={rolloutBusy}
            submitLabel={submitLabel}
            error={rolloutError}
            onSubmit={handleSubmit}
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

      <ConfirmDialog
        open={pendingClusterMove !== null}
        title={t('vault.fleet.topology.clusterMoveTitle')}
        {...(clusterMessage ? { message: clusterMessage } : {})}
        confirmLabel={t('vault.fleet.topology.clusterMoveConfirm')}
        onOpenChange={open => {
          if (!open) setPendingClusterMove(null);
        }}
        onConfirm={handleConfirmClusterMove}
      />

      {/* The panel's own card: the plan the operator approved, and the health
          gate a release asks between batches. It lives here and nowhere else —
          the chat renders the `huntian` source only. */}
      <FleetApprovalDialog request={rollout.request} />

      {/* The architecture run raises its own card, against its own plan
          store. It is a second door to the same approval, so it is a second
          surface here — and only one of the two is ever pending. */}
      <FleetApprovalDialog
        request={architecture.request}
        onAnswer={answerArchitectureInteraction}
        onSkip={skipArchitectureInteraction}
      />
    </div>
  );
}

export default FleetPanel;
