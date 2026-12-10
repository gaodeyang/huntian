/**
 * Tool groups and the equipped-tool set (docs/huntian/spec.md §6).
 *
 * The catalog is one flat list of capabilities; the model works better with a
 * named, switchable subset. A *group* is a named bag of capability ids with a
 * scope:
 *
 * - `meta` — built-in groups the model owns. `reset_equipped_tools` activates
 *   and deactivates them (replacement semantics: every meta group NOT named
 *   is deactivated).
 * - `external` — groups contributed by plugins and MCP servers (Phase 9).
 *   Their owner decides when they appear; `reset_equipped_tools` never
 *   touches them.
 *
 * The equipped set is mutable *during* a turn, so the provider-layer tool
 * declaration is rebuilt on every step and the executable tool map follows
 * the same source of truth. A capability that belongs to no group stays
 * available: a newly catalogued capability must not silently disappear
 * because nobody grouped it yet.
 */

export type ToolGroupScope = 'meta' | 'external';

export interface ToolGroup {
  id: string;
  label: string;
  scope: ToolGroupScope;
  capabilityIds: string[];
  enabled: boolean;
}

export interface EquippedTools {
  groups: ToolGroup[];
  /** Meta groups that `reset_equipped_tools` may activate. */
  activeMetaGroupIds: string[];
}

/**
 * The built-in group partition over the catalog. Every capability id that
 * the policy-ops agent can reach belongs to exactly one group; a test keeps
 * the partition exhaustive so a new catalog entry cannot fall through.
 */
export const BUILTIN_TOOL_GROUPS: readonly ToolGroup[] = Object.freeze([
  {
    id: 'session',
    label: 'Session and attachments',
    scope: 'meta',
    capabilityIds: [
      'session.environment',
      'session.reconnect',
      'session.recover',
      'session.close',
      'attachment.list',
      'attachment.read',
    ],
    enabled: true,
  },
  {
    id: 'terminal',
    label: 'Terminal execution',
    scope: 'meta',
    capabilityIds: ['terminal.execute', 'terminal.start', 'terminal.poll', 'terminal.stop'],
    enabled: true,
  },
  {
    id: 'sftp.read',
    label: 'SFTP browsing (read-only)',
    scope: 'meta',
    capabilityIds: ['sftp.list', 'sftp.read', 'sftp.stat', 'sftp.home'],
    enabled: true,
  },
  {
    id: 'sftp.write',
    label: 'SFTP transfers and edits',
    scope: 'meta',
    capabilityIds: [
      'sftp.write',
      'sftp.download',
      'sftp.upload',
      'sftp.mkdir',
      'sftp.delete',
      'sftp.rename',
      'sftp.chmod',
    ],
    enabled: true,
  },
  {
    id: 'vault.read',
    label: 'Vault browsing (read-only)',
    scope: 'meta',
    capabilityIds: [
      'vault.host.get',
      'vault.host.list',
      'vault.host.notes.get',
      'vault.host.connectScripts.list',
      'vault.note.list',
      'vault.note.get',
      'vault.identity.list',
      'vault.proxyProfile.list',
      'vault.group.list',
      'vault.snippets.list',
      'vault.snippets.get',
      'vault.scripts.list',
      'vault.scripts.get',
      'vault.scripts.reference',
      'vault.scripts.runs.list',
    ],
    enabled: true,
  },
  {
    id: 'vault.write',
    label: 'Vault records (create, update, delete)',
    scope: 'meta',
    capabilityIds: [
      'vault.hosts.create',
      'vault.host.update',
      'vault.host.delete',
      'vault.host.import',
      'vault.host.notes.set',
      'vault.host.connectScripts.set',
      'vault.note.create',
      'vault.note.update',
      'vault.note.delete',
      'vault.note.import',
      'vault.group.create',
      'vault.group.update',
      'vault.group.delete',
      'vault.snippets.create',
      'vault.snippets.update',
      'vault.snippets.delete',
      'vault.scripts.create',
      'vault.scripts.update',
      'vault.scripts.delete',
      'vault.scripts.targets.set',
    ],
    enabled: true,
  },
  {
    id: 'vault.run',
    label: 'Vault snippets and script runs',
    scope: 'meta',
    capabilityIds: [
      'vault.snippets.run',
      'vault.scripts.run',
      'vault.scripts.run.stop',
      'vault.scripts.run.pause',
      'vault.scripts.run.resume',
    ],
    enabled: true,
  },
  {
    id: 'vault.connect',
    label: 'Open a saved host',
    scope: 'meta',
    capabilityIds: ['vault.host.open'],
    enabled: true,
  },
  {
    id: 'portforward.read',
    label: 'Port forwarding rules (read-only)',
    scope: 'meta',
    capabilityIds: ['portforward.rules.list', 'portforward.tunnels.list'],
    enabled: true,
  },
  {
    id: 'portforward.write',
    label: 'Port forwarding rule management',
    scope: 'meta',
    capabilityIds: [
      'portforward.rules.create',
      'portforward.rules.update',
      'portforward.rules.duplicate',
      'portforward.rules.delete',
    ],
    enabled: true,
  },
  {
    id: 'portforward.run',
    label: 'Port forwarding tunnels',
    scope: 'meta',
    capabilityIds: ['portforward.start', 'portforward.stop'],
    enabled: true,
  },
  {
    id: 'workspace',
    label: 'Workspace and tool output',
    scope: 'meta',
    capabilityIds: [
      'harness.tool_output.read',
      'harness.workspace.get_info',
      'harness.workspace.get_session_info',
      'harness.terminal.read_context',
    ],
    enabled: true,
  },
  {
    id: 'web',
    label: 'Web search and URL fetch',
    scope: 'meta',
    capabilityIds: ['harness.web.search', 'harness.url.fetch'],
    enabled: true,
  },
  {
    id: 'fleet.read',
    label: 'Fleet targets and rollout status (read-only)',
    scope: 'meta',
    capabilityIds: ['fleet.targets.resolve', 'fleet.rollout.status'],
    enabled: true,
  },
  {
    id: 'fleet.control',
    label: 'Fleet rollout control',
    scope: 'meta',
    capabilityIds: [
      'fleet.rollout.pause',
      'fleet.rollout.resume',
      'fleet.rollout.abort',
      'fleet.rollout.rollback',
    ],
    enabled: true,
  },
  {
    id: 'fleet.architecture',
    label: 'Fleet architecture documents',
    scope: 'meta',
    capabilityIds: [
      'fleet.architecture.list',
      'fleet.architecture.set',
    ],
    enabled: true,
  },
  {
    id: 'fleet.draft',
    label: 'Fleet rollout draft',
    scope: 'meta',
    capabilityIds: [
      'fleet.draft.get',
      'fleet.draft.set',
    ],
    enabled: true,
  },
] as const);

