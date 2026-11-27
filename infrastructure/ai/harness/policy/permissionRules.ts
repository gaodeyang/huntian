import { BUILTIN_DENY_RULES, ruleMatches, type PermissionRule } from './permissionEngine';
import { createPermissionGrantId } from '../permissionGrants';

/**
 * Pure rule-set management for PermissionRule[] (docs/huntian/spec.md §2.1,
 * huntianAgent.md §policy). Persistence lands in Phase 10 with the
 * HuntianAgent data home (`policy/rules.json`); everything here is the
 * load/save-agnostic logic the store and the Settings UI both need.
 */

const VALID_BEHAVIORS = new Set(['allow', 'deny', 'ask']);

export function sanitizePermissionRules(raw: unknown): PermissionRule[] {
  if (!Array.isArray(raw)) return [];
  const result: PermissionRule[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const behavior = typeof record.behavior === 'string' ? record.behavior : '';
    if (!VALID_BEHAVIORS.has(behavior)) continue;

    const rule: PermissionRule = {
      id: typeof record.id === 'string' && record.id.trim()
        ? record.id.trim().slice(0, 64)
        : createPermissionGrantId(),
      behavior: behavior as PermissionRule['behavior'],
    };
    if (typeof record.capabilityId === 'string' && record.capabilityId.trim()) {
      rule.capabilityId = record.capabilityId.trim();
    }
    if (typeof record.target === 'string' && record.target.trim()) {
      rule.target = record.target.trim();
    }
    if (Array.isArray(record.exceptHosts)) {
      const exceptHosts = record.exceptHosts
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map((value) => value.trim());
      if (exceptHosts.length > 0) rule.exceptHosts = exceptHosts;
    }
    if (typeof record.commandPattern === 'string' && record.commandPattern.trim()) {
      rule.commandPattern = record.commandPattern.trim();
    }
    if (typeof record.chatSessionId === 'string' && record.chatSessionId.trim()) {
      rule.chatSessionId = record.chatSessionId.trim();
    }
    if (typeof record.reason === 'string' && record.reason.trim()) {
      rule.reason = record.reason.trim().slice(0, 240);
    }
    if (typeof record.priority === 'number' && Number.isFinite(record.priority)) {
      rule.priority = record.priority;
    }
    if (record.builtin === true) rule.builtin = true;
    if (record.args && typeof record.args === 'object' && !Array.isArray(record.args)) {
      const args: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record.args as Record<string, unknown>)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          args[key] = value;
        }
      }
      if (Object.keys(args).length > 0) rule.args = args;
    }
    result.push(rule);
  }
  return result;
}

/**
 * A missing builtin entry is restored on load — unless it was removed via a
 * confirmed deletion, which is remembered as a tombstone id (`removedBuiltins`
 * in rules.json, Phase 10). Restoration targets accidental loss (corruption,
 * hand edits), not deliberate operator decisions.
 */
export function restoreBuiltinRules(
  rules: readonly PermissionRule[],
  options: { removedBuiltinIds?: Iterable<string> } = {},
): PermissionRule[] {
  const result = [...rules];
  const byId = new Set(rules.map(rule => rule.id));
  const removed = new Set(options.removedBuiltinIds ?? []);
  for (const builtin of BUILTIN_DENY_RULES) {
    if (!byId.has(builtin.id) && !removed.has(builtin.id)) result.push({ ...builtin });
  }
  return result;
}

export interface BuiltinDeletionResult {
  rules: PermissionRule[];
  /** Tombstone ids to persist so the deletion survives load-time restoration. */
  removedBuiltinIds: string[];
  /** Written to the audit log by the caller; deletion never happens silently. */
  auditRecord: {
    ruleId: string;
    action: 'builtin-deny-removed';
    /** Snapshot of the demoted entry (builtin: false) for the audit trail. */
    removedRule: PermissionRule;
    reason?: string;
    at: number;
  };
}

