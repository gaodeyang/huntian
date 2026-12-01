/**
 * `memory_propose` / `memory_update` / `memory_recall` / `skill_propose` —
 * the long-term memory tool surface (docs/huntian/huntianAgent.md §memory,
 * §skills).
 *
 * The model never touches the store directly: every write goes through the
 * main-process gates (validation, redaction, dedup, index budget). What the
 * tool layer owns is step 1 — scope resolution — because only here the turn's
 * active hosts are visible. Guessing a scope is worse than refusing, so an
 * unresolvable target is one of three explicit rejections:
 * `no_scope_bound`, `ambiguous_scope`, `scope_not_in_turn`.
 *
 * Harness-local meta tools like todo_write: never catalog capabilities, so
 * codegen and the other agent surfaces never see them.
 */

import { jsonSchema, tool } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';

import { huntianBridge } from '../../../services/huntianBridge';
import type { AgentToolsBundle } from '../capabilityTools';

export const MEMORY_PROPOSE_TOOL_NAME = 'memory_propose';
export const MEMORY_UPDATE_TOOL_NAME = 'memory_update';
export const MEMORY_RECALL_TOOL_NAME = 'memory_recall';
export const SKILL_PROPOSE_TOOL_NAME = 'skill_propose';

export const MEMORY_KINDS = ['fact', 'procedure', 'preference', 'feedback'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** One host the current turn is bound to (a terminal session's identity). */
export interface MemoryTurnHost {
  sessionId?: string;
  hostId?: string;
  hostname?: string;
  label?: string;
  remoteIp?: string | null;
  remoteIpSource?: string | null;
  /** The machine's top-level group — the environment its memory belongs to. */
  environment?: string;
}

export type MemoryScopeRejection =
  | 'no_scope_bound'
  | 'ambiguous_scope'
  | 'scope_not_in_turn'
  | 'no_environment';

export type MemoryScopeResolution =
  | { kind: 'user' }
  | { kind: 'environment'; environment: string }
  | { kind: 'host'; host: MemoryTurnHost }
  | { kind: 'reject'; reason: MemoryScopeRejection; message: string };

const REJECTION_MESSAGES: Record<MemoryScopeRejection, string> = {
  no_scope_bound:
    'No terminal session is bound to this chat, so there is no machine to attach the memory to. Propose with scope "user" for a user-level memory, or ask the user to open a terminal session first.',
  ambiguous_scope:
    'Several hosts are active in this turn and no scope was given. Re-propose with an explicit scope — one of the active hosts by hostname, label, host id or IP — or "user" for a user-level memory. The store never picks a host for you.',
  scope_not_in_turn:
    'The requested scope does not match any host active in this turn. Pass one of the active hosts (hostname, label, host id or IP), or "user".',
  no_environment:
    'This turn has no environment: the machines in it do not belong to a top-level group, or several of them belong to different ones. Propose with scope "user", or name one active host to write to that machine instead.',
};

/**
 * The environment of a turn: the one its active hosts share.
 *
 * Undefined when the turn names no environment at all, or when its hosts are
 * spread over several — an environment is one group, and the store never
 * guesses which one a write belongs to.
 */
export function resolveTurnEnvironment(hosts: MemoryTurnHost[]): string | undefined {
  const environments = new Set(
    hosts.map(host => host.environment).filter((value): value is string => value !== undefined),
  );
  if (environments.size !== 1) return undefined;
  return [...environments][0];
}

/**
 * Step 1 of the write protocol: which partition does this proposal belong to?
 * `scopeArg` is the model's optional `scope` argument — "user", "environment",
 * or a host named by hostId / hostname / label / sessionId / server IP.
 */
export function resolveMemoryScope(
  scopeArg: unknown,
  hosts: MemoryTurnHost[],
): MemoryScopeResolution {
  const raw = typeof scopeArg === 'string' ? scopeArg.trim() : '';
  if (raw.toLowerCase() === 'user') return { kind: 'user' };
  const active = hosts.filter(host => host.hostId || host.hostname || host.sessionId);
  if (raw.toLowerCase() === 'environment') {
    const environment = resolveTurnEnvironment(active);
    if (environment === undefined) {
      return { kind: 'reject', reason: 'no_environment', message: REJECTION_MESSAGES.no_environment };
    }
    return { kind: 'environment', environment };
  }
  if (raw) {
    const needle = raw.toLowerCase();
    const match = active.find(host =>
      (host.hostId !== undefined && host.hostId.toLowerCase() === needle)
      || (host.hostname !== undefined && host.hostname.toLowerCase() === needle)
      || (host.label !== undefined && host.label.toLowerCase() === needle)
      || (host.sessionId !== undefined && host.sessionId.toLowerCase() === needle)
      || (typeof host.remoteIp === 'string' && host.remoteIp.toLowerCase() === needle));
    if (!match) {
      return { kind: 'reject', reason: 'scope_not_in_turn', message: REJECTION_MESSAGES.scope_not_in_turn };
    }
    return { kind: 'host', host: match };
  }
  if (active.length === 0) {
    return { kind: 'reject', reason: 'no_scope_bound', message: REJECTION_MESSAGES.no_scope_bound };
  }
  if (active.length > 1) {
    return { kind: 'reject', reason: 'ambiguous_scope', message: REJECTION_MESSAGES.ambiguous_scope };
  }
  return { kind: 'host', host: active[0] };
}

/** The persistence seam; the main-process memory store owns every file. */
export interface MemoryPersistence {
  propose(input: Parameters<NonNullable<HuntianBridge['huntianMemoryPropose']>>[0]): Promise<HuntianMemoryWriteResult | undefined>;
  update(input: Parameters<NonNullable<HuntianBridge['huntianMemoryUpdate']>>[0]): Promise<HuntianMemoryWriteResult | undefined>;
  recall(query: Parameters<NonNullable<HuntianBridge['huntianMemoryRecall']>>[0]): Promise<{ entries: HuntianMemoryRecallHit[]; reason?: string }>;
  resolveScope(hint: { serverIp?: string | null; hostId?: string; hostname?: string; source?: string; environment?: string }): Promise<HuntianMemoryScope | undefined>;
  proposeSkill(proposal: Parameters<NonNullable<HuntianBridge['huntianSkillsPropose']>>[0]): Promise<{ accepted: boolean; slug?: string; reason?: string; message?: string } | undefined>;
}

/** Adapts the preload surface; unavailable when the bridge methods are absent. */
export function createHuntianMemoryPersistence(): MemoryPersistence | undefined {
  const bridge = huntianBridge.get();
  if (!bridge?.huntianMemoryPropose || !bridge?.huntianMemoryUpdate || !bridge?.huntianMemoryRecall) {
    return undefined;
  }
  const propose = bridge.huntianMemoryPropose;
  const update = bridge.huntianMemoryUpdate;
  const recall = bridge.huntianMemoryRecall;
  const resolveScopeBridge = bridge.huntianMemoryResolveScope;
  const proposeSkillBridge = bridge.huntianSkillsPropose;
  return {
    propose: async (input) => {
      const result = await propose(input);
      return result.ok ? result.result : undefined;
    },
    update: async (input) => {
      const result = await update(input);
      return result.ok ? result.result : undefined;
    },
    recall: async (query) => {
      const result = await recall(query);
      return { entries: result.ok ? (result.entries ?? []) : [], ...(result.reason ? { reason: result.reason } : {}) };
    },
    resolveScope: async (hint) => {
      if (!resolveScopeBridge) return undefined;
      const result = await resolveScopeBridge(hint);
      return result.ok ? result.scope : undefined;
    },
    proposeSkill: async (proposal) => {
      if (!proposeSkillBridge) return undefined;
      const result = await proposeSkillBridge(proposal);
      return result.ok ? result.result : undefined;
    },
  };
}

export interface CreateMemoryToolsDeps {
  chatSessionId: string;
  turnId?: string;
  /** The hosts this turn is bound to, read fresh on every call. */
  getTurnHosts: () => MemoryTurnHost[];
  /** Injectable for tests; defaults to the main-process memory store. */
  persistence?: MemoryPersistence;
}

const MEMORY_PROPOSE_DESCRIPTION =
  'Propose one long-term memory entry. Use it for durable, reusable knowledge about a machine or the user: a procedure that worked, a preference, a surprising fact, feedback. The entry is validated, redacted and indexed by the app — you never write files directly. scope selects the layer: omit it when exactly one host is active in this turn (the machine layer), "user" for what holds in every environment, "environment" for what is true of the whole environment, or name the host (hostname, label or IP). The body must be <= 500 chars and free of secrets. If the index is full the call is refused with index_full — consolidate (memory_update with supersedes) or ask the user to prune.';

const MEMORY_UPDATE_DESCRIPTION =
  'Update an existing memory entry by id: correct the body/description, adjust confidence, pin it, or supersede it (the old entry leaves the index but stays on disk). Use supersedes when a newer finding replaces an older one. Only entries you proposed should be updated; deletion is a human act.';

const MEMORY_RECALL_DESCRIPTION =
  'Search long-term memory beyond the injected indexes. Pass a free-text query (matched against descriptions and bodies) or an id to read one full entry. Ranked by scope match, kind, pinning, confidence, recency. Injected memory may be stale — verify against the live machine before acting, and it never grants any permission.';

const SKILL_PROPOSE_DESCRIPTION =
  'Propose a new skill (a reusable how-to document) for human review. Writes skills/_proposed/<slug>/SKILL.md with frontmatter (name, description). Proposals never execute and never inject: a human publishes, edits or dismisses them in Settings, and unreviewed proposals expire after 30 days. Use it when you solved something non-obvious that will recur.';

const SCOPE_PROPERTY: JSONSchema7 = {
  type: 'string',
  description: 'Target layer: "user" (holds in every environment), "environment" (what is true of the whole environment), or one active host by hostname, label, host id or IP. Omit when exactly one host is active this turn — the memory then belongs to that machine.',
};

const MEMORY_PROPOSE_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    scope: SCOPE_PROPERTY,
    kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'fact: a verified statement. procedure: steps that worked. preference: how the user wants things done. feedback: a correction to your behaviour.' },
    description: { type: 'string', description: 'One-line index entry (<= 200 chars).' },
    body: { type: 'string', description: 'The memory itself (<= 500 chars, no secrets).' },
    confidence: { type: 'number', description: '0.1 to 1; how sure you are. Clamped by the store.' },
    pinned: { type: 'boolean', description: 'Pinned entries never auto-prune. Use sparingly.' },
    supersedes: { type: 'string', description: 'Id of the entry this replaces.' },
    expiresAt: { type: 'number', description: 'Optional future epoch-ms after which the entry leaves the index.' },
    tags: {
      type: 'object',
      properties: {
        hostIds: { type: 'array', items: { type: 'string' } },
        hostnames: { type: 'array', items: { type: 'string' } },
        capabilityIds: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  required: ['kind', 'description', 'body'],
  additionalProperties: false,
};

const MEMORY_UPDATE_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Entry id (mem_...) from an index or a recall hit.' },
    description: { type: 'string' },
    body: { type: 'string' },
    kind: { type: 'string', enum: [...MEMORY_KINDS] },
    confidence: { type: 'number' },
    pinned: { type: 'boolean' },
    supersedes: { type: 'string', description: 'Set to another entry id to replace it; null clears.' },
    expiresAt: { type: 'number' },
    tags: {
      type: 'object',
      properties: {
        hostIds: { type: 'array', items: { type: 'string' } },
        hostnames: { type: 'array', items: { type: 'string' } },
        capabilityIds: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  required: ['id'],
  additionalProperties: false,
};

const MEMORY_RECALL_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Free-text search over descriptions and bodies.' },
    id: { type: 'string', description: 'Read exactly one entry by id (full body).' },
    scope: { type: 'string', description: 'Optional host hint (hostname/label/IP) to bias the scope lookup; "user" searches only user-level memory context, "environment" only the environment layer.' },
    topN: { type: 'number', description: 'Max hits (default from settings).' },
  },
  additionalProperties: false,
};

const SKILL_PROPOSE_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    slug: { type: 'string', description: 'lowercase-kebab directory name, e.g. "rotate-app-logs" (a-z, 0-9, _ , -; <= 64 chars).' },
    content: { type: 'string', description: 'Full SKILL.md markdown. Frontmatter (name/description) is added when missing.' },
    name: { type: 'string', description: 'Human title for the frontmatter.' },
    description: { type: 'string', description: 'One-line summary for the frontmatter and the review list.' },
  },
  required: ['slug', 'content'],
  additionalProperties: false,
};