/** Ids of the built-in meta groups, in declaration order. */
export const BUILTIN_META_GROUP_IDS: readonly string[] = BUILTIN_TOOL_GROUPS
  .filter(group => group.scope === 'meta')
  .map(group => group.id);

/** All built-in group ids (meta and external). */
export const BUILTIN_GROUP_IDS: readonly string[] = BUILTIN_TOOL_GROUPS.map(group => group.id);

function cloneGroup(group: ToolGroup): ToolGroup {
  return { ...group, capabilityIds: [...group.capabilityIds] };
}

/** Every meta group starts equipped; external groups keep their own flag. */
export function createDefaultEquippedTools(
  groups: readonly ToolGroup[] = BUILTIN_TOOL_GROUPS,
): EquippedTools {
  const cloned = groups.map(cloneGroup);
  return {
    groups: cloned,
    activeMetaGroupIds: cloned
      .filter(group => group.scope === 'meta' && group.enabled)
      .map(group => group.id),
  };
}

export interface ResetEquippedToolsResult {
  equipped: EquippedTools;
  /** Ids in `toActivate` that match no group. */
  unknownGroupIds: string[];
  /** Ids in `toActivate` that name an external group — reset never owns those. */
  externalGroupIds: string[];
}

/**
 * Replacement semantics (spec.md §6): every meta group not named is
 * deactivated, named meta groups are activated, and external groups keep
 * their state untouched.
 */
export function applyResetEquippedTools(
  equipped: EquippedTools,
  toActivate: readonly string[],
): ResetEquippedToolsResult {
  const requested = new Set(toActivate);
  const unknownGroupIds: string[] = [];
  const externalGroupIds: string[] = [];
  const groups = equipped.groups.map(group => {
    if (group.scope === 'external') {
      // External groups are never touched — not even when named.
      if (requested.has(group.id)) externalGroupIds.push(group.id);
      return cloneGroup(group);
    }
    if (requested.has(group.id)) {
      return { ...cloneGroup(group), enabled: true };
    }
    return { ...cloneGroup(group), enabled: false };
  });
  const known = new Set(equipped.groups.map(group => group.id));
  for (const id of requested) {
    if (!known.has(id)) unknownGroupIds.push(id);
  }
  return {
    equipped: {
      groups,
      activeMetaGroupIds: groups
        .filter(group => group.scope === 'meta' && group.enabled)
        .map(group => group.id),
    },
    unknownGroupIds: unknownGroupIds.sort(),
    externalGroupIds: externalGroupIds.sort(),
  };
}