/**
 * Deleting a builtin requires an explicit confirm; the entry is removed with
 * `builtin: false` recorded in the audit trail rather than disappearing
 * silently, and its id becomes a tombstone so restoration skips it.
 */
export function deleteBuiltinRule(
  rules: readonly PermissionRule[],
  ruleId: string,
  options: { confirmed: boolean; reason?: string; removedBuiltinIds?: Iterable<string> },
): BuiltinDeletionResult | { error: 'not-confirmed' | 'not-found' } {
  if (!options.confirmed) return { error: 'not-confirmed' };
  const target = rules.find(rule => rule.id === ruleId);
  if (!target || target.builtin !== true) return { error: 'not-found' };
  const removedBuiltinIds = [...new Set([...(options.removedBuiltinIds ?? []), ruleId])];
  return {
    rules: rules.filter(rule => rule.id !== ruleId),
    removedBuiltinIds,
    auditRecord: {
      ruleId,
      action: 'builtin-deny-removed',
      removedRule: { ...target, builtin: false },
      ...(options.reason ? { reason: options.reason } : {}),
      at: Date.now(),
    },
  };
}

export interface ShadowedRule {
  ruleId: string;
  shadowedBy: string;
}

/**
 * Conflict detection at save time: a rule fully shadowed by a broader
 * higher-priority DENY is flagged (not rejected — the operator may still
 * want it recorded). Shadowing is approximated structurally: the DENY must
 * be at least as broad on every dimension and outrank the rule.
 */
export function detectShadowedRules(rules: readonly PermissionRule[]): ShadowedRule[] {
  const denies = rules.filter(rule => rule.behavior === 'deny');
  const shadowed: ShadowedRule[] = [];
  for (const rule of rules) {
    if (rule.behavior === 'deny') continue;
    for (const deny of denies) {
      if (deny.id === rule.id) continue;
      if ((deny.priority ?? 0) <= (rule.priority ?? 0)) continue;
      if (!denyIsBroader(deny, rule)) continue;
      // The DENY must actually be capable of matching what the rule matches.
      shadowed.push({ ruleId: rule.id, shadowedBy: deny.id });
      break;
    }
  }
  return shadowed;
}

function fieldIsBroaderOrEqual(
  denyValue: string | undefined,
  ruleValue: string | undefined,
): boolean {
  if (denyValue === undefined) return true;
  if (denyValue === '*') return true;
  return ruleValue !== undefined && denyValue === ruleValue;
}

function denyIsBroader(deny: PermissionRule, rule: PermissionRule): boolean {
  if (!fieldIsBroaderOrEqual(deny.capabilityId, rule.capabilityId)) return false;
  if (!fieldIsBroaderOrEqual(deny.target, rule.target)) return false;
  if (!fieldIsBroaderOrEqual(deny.commandPattern, rule.commandPattern)) return false;
  if (!fieldIsBroaderOrEqual(deny.chatSessionId, rule.chatSessionId)) return false;
  if (deny.args) {
    if (!rule.args) return false;
    for (const [key, value] of Object.entries(deny.args)) {
      if (rule.args[key] !== value) return false;
    }
  }
  // An exemption narrows the DENY: it only covers the rule when every host it
  // exempts is exempted by the rule too.
  for (const host of deny.exceptHosts ?? []) {
    if (!(rule.exceptHosts ?? []).includes(host)) return false;
  }
  // A capability-wide DENY with no selectors shadows everything it outranks;
  // a DENY with a commandPattern only shadows rules that also select commands.
  return true;
}

/**
 * Sanity check used by the Settings UI: does a candidate rule match a sample
 * call? Exposed so the UI can preview rule effects without re-implementing
 * the engine's matcher.
 */
export function ruleMatchesSample(
  rule: PermissionRule,
  sample: Parameters<typeof ruleMatches>[1],
): boolean {
  return ruleMatches(rule, sample);
}