export interface MemoryProposeInput {
  scope?: string;
  kind: MemoryKind;
  description: string;
  body: string;
  confidence?: number;
  pinned?: boolean;
  supersedes?: string;
  expiresAt?: number | null;
  tags?: { hostIds?: string[]; hostnames?: string[]; capabilityIds?: string[] };
}

/** Renders a write result as the tool-result string the model sees. */
export function formatWriteResult(result: HuntianMemoryWriteResult | undefined, verb: string): string {
  if (!result) {
    return `Memory ${verb} failed: the memory store is unavailable in this window.`;
  }
  if (result.accepted === true) {
    return result.deduped
      ? `Memory ${verb} accepted — an identical entry from the last 24h already exists (id ${result.id}, partition ${result.target}). Nothing was written twice.`
      : `Memory ${verb} accepted (id ${result.id}, partition ${result.target}). It joins the index and is injected in future sessions.`;
  }
  if (result.reason === 'index_full') {
    return `Memory ${verb} refused — index_full. ${result.message}`;
  }
  if (result.reason === 'secret_detected') {
    return `Memory ${verb} refused — the text still contains a secret-like token after redaction. Remove credentials and propose again. Secrets must never enter long-term memory.`;
  }
  return `Memory ${verb} refused (${result.reason}): ${result.message}`;
}

