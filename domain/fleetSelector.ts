import type { GroupConfig, Host } from './models';
import { resolveClusters } from './fleetCluster';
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
          .filter((host) => host.protocol !== 'serial' && matchesTags(host, selector))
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

/** Whether a machine carries the tags a tag selector asks for. */
export function matchesTags(
  host: Pick<Host, 'tags'>,
  selector: { all?: string[]; any?: string[] },
): boolean {
  const tags = host.tags ?? [];
  const all = selector.all ?? [];
  const any = selector.any ?? [];
  if (all.length > 0 && !all.every((tag) => tags.includes(tag))) return false;
  if (any.length > 0 && !any.some((tag) => tags.includes(tag))) return false;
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
