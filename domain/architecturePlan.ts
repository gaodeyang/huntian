/**
 * The architecture declaration, resolved against the vault.
 *
 * A declaration names machines the way people name them — by label, by
 * hostname, sometimes by the id the vault gave them — and this is where those
 * names become machines. The resolver is a pure function: it reads a
 * declaration and the vault's hosts and produces the work each machine is
 * expected to do, plus the list of things that did not line up.
 *
 * It resolves but it never repairs. A key that matches no machine, a key that
 * matches two, a machine claimed twice by the same unit, a machine that sits in
 * a different environment than the unit claims — each of those is reported and
 * the machine it is about is left out or kept with the discrepancy attached.
 * Repairing a declaration is the operator's call, made by editing the
 * declaration, not something the fleet does on the side.
 *
 * Nothing here touches a machine. The resolver answers "what should be true on
 * this machine", never "what is true on it".
 */

import type {
  ArchitectureAsset,
  ArchitectureDeclaration,
  ArchitectureRequirement,
  ArchitectureUnit,
} from './models/architecture';
import { hostScopePath } from './fleetScope';
import type { Host } from './models';

/** The part of a host the resolver reads. */
export type ArchitectureHost = Pick<Host, 'id' | 'label' | 'hostname' | 'group'>;

/**
 * What one machine is expected to do, resolved.
 *
 * This is the unit of work the fleet turns into a plan: one machine, the
 * business it serves, the role it plays in that business, and the
 * requirements it is expected to meet. The requirements are carried verbatim —
 * the resolver never rewrites what the operator wrote.
 */
export interface ArchitectureWorkItem {
  hostId: string;
  /** The machine's label, for the operator's reading. */
  hostLabel: string;
  unitId: string;
  unitName: string;
  /** The fleet scope the unit belongs to. */
  environment: string;
  /** What the machine does for the business. */
  role: string;
  requirements: ArchitectureRequirement[];
}

/** Why a piece of a declaration did not become work. */
export type ArchitectureIssueCode =
  /** The asset's key matches no machine in the vault. */
  | 'unresolved-asset'
  /** The asset's key matches more than one machine. */
  | 'ambiguous-asset'
  /** Two assets of the same unit name the same machine. */
  | 'duplicate-asset'
  /** The asset names no requirement, so there is nothing to configure. */
  | 'empty-requirements'
  /** The machine lives in another environment than the unit claims. */
  | 'environment-drift';

export interface ArchitectureIssue {
  code: ArchitectureIssueCode;
  unitId: string;
  unitName: string;
  /** The key the issue is about. */
  assetKey: string;
  /** The machines the key matched, when it matched more than one. */
  candidateHostIds?: string[];
  /** The environment the machine is really in, for a drift report. */
  actualEnvironment?: string;
}

/** What a declaration resolved to. */
export interface ArchitectureResolution {
  workItems: ArchitectureWorkItem[];
  issues: ArchitectureIssue[];
}

/** How a declaration may be resolved. */
export interface ArchitectureResolutionOptions {
  /**
   * Report a machine whose environment differs from the unit's.
   *
   * On by default: the declaration says which environment a unit belongs to,
   * and a machine sitting somewhere else is a discrepancy worth seeing. The
   * work is still produced — the unit's claim is what the operator wrote, and
   * moving a machine between groups is the vault's business, not the
   * resolver's.
   */
  reportEnvironmentDrift?: boolean;
}

/**
 * The machines an asset's key names.
 *
 * The key is matched against the machine's id first, then its label, then its
 * hostname — the order in which those names are unambiguous. A label or a
 * hostname that two machines share matches both, and the caller decides what
 * to do about it.
 */
function machinesForKey(hosts: readonly ArchitectureHost[], key: string): ArchitectureHost[] {
  const wanted = key.trim();
  if (!wanted) return [];
  const byId = hosts.filter(host => host.id === wanted);
  if (byId.length) return byId;
  const byLabel = hosts.filter(host => host.label === wanted);
  if (byLabel.length) return byLabel;
  return hosts.filter(host => host.hostname === wanted);
}

/**
 * The machine an asset names, when it names exactly one.
 *
 * A resolved `hostId` wins over the key: it was written by an earlier
 * resolution and it is the most precise name a machine has.
 */