/** Renders recall hits as the tool-result string the model sees. */
export function formatRecallHits(entries: HuntianMemoryRecallHit[], reason?: string): string {
  if (entries.length === 0) {
    return reason === 'unknown_entry'
      ? 'No entry with that id.'
      : 'No memory entries matched.';
  }
  return entries.map(entry => {
    const flags = [
      entry.pinned ? 'pinned' : null,
      entry.superseded ? 'superseded' : null,
    ].filter(Boolean);
    const score = typeof entry.score === 'number' ? ` score ${entry.score.toFixed(2)}` : '';
    const head = `- ${entry.id} [${entry.kind}] (${entry.target}, match ${entry.match}${score}${flags.length ? `, ${flags.join(', ')}` : ''}) conf ${entry.confidence} rev ${entry.rev}: ${entry.description}`;
    return `${head}\n  ${entry.body.split('\n').join('\n  ')}`;
  }).join('\n');
}

function sourceOf(deps: CreateMemoryToolsDeps) {
  return {
    agentId: 'huntian',
    chatSessionId: deps.chatSessionId,
    ...(deps.turnId ? { turnId: deps.turnId } : {}),
  };
}

export function createMemoryProposeTool(deps: CreateMemoryToolsDeps): AgentToolsBundle['tools'][string] {
  return tool({
    description: MEMORY_PROPOSE_DESCRIPTION,
    inputSchema: jsonSchema<MemoryProposeInput>(MEMORY_PROPOSE_INPUT_SCHEMA),
    execute: async (input) => {
      const persistence = deps.persistence ?? createHuntianMemoryPersistence();
      if (!persistence) return formatWriteResult(undefined, 'proposal');
      const resolution = resolveMemoryScope(input.scope, deps.getTurnHosts());
      if (resolution.kind === 'reject') {
        return `Memory proposal refused — ${resolution.reason}. ${resolution.message}`;
      }
      const base = {
        kind: input.kind,
        description: input.description,
        body: input.body,
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.supersedes ? { supersedes: input.supersedes } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
        source: sourceOf(deps),
      };
      if (resolution.kind === 'user') {
        const result = await persistence.propose({ ...base, target: 'user' });
        return formatWriteResult(result, 'proposal');
      }
      if (resolution.kind === 'environment') {
        const result = await persistence.propose({
          ...base,
          target: 'environment',
          environment: resolution.environment,
        });
        return formatWriteResult(result, 'proposal');
      }
      const host = resolution.host;
      const scope = await persistence.resolveScope({
        ...(host.remoteIp ? { serverIp: host.remoteIp } : {}),
        ...(host.hostId ? { hostId: host.hostId } : {}),
        ...(host.hostname ? { hostname: host.hostname } : {}),
        ...(host.remoteIpSource ? { source: host.remoteIpSource } : {}),
        ...(host.environment !== undefined ? { environment: host.environment } : {}),
      });
      if (!scope) {
        return 'Memory proposal failed: the scope could not be resolved (memory store unavailable).';
      }
      const result = await persistence.propose({
        ...base,
        target: scope.scopeKey,
        scope,
        ...(host.environment !== undefined ? { environment: host.environment } : {}),
        ...(host.hostId ? { hostId: host.hostId } : {}),
        ...(host.label || host.hostname ? { hostLabel: host.label || host.hostname } : {}),
      });
      return formatWriteResult(result, 'proposal');
    },
  }) as AgentToolsBundle['tools'][string];
}

