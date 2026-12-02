/**
 * What a release is aimed at.
 *
 * A release target is a *rule*, not a list: a group, a cluster, a set of tags,
 * or the machines the operator picked by hand. The rule is what the composer
 * shows and what the plan freezes; the machine list below it is the rule
 * resolved, so the operator can see the release before approving it.
 *
 * Excluding a machine is part of the rule rather than a separate mode, because
 * "this group, but not these two" is one thing an operator means. A picked
 * list has nothing to exclude -- unticking a machine removes it from the list.
 */

import React from 'react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import { tagColor } from '../../../domain/fleetTagColor';
import { withoutFleetCanaries, withoutFleetCanary } from '../../../domain/fleetPipeline';
import type {
  FleetComposerDraft,
  FleetComposerMember,
  FleetComposerPatch,
  FleetTargetKind,
} from './FleetComposerDrawer';

export interface FleetTargetClusterOption {
  clusterId: string;
  name: string;
  /** The group that owns the cluster. */
  groupPath: string;
  memberCount: number;
}

export interface FleetTargetBuilderProps {
  draft: FleetComposerDraft;
  onChange: (patch: FleetComposerPatch) => void;
  groups: readonly string[];
  clusters: readonly FleetTargetClusterOption[];
  /** The tags the fleet knows, for the operator to click rather than type. */
  tags: readonly string[];
  /** The machines the rule resolves to. */
  members: readonly FleetComposerMember[];
}

const inputClass =
  'w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-xs text-foreground '
  + 'placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring '
  + 'disabled:pointer-events-none disabled:opacity-50';

const labelClass = 'block text-[11px] font-medium text-muted-foreground';

const KINDS: FleetTargetKind[] = ['group', 'cluster', 'tags', 'hosts'];

