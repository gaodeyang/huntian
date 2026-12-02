import type { GroupConfig, Host } from './models';
import { resolveClusters } from './fleetCluster';
import { hostTags } from './fleetFilters';
import { hostMatchesGroupPath } from './selectHostSelection';

/**
 * How a release picks its machines.
 *
 * A selector is a rule, not a list. It is resolved once, when a release is
 * composed, and what it resolves to is what the plan freezes — the rule
 * itself never reaches the approval card, so a group that gains a machine
 * after the fact cannot widen an approved release.
 */
export type FleetSelector =
  /** Every machine of a group, including the groups nested under it. */
  | { kind: 'group'; groupPath: string }
  /** The machines of one named cluster. */
  | { kind: 'cluster'; clusterId: string }
  /** Machines by their free-form tags. */
  | { kind: 'tags'; all?: string[]; any?: string[] }
  /** Machines picked by hand — a ticked list or a box selection on the canvas. */
  | { kind: 'hosts'; hostIds: string[] }
  /** A share of another selector — a canary. */
  | { kind: 'ratio'; of: FleetSelector; count?: number; percent?: number }
  /** Another selector, minus some machines. */
  | { kind: 'minus'; base: FleetSelector; exceptHostIds: string[] };

export interface FleetSelectorContext {
  hosts: Host[];
  groupConfigs: GroupConfig[];
}

/**
 * The machines a selector picks.
 *
 * Serial devices are left out: a fleet release runs shell commands over SSH,
 * and a serial console has no shell to run them in.
 */
export function resolveSelector(
  selector: FleetSelector,
  context: FleetSelectorContext,
): string[] {
  switch (selector.kind) {
    case 'group':
      return dedupe(
        context.hosts
          .filter((host) => host.protocol !== 'serial' && hostMatchesGroupPath(host, selector.groupPath))
          .map((host) => host.id),
      );
    case 'cluster': {
      const cluster = resolveClusters(context.groupConfigs, context.hosts)
        .find((entry) => entry.cluster.id === selector.clusterId);
      if (!cluster) return [];
      return dedupe(cluster.hostIds);
    }
    case 'tags':
      return dedupe(
        context.hosts
          .filter((host) => (
            host.protocol !== 'serial'
            && matchesTags(host, selector, context.groupConfigs)
          ))
          .map((host) => host.id),
      );
    case 'hosts':
      return dedupe(
        selector.hostIds.filter((id) => context.hosts.some((host) => host.id === id && host.protocol !== 'serial')),
      );
    case 'ratio': {
      const base = resolveSelector(selector.of, context);
      const count = selector.count
        ?? (selector.percent === undefined
          ? base.length
          : Math.round((base.length * selector.percent) / 100));
      return pickSpread(base, count);
    }
    case 'minus': {
      const excluded = new Set(selector.exceptHostIds);
      return resolveSelector(selector.base, context).filter((id) => !excluded.has(id));
    }
    default:
      return [];
  }
}

/** The number of machines a selector picks, without materialising them. */
export function selectorSize(
  selector: FleetSelector,
  context: FleetSelectorContext,
): number {
  return resolveSelector(selector, context).length;
}

/**
 * The tags a free-text field names.
 *
 * Tags have no schema, so the composer takes them as text and this turns the
 * text into a set: commas separate them, and the same tag written twice counts
 * once. The order is kept, because the composer shows the operator what they
 * typed and a rule that silently reordered it would not be the rule they read.
 */
export function parseTagList(text: string): string[] {
  const tags: string[] = [];
  for (const part of text.split(',')) {
    const tag = part.trim();
    if (!tag || tags.includes(tag)) continue;
    tags.push(tag);
  }
  return tags;
}

/**
 * What the operator picked, before it became a rule.
 *
 * The composer holds one of these; the rule it turns into is what a release
 * freezes. The two are kept apart because the composer's shape is a form, and a
 * form has empty fields, while a rule has to name something.
 */
export interface FleetTargetSpec {
  kind: 'group' | 'cluster' | 'tags' | 'hosts';
  groupPath?: string;
  clusterId?: string;
  /** Every one of these tags. */
  tagsAll?: readonly string[];
  /** At least one of these tags. */
  tagsAny?: readonly string[];
  /** The machines picked by hand. */
  hostIds?: readonly string[];
  /** The machines taken back out of the rule. */
  exceptHostIds?: readonly string[];
}