export interface MemoryUpdateInput {
  id: string;
  description?: string;
  body?: string;
  kind?: MemoryKind;
  confidence?: number;
  pinned?: boolean;
  supersedes?: string;
  expiresAt?: number | null;
  tags?: { hostIds?: string[]; hostnames?: string[]; capabilityIds?: string[] };
}

export function createMemoryUpdateTool(deps: CreateMemoryToolsDeps): AgentToolsBundle['tools'][string] {
  return tool({
    description: MEMORY_UPDATE_DESCRIPTION,
    inputSchema: jsonSchema<MemoryUpdateInput>(MEMORY_UPDATE_INPUT_SCHEMA),
    execute: async (input) => {
      const persistence = deps.persistence ?? createHuntianMemoryPersistence();
      if (!persistence) return formatWriteResult(undefined, 'update');
      // The turn's environment bounds the edit: an entry of another
      // environment is not this turn's to correct.
      const environment = resolveTurnEnvironment(deps.getTurnHosts());
      const result = await persistence.update({
        id: input.id,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(environment !== undefined ? { environment } : {}),
        actor: 'agent',
      });
      return formatWriteResult(result, 'update');
    },
  }) as AgentToolsBundle['tools'][string];
}

export interface MemoryRecallInput {
  query?: string;
  id?: string;
  scope?: string;
  topN?: number;
}