/** True when the group is active — meta groups follow `enabled`, external too. */
export function isGroupEnabled(equipped: EquippedTools, groupId: string): boolean {
  return equipped.groups.find(group => group.id === groupId)?.enabled === true;
}

/**
 * The capability ids the model may currently call through an enabled group.
 * Use `isCapabilityAvailable` to decide callability: a capability that
 * belongs to no group at all stays available, so a newly catalogued entry
 * does not vanish because nobody grouped it yet.
 */
export function activeCapabilityIds(equipped: EquippedTools): Set<string> {
  const active = new Set<string>();
  for (const group of equipped.groups) {
    if (!group.enabled) continue;
    for (const capabilityId of group.capabilityIds) active.add(capabilityId);
  }
  return active;
}

/** True when the capability may be called: its group is on, or it has no group. */
export function isCapabilityAvailable(equipped: EquippedTools, capabilityId: string): boolean {
  const group = groupForCapability(equipped, capabilityId);
  if (!group) return true;
  return group.enabled;
}

/** The group that owns a capability, if any. */
export function groupForCapability(
  equipped: EquippedTools,
  capabilityId: string,
): ToolGroup | undefined {
  return equipped.groups.find(group => group.capabilityIds.includes(capabilityId));
}

/** The capability ids of a group, or an empty list for an unknown group. */
export function capabilityIdsOfGroup(
  equipped: EquippedTools,
  groupId: string,
): string[] {
  return equipped.groups.find(group => group.id === groupId)?.capabilityIds ?? [];
}

/** A compact, model-readable summary of the equipped set. */
export function describeEquippedTools(equipped: EquippedTools): string {
  const meta = equipped.groups.filter(group => group.scope === 'meta');
  const external = equipped.groups.filter(group => group.scope === 'external');
  const lines: string[] = [];
  for (const group of meta) {
    lines.push(`- ${group.id} (${group.label}): ${group.enabled ? 'equipped' : 'not equipped'} — ${group.capabilityIds.length} capability/capabilities`);
  }
  for (const group of external) {
    lines.push(`- ${group.id} (${group.label}): ${group.enabled ? 'equipped' : 'not equipped'} — external group, managed by its provider`);
  }
  return lines.join('\n');
}

/**
 * The mutable holder for one session's equipped set. The model mutates it
 * through `reset_equipped_tools`; the loop reads it before every step to
 * rebuild the provider-layer declarations.
 */
export interface EquippedToolsController {
  readonly chatSessionId: string;
  get(): EquippedTools;
  set(next: EquippedTools): void;
  /**
   * Replaces the external-scope groups with the given ones, leaving the meta
   * groups untouched. External groups come and go with their providers (an
   * MCP server that stops answering drops out of the pool), so they are
   * synced rather than owned by the model.
   */
  syncExternalGroups(groups: readonly ToolGroup[]): void;
  /** Bumped on every mutation so callers can cache derived values. */
  version(): number;
  subscribe(listener: () => void): () => void;
}

export function createEquippedToolsController(
  chatSessionId: string,
  groups: readonly ToolGroup[] = BUILTIN_TOOL_GROUPS,
): EquippedToolsController {
  let equipped = createDefaultEquippedTools(groups);
  let revision = 0;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    revision += 1;
    for (const listener of listeners) listener();
  };
  return {
    chatSessionId,
    get: () => equipped,
    set(next) {
      equipped = next;
      notify();
    },
    syncExternalGroups(nextGroups) {
      const signature = (groups: readonly ToolGroup[]): string =>
        groups
          .map(group => `${group.id}:${group.enabled ? 1 : 0}:${[...group.capabilityIds].sort().join(',')}`)
          .join('|');
      const current = equipped.groups.filter(group => group.scope === 'external');
      const external = nextGroups.map(cloneGroup);
      if (signature(current) === signature(external)) return;
      const meta = equipped.groups.filter(group => group.scope !== 'external');
      equipped = { ...equipped, groups: [...meta, ...external] };
      notify();
    },
    version: () => revision,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const controllers = new Map<string, EquippedToolsController>();

/** One controller per chat session, so a reset survives the turn it happened in. */
export function getEquippedToolsController(
  chatSessionId: string,
  groups: readonly ToolGroup[] = BUILTIN_TOOL_GROUPS,
): EquippedToolsController {
  const existing = controllers.get(chatSessionId);
  if (existing) return existing;
  const controller = createEquippedToolsController(chatSessionId, groups);
  controllers.set(chatSessionId, controller);
  return controller;
}

export function forgetEquippedToolsController(chatSessionId: string): void {
  controllers.delete(chatSessionId);
}

export function _resetEquippedToolsControllersForTests(): void {
  controllers.clear();
}