function resolveAssetHost(
  asset: ArchitectureAsset,
  hosts: readonly ArchitectureHost[],
): { host: ArchitectureHost | null; candidates: ArchitectureHost[] } {
  if (asset.hostId) {
    const known = hosts.find(host => host.id === asset.hostId);
    if (known) return { host: known, candidates: [known] };
  }
  const candidates = machinesForKey(hosts, asset.assetKey);
  if (candidates.length === 1) return { host: candidates[0], candidates };
  return { host: null, candidates };
}

/**
 * Resolves a declaration into the work its machines are expected to do.
 *
 * An empty vault yields no work and no issues. A declaration with no units
 * yields the same. Nothing throws: the declaration is untrusted input, and a
 * malformed one is reported rather than raised.
 */
export function resolveArchitecture(
  declaration: ArchitectureDeclaration,
  hosts: readonly ArchitectureHost[],
  options: ArchitectureResolutionOptions = {},
): ArchitectureResolution {
  const reportDrift = options.reportEnvironmentDrift !== false;
  const workItems: ArchitectureWorkItem[] = [];
  const issues: ArchitectureIssue[] = [];
  // A machine may serve one unit once: two assets of the same unit naming the
  // same machine is a disagreement, and the first one read wins the machine.
  const claimed = new Map<string, string>();

  for (const unit of declaration.units) {
    for (const asset of unit.assets) {
      const { host, candidates } = resolveAssetHost(asset, hosts);
      if (!host) {
        issues.push({
          code: candidates.length > 1 ? 'ambiguous-asset' : 'unresolved-asset',
          unitId: unit.id,
          unitName: unit.name,
          assetKey: asset.assetKey,
          ...(candidates.length > 1
            ? { candidateHostIds: candidates.map(candidate => candidate.id) }
            : {}),
        });
        continue;
      }
      if (asset.requirements.length === 0) {
        issues.push({
          code: 'empty-requirements',
          unitId: unit.id,
          unitName: unit.name,
          assetKey: asset.assetKey,
        });
        continue;
      }
      const previous = claimed.get(host.id);
      if (previous !== undefined) {
        issues.push({
          code: 'duplicate-asset',
          unitId: unit.id,
          unitName: unit.name,
          assetKey: asset.assetKey,
          candidateHostIds: [previous, host.id],
        });
        continue;
      }
      claimed.set(host.id, asset.assetKey);

      const actualEnvironment = hostScopePath(host);
      if (reportDrift && unit.environment && actualEnvironment !== unit.environment) {
        issues.push({
          code: 'environment-drift',
          unitId: unit.id,
          unitName: unit.name,
          assetKey: asset.assetKey,
          actualEnvironment,
        });
      }

      workItems.push({
        hostId: host.id,
        hostLabel: host.label || host.hostname,
        unitId: unit.id,
        unitName: unit.name,
        environment: unit.environment,
        role: asset.role,
        requirements: asset.requirements.map(requirement => ({ ...requirement })),
      });
    }
  }

  return { workItems, issues };
}

/**
 * The declaration with every resolved machine's id written back.
 *
 * A key is a guess; an id is a fact. Writing the id back means the next plan
 * does not have to resolve the same key again, and that a machine renamed in
 * the vault is still found — the key is only used when no id is known.
 */
export function backfillArchitectureHostIds(
  declaration: ArchitectureDeclaration,
  hosts: readonly ArchitectureHost[],
): ArchitectureDeclaration {
  const resolvedByUnit = new Map<string, Map<string, string>>();
  for (const unit of declaration.units) {
    const byKey = new Map<string, string>();
    for (const asset of unit.assets) {
      const { host } = resolveAssetHost(asset, hosts);
      if (host) byKey.set(asset.assetKey, host.id);
    }
    resolvedByUnit.set(unit.id, byKey);
  }
  return {
    ...declaration,
    units: declaration.units.map((unit: ArchitectureUnit) => {
      const byKey = resolvedByUnit.get(unit.id);
      if (!byKey) return unit;
      return {
        ...unit,
        assets: unit.assets.map((asset: ArchitectureAsset) => {
          const hostId = byKey.get(asset.assetKey);
          if (!hostId || asset.hostId === hostId) return asset;
          return { ...asset, hostId };
        }),
      };
    }),
  };
}