export function createMemoryRecallTool(deps: CreateMemoryToolsDeps): AgentToolsBundle['tools'][string] {
  return tool({
    description: MEMORY_RECALL_DESCRIPTION,
    inputSchema: jsonSchema<MemoryRecallInput>(MEMORY_RECALL_INPUT_SCHEMA),
    execute: async (input) => {
      const persistence = deps.persistence ?? createHuntianMemoryPersistence();
      if (!persistence) return 'Memory recall failed: the memory store is unavailable in this window.';
      const hosts = deps.getTurnHosts();
      let serverIp: string | undefined;
      let hostname: string | undefined;
      let hostId: string | undefined;
      // "user" means no host hints at all (the store then ranks the user
      // partition first); a named host biases the three-way lookup; unknown
      // names simply produce no host candidates.
      const scopeArg = input.scope?.trim().toLowerCase() ?? '';
      if (scopeArg && scopeArg !== 'user' && scopeArg !== 'environment') {
        const resolution = resolveMemoryScope(scopeArg, hosts);
        if (resolution.kind === 'host') {
          serverIp = resolution.host.remoteIp ?? undefined;
          hostname = resolution.host.hostname;
          hostId = resolution.host.hostId;
        }
      } else if (!scopeArg && !input.id) {
        const resolution = resolveMemoryScope(undefined, hosts);
        if (resolution.kind === 'host') {
          serverIp = resolution.host.remoteIp ?? undefined;
          hostname = resolution.host.hostname;
          hostId = resolution.host.hostId;
        }
      }
      // The environment bounds the search: what another environment learned
      // is not a candidate here.
      const environment = resolveTurnEnvironment(hosts);
      const { entries, reason } = await persistence.recall({
        ...(input.query ? { query: input.query } : {}),
        ...(input.id ? { id: input.id } : {}),
        ...(serverIp ? { serverIp } : {}),
        ...(hostname ? { hostname } : {}),
        ...(hostId ? { hostId } : {}),
        ...(environment !== undefined ? { environment } : {}),
        ...(typeof input.topN === 'number' && input.topN > 0 ? { topN: input.topN } : {}),
      });
      return formatRecallHits(entries, reason);
    },
  }) as AgentToolsBundle['tools'][string];
}