/**
 * The rule a target spec names, or null when it names nothing yet.
 *
 * Exclusions are not a second kind of target: they are the one thing every
 * rule can carry, so they wrap whatever the operator picked rather than
 * replacing it. A group with two machines taken out of it is still that group.
 */
export function fleetSelectorOf(spec: FleetTargetSpec): FleetSelector | null {
  let base: FleetSelector | null = null;
  if (spec.kind === 'group') {
    const groupPath = spec.groupPath?.trim() ?? '';
    if (groupPath) base = { kind: 'group', groupPath };
  } else if (spec.kind === 'cluster') {
    const clusterId = spec.clusterId?.trim() ?? '';
    if (clusterId) base = { kind: 'cluster', clusterId };
  } else if (spec.kind === 'tags') {
    const all = (spec.tagsAll ?? []).filter(tag => tag.length > 0);
    const any = (spec.tagsAny ?? []).filter(tag => tag.length > 0);
    if (all.length || any.length) base = { kind: 'tags', ...(all.length ? { all } : {}), ...(any.length ? { any } : {}) };
  } else {
    const hostIds = (spec.hostIds ?? []).filter(id => id.length > 0);
    if (hostIds.length) base = { kind: 'hosts', hostIds };
  }
  if (!base) return null;

  const exceptHostIds = (spec.exceptHostIds ?? []).filter(id => id.length > 0);
  if (!exceptHostIds.length) return base;
  return { kind: 'minus', base, exceptHostIds };
}

/**
 * What a selector is, in words.
 *
 * The composer shows this next to the machine list, so the operator can see
 * what the release is aimed at without reading the rule. The words are the
 * vault's own -- a group's path, a cluster's name, a tag's name -- and never a
 * number the operator cannot check.
 */
export function describeSelector(
  selector: FleetSelector,
  context: FleetSelectorContext,
): string {
  switch (selector.kind) {
    case 'group':
      return selector.groupPath;
    case 'cluster': {
      const found = resolveClusters(context.groupConfigs, context.hosts)
        .find(entry => entry.cluster.id === selector.clusterId);
      return found ? found.cluster.name : selector.clusterId;
    }
    case 'tags': {
      const tags = [...(selector.all ?? []), ...(selector.any ?? [])];
      return tags.length ? tags.join(', ') : '';
    }
    case 'hosts':
      return `${selector.hostIds.length}`;
    case 'ratio': {
      const base = resolveSelector(selector.of, context);
      const count = selector.count
        ?? (selector.percent === undefined
          ? base.length
          : Math.round((base.length * selector.percent) / 100));
      return `${count} / ${describeSelector(selector.of, context)}`;
    }
    case 'minus':
      return `${describeSelector(selector.base, context)} - ${selector.exceptHostIds.length}`;
    default:
      return '';
  }
}

/**
 * Whether a machine carries the tags a tag selector asks for.
 *
 * Group tags are inherited, exactly as the fleet's filter chips inherit them:
 * a machine filed under `prod/web` carries the tags of `prod` and of
 * `prod/web`, so a tag selector that ignored inheritance would pick a
 * different set of machines than the chip labelled with the same tag.
 */
export function matchesTags(
  host: Host,
  selector: { all?: string[]; any?: string[] },
  groupConfigs: readonly GroupConfig[] = [],
): boolean {
  const tags = hostTags(host, groupConfigs);
  const all = selector.all ?? [];
  const any = selector.any ?? [];
  if (all.length > 0 && !all.every((tag) => tags.has(tag))) return false;
  if (any.length > 0 && !any.some((tag) => tags.has(tag))) return false;
  return true;
}

/**
 * A share of a list, spread across it rather than taken from its front.
 *
 * A canary of two out of twenty machines is worth nothing when both sit next
 * to each other, so the pick is evenly spaced over the list. The list order
 * is the vault's own, and the pick is deterministic — the same list and the
 * same share always give the same machines, so re-previewing a release never
 * shuffles the canary under the operator's feet.
 */
export function pickSpread(hostIds: string[], count: number): string[] {
  if (count <= 0 || hostIds.length === 0) return [];
  if (count >= hostIds.length) return [...hostIds];
  if (count === 1) return [hostIds[0]];
  const step = (hostIds.length - 1) / (count - 1);
  const picked: string[] = [];
  for (let index = 0; index < count; index += 1) {
    picked.push(hostIds[Math.round(index * step)]);
  }
  return dedupe(picked);
}

function dedupe(values: string[]): string[] {
  return Array.from(new Set(values));
}