export function FleetTargetBuilder({
  draft,
  onChange,
  groups,
  clusters,
  tags,
  members,
}: FleetTargetBuilderProps) {
  const { t } = useI18n();
  const excluded = new Set(draft.excludedHostIds);
  const picked = draft.targetKind === 'hosts';

  /**
   * Changing the kind changes what the other fields mean, so the fields that
   * belonged to the old kind are dropped rather than kept as a stale answer.
   *
   * The canaries go with them: a canary is one of the machines the step runs
   * on, so a canary picked for the old target may not be in the new one.
   */
  const changeKind = (kind: FleetTargetKind): void => {
    onChange({
      targetKind: kind,
      groupPath: kind === 'group' ? draft.groupPath : '',
      clusterId: kind === 'cluster' ? draft.clusterId : '',
      tagAll: kind === 'tags' ? draft.tagAll : '',
      tagAny: kind === 'tags' ? draft.tagAny : '',
      pickedHostIds: kind === 'hosts' ? draft.pickedHostIds : [],
      excludedHostIds: [],
      steps: current => withoutFleetCanaries(current),
    });
  };

  const toggleExcluded = (hostId: string): void => {
    const excludedIds = draft.excludedHostIds;
    const excluded = !excludedIds.includes(hostId);
    onChange({
      excludedHostIds: excluded
        ? [...excludedIds, hostId]
        : excludedIds.filter(id => id !== hostId),
      // A machine taken out of the release cannot stay the canary of a step.
      ...(excluded ? { steps: current => withoutFleetCanary(current, hostId) } : {}),
    });
  };

  const removePicked = (hostId: string): void => {
    onChange({
      pickedHostIds: draft.pickedHostIds.filter(id => id !== hostId),
      steps: current => withoutFleetCanary(current, hostId),
    });
  };

  return (
    <div className="space-y-2">
      <div>
        <span className={labelClass}>{t('vault.fleet.targetKindLabel')}</span>
        <div className="mt-1 flex flex-wrap gap-1" data-testid="fleet-target-kind">
          {KINDS.map(kind => (
            <button
              key={kind}
              type="button"
              aria-pressed={draft.targetKind === kind}
              data-testid={`fleet-target-kind-${kind}`}
              onClick={() => changeKind(kind)}
              className={`cursor-pointer rounded border px-2 py-1 text-[11px] ${
                draft.targetKind === kind
                  ? 'border-blue-500 bg-blue-500/10 font-medium text-foreground'
                  : 'border-border/60 text-muted-foreground hover:bg-muted/60'
              }`}
            >
              {t(`vault.fleet.targetKind.${kind}`)}
            </button>
          ))}
        </div>
      </div>

      {draft.targetKind === 'group' ? (
        <div>
          <label className={labelClass} htmlFor="fleet-target-group">
            {t('vault.fleet.targetGroupLabel')}
          </label>
          <select
            id="fleet-target-group"
            className={`${inputClass} mt-1`}
            value={draft.groupPath}
            onChange={event => onChange({ groupPath: event.target.value, excludedHostIds: [], steps: current => withoutFleetCanaries(current) })}
            data-testid="fleet-target-group"
          >
            <option value="">{t('vault.fleet.targetGroupNone')}</option>
            {groups.map(path => (
              <option key={path} value={path}>{path}</option>
            ))}
          </select>
        </div>
      ) : null}

      {draft.targetKind === 'cluster' ? (
        <div>
          <label className={labelClass} htmlFor="fleet-target-cluster">
            {t('vault.fleet.targetClusterLabel')}
          </label>
          <select
            id="fleet-target-cluster"
            className={`${inputClass} mt-1`}
            value={draft.clusterId}
            onChange={event => onChange({ clusterId: event.target.value, excludedHostIds: [], steps: current => withoutFleetCanaries(current) })}
            data-testid="fleet-target-cluster"
          >
            <option value="">{t('vault.fleet.targetClusterNone')}</option>
            {clusters.map(cluster => (
              <option key={cluster.clusterId} value={cluster.clusterId}>
                {cluster.name} ({cluster.groupPath}) — {cluster.memberCount}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {draft.targetKind === 'tags' ? (
        <div className="space-y-2">
          <div>
            <label className={labelClass} htmlFor="fleet-target-tags-all">
              {t('vault.fleet.targetTagsAllLabel')}
            </label>
            <input
              id="fleet-target-tags-all"
              className={`${inputClass} mt-1`}
              value={draft.tagAll}
              onChange={event => onChange({ tagAll: event.target.value, excludedHostIds: [], steps: current => withoutFleetCanaries(current) })}
              placeholder="edge, prod"
              data-testid="fleet-target-tags-all"
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="fleet-target-tags-any">
              {t('vault.fleet.targetTagsAnyLabel')}
            </label>
            <input
              id="fleet-target-tags-any"
              className={`${inputClass} mt-1`}
              value={draft.tagAny}
              onChange={event => onChange({ tagAny: event.target.value, excludedHostIds: [], steps: current => withoutFleetCanaries(current) })}
              placeholder="gpu"
              data-testid="fleet-target-tags-any"
            />
          </div>
          {tags.length > 0 ? (
            <div className="flex flex-wrap gap-1" data-testid="fleet-target-tag-suggestions">
              {tags.map(tag => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => onChange({ tagAll: tag, excludedHostIds: [], steps: current => withoutFleetCanaries(current) })}
                  className="cursor-pointer rounded border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted/60"
                >
                  <span
                    className="mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle"
                    style={{ backgroundColor: tagColor(tag) }}
                  />
                  {tag}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {draft.targetKind === 'hosts' ? (
        <p className="text-[10px] leading-4 text-muted-foreground" data-testid="fleet-target-hosts-hint">
          {t('vault.fleet.targetHostsHint')}
        </p>
      ) : null}

      <div className="space-y-1 rounded-md border border-border/60 p-2">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">
            {t('vault.fleet.members', { count: String(members.length) })}
          </span>
          {excluded.size > 0 ? (
            <span className="text-[10px] text-muted-foreground">
              {t('vault.fleet.excludedCount', { count: String(excluded.size) })}
            </span>
          ) : null}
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
            {picked ? (
              <button
                type="button"
                className="cursor-pointer text-[10px] text-muted-foreground hover:text-red-600"
                onClick={() => removePicked(member.hostId)}
                aria-label={t('vault.fleet.removePicked', { label: member.label })}
                data-testid="fleet-target-remove"
              >
                {t('vault.fleet.removePickedShort')}
              </button>
            ) : (
              <input
                type="checkbox"
                className="shrink-0"
                checked={excluded.has(member.hostId)}
                onChange={() => toggleExcluded(member.hostId)}
                aria-label={t('vault.fleet.excludeAria', { label: member.label })}
                data-testid="fleet-target-exclude"
              />
            )}
            <span className="min-w-0 flex-1 truncate">{member.label}</span>
            <span className="shrink-0 truncate font-mono text-[10px] text-muted-foreground">
              {member.hostname}
            </span>
          </div>
        ))}
        {picked && members.length === 0 ? (
          <p className="text-[10px] leading-4 text-muted-foreground">{t('vault.fleet.targetHostsHint')}</p>
        ) : null}
      </div>
    </div>
  );
}

export default FleetTargetBuilder;