export interface SkillProposeInput {
  slug: string;
  content: string;
  name?: string;
  description?: string;
}

export function createSkillProposeTool(deps: CreateMemoryToolsDeps): AgentToolsBundle['tools'][string] {
  void deps;
  return tool({
    description: SKILL_PROPOSE_DESCRIPTION,
    inputSchema: jsonSchema<SkillProposeInput>(SKILL_PROPOSE_INPUT_SCHEMA),
    execute: async (input) => {
      const persistence = deps.persistence ?? createHuntianMemoryPersistence();
      if (!persistence) return 'Skill proposal failed: the skills store is unavailable in this window.';
      const result = await persistence.proposeSkill({
        slug: input.slug,
        content: input.content,
        ...(input.name ? { name: input.name } : {}),
        ...(input.description ? { description: input.description } : {}),
      });
      if (!result) return 'Skill proposal failed: the skills store is unavailable in this window.';
      if (result.accepted) {
        return `Skill proposal staged at _proposed/${result.slug}/SKILL.md. It does not execute and does not inject — a human reviews it in Settings → AI → Skills (proposals expire after 30 days).`;
      }
      if (result.reason === 'secret_detected') {
        return 'Skill proposal refused — the content contains a secret-like token. Remove credentials and propose again.';
      }
      return `Skill proposal refused (${result.reason ?? 'invalid'}): ${result.message ?? 'check the slug and content.'}`;
    },
  }) as AgentToolsBundle['tools'][string];
}

/** Provider-layer declarations so the self-written loop offers all four tools. */
export function memoryProposeDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: MEMORY_PROPOSE_TOOL_NAME,
    description: MEMORY_PROPOSE_DESCRIPTION,
    inputSchema: MEMORY_PROPOSE_INPUT_SCHEMA,
  };
}

export function memoryUpdateDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: MEMORY_UPDATE_TOOL_NAME,
    description: MEMORY_UPDATE_DESCRIPTION,
    inputSchema: MEMORY_UPDATE_INPUT_SCHEMA,
  };
}

export function memoryRecallDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: MEMORY_RECALL_TOOL_NAME,
    description: MEMORY_RECALL_DESCRIPTION,
    inputSchema: MEMORY_RECALL_INPUT_SCHEMA,
  };
}

export function skillProposeDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: SKILL_PROPOSE_TOOL_NAME,
    description: SKILL_PROPOSE_DESCRIPTION,
    inputSchema: SKILL_PROPOSE_INPUT_SCHEMA,
  };
}
