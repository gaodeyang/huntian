/**
 * Operator-owned permission rules (`HuntianAgent/policy/rules.json`).
 *
 * The main process owns the file (electron/bridges/ai/huntianAgent/policyRules.cjs);
 * the renderer only reads it through the preload bridge. Until this loader
 * existed the permission engine ran on the shipped builtin DENY set alone, so
 * every rule an operator wrote on disk was inert — a DENY rule was a comment.
 *
 * The file is sanitized again on the renderer side: it can be hand-edited
 * between the main-process write and the next read, and the engine must never
 * evaluate a rule shape it does not understand.
 */

import { huntianBridge } from '../../../services/huntianBridge';
import {
  PermissionEngine,
  type PermissionRule,
  type PlanGrantStore,
  type SelfCheckRegistry,
} from './permissionEngine';
import { restoreBuiltinRules, sanitizePermissionRules } from './permissionRules';

export interface OperatorRuleSet {
  rules: PermissionRule[];
  /**
   * The rule file could not be read (missing bridge, IO error, malformed
   * payload). The shipped builtin DENY set is in force instead — the engine
   * must never fall back to "no rules".
   */
  degraded: boolean;
}

/** A burst of subagents spawned in one turn shares a single file read. */
const RULE_CACHE_TTL_MS = 5_000;

let cached: { at: number; ruleSet: OperatorRuleSet } | undefined;
let inFlight: Promise<OperatorRuleSet> | undefined;

function builtinFallback(): OperatorRuleSet {
  return { rules: restoreBuiltinRules([], {}), degraded: true };
}

async function readOperatorRules(): Promise<OperatorRuleSet> {
  const bridge = huntianBridge.get();
  if (!bridge?.huntianPolicyLoad) return builtinFallback();
  try {
    const result = await bridge.huntianPolicyLoad();
    if (!result?.ok || !Array.isArray(result.rules)) return builtinFallback();
    const sanitized = sanitizePermissionRules(result.rules);
    return {
      rules: restoreBuiltinRules(sanitized, {
        removedBuiltinIds: result.removedBuiltins ?? [],
      }),
      degraded: false,
    };
  } catch {
    return builtinFallback();
  }
}

/**
 * The rule set the permission engine must evaluate against. Never returns an
 * empty list: a read failure degrades to the shipped builtin DENY set.
 */
export async function loadOperatorRules(
  options: { force?: boolean } = {},
): Promise<OperatorRuleSet> {
  const now = Date.now();
  if (!options.force && cached && now - cached.at < RULE_CACHE_TTL_MS) {
    return cached.ruleSet;
  }
  if (inFlight) return inFlight;
  inFlight = readOperatorRules()
    .then((ruleSet) => {
      cached = { at: Date.now(), ruleSet };
      return ruleSet;
    })
    .finally(() => {
      inFlight = undefined;
    });
  return inFlight;
}

export function _resetOperatorRuleCacheForTests(): void {
  cached = undefined;
  inFlight = undefined;
}

/**
 * The permission engine the harness runs on: the operator's rule set, not the
 * shipped builtin set. Every agent surface builds its engine here, so a rule
 * written on disk can never be inert.
 */
export async function createOperatorPermissionEngine(
  options: {
    planGrants?: PlanGrantStore;
    selfChecks?: SelfCheckRegistry;
  } = {},
): Promise<PermissionEngine> {
  const ruleSet = await loadOperatorRules();
  return new PermissionEngine({
    rules: ruleSet.rules,
    ...(options.planGrants ? { planGrants: options.planGrants } : {}),
    ...(options.selfChecks ? { selfChecks: options.selfChecks } : {}),
  });
}
