/**
 * The architecture declaration: what a person wrote down about what each
 * machine is for.
 *
 * The fleet already knows what a machine *is* — its address, its credentials,
 * the group it sits in. It does not know what the machine is *for*. That is
 * the gap this model fills: a declaration says which business each machine
 * serves and what that business needs from it, in the words of the people who
 * own the business.
 *
 * The declaration is a document, not vault data. It says nothing about how to
 * reach a machine and it changes nothing about a machine, so it is not a host
 * record and it is not a group config. It is the input to a plan, and the plan
 * is what the operator approves.
 *
 * It is written in terms of *expected state* — "nginx 1.25, running, on 443"
 * — and never in terms of what the machine currently does. Nothing here asks a
 * machine anything; the agent that satisfies a requirement is the one that
 * looks.
 */

/** Where the content of a configuration requirement comes from. */
export type ArchitectureConfigSource =
  /** The content is written in the declaration itself. */
  | { kind: 'inline'; content: string }
  /** The content is a file on the machine that runs the requirement. */
  | { kind: 'local-file'; path: string }
  /** The content is a note in the vault. */
  | { kind: 'vault-note'; noteId: string };

/**
 * One thing a machine is expected to have.
 *
 * The four kinds cover what an operator actually writes down about a machine:
 * the software on it, the services running on it, the ports it listens on, and
 * the configuration files it reads. Every kind states an expectation, never an
 * action: the declaration says what should be true, and the agent works out
 * what to do about it.
 */
export type ArchitectureRequirement =
  /** A piece of software, optionally pinned to a version. */
  | { kind: 'software'; name: string; version?: string }
  /** A service and the state it should be in. */
  | { kind: 'service'; name: string; state: 'running' | 'stopped' }
  /** A port the machine listens on. */
  | { kind: 'port'; port: number; protocol?: 'tcp' | 'udp' }
  /** A configuration file and where its content comes from. */
  | { kind: 'config'; path: string; source: ArchitectureConfigSource };

/**
 * One machine of a business, and what that machine is expected to have.
 *
 * The asset names its machine by `assetKey` — the machine's id, its label or
 * its hostname — because a declaration is written by people who know machines
 * by the names they use for them. The key is resolved against the vault when
 * the declaration is turned into a plan, and the resolved id is written back
 * so the next plan does not have to guess again.
 */
export interface ArchitectureAsset {
  /** How the asset names its machine: an id, a label or a hostname. */
  assetKey: string;
  /** What this machine does for the business: `web`, `db`, `cache`… */
  role: string;
  /** The machine, once it has been resolved against the vault. */
  hostId?: string;
  /** What the machine is expected to have. */
  requirements: ArchitectureRequirement[];
}

/**
 * One business, and the machines that serve it.
 *
 * A unit is the smallest thing an operator approves: it names the machines and
 * what they are for. The environment is the fleet scope the unit belongs to —
 * `prod` and `staging` are separate environments, and a unit in one of them
 * says nothing about the other.
 */
export interface ArchitectureUnit {
  id: string;
  name: string;
  /** The fleet scope this unit belongs to: a top-level group path. */
  environment: string;
  assets: ArchitectureAsset[];
  /** Free-form notes about the unit, in the operator's own words. */
  notes?: string;
}

/**
 * A whole architecture: the units, the machines and what they are expected to
 * have.
 *
 * The version is the document's own, bumped by whoever edits it. It is not the
 * plan's version: a plan freezes what a declaration said at one moment, and
 * the declaration keeps moving afterwards.
 */
export interface ArchitectureDeclaration {
  id: string;
  name: string;
  version: number;
  updatedAt: number;
  units: ArchitectureUnit[];
}

/** A requirement's own one-liner, in technical notation. */
export function architectureRequirementSummary(requirement: ArchitectureRequirement): string {
  if (requirement.kind === 'software') {
    return requirement.version ? `${requirement.name} ${requirement.version}` : requirement.name;
  }
  if (requirement.kind === 'service') {
    return `${requirement.name} (${requirement.state})`;
  }
  if (requirement.kind === 'port') {
    return `${requirement.port}/${requirement.protocol ?? 'tcp'}`;
  }
  return requirement.path;
}

/** Every requirement of an asset, one per line. */
export function architectureRequirementSummaries(
  requirements: readonly ArchitectureRequirement[],
): string[] {
  return requirements.map(architectureRequirementSummary);
}

/** A declaration with nothing in it yet. */
export function newArchitectureDeclaration(
  id: string,
  name: string,
  now: number = Date.now(),
): ArchitectureDeclaration {
  return { id, name, version: 1, updatedAt: now, units: [] };
}
