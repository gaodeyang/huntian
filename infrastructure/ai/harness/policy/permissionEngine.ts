import { extractGrantableShellCommandSegments } from '../../shared/shellCommandGrant';
import { patternMatches, resolveCapabilityId } from '../permissionGrants';
import type { AIPermissionMode } from '../../types';

/**
 * The single permission mode enum shared by the agent and the app
 * (docs/huntian/spec.md §1.2). The legacy app-wide AIPermissionMode maps
 * into it; stage 5 of the engine falls back to this same enum, never to a
 * second parallel one.
 */
export type PermissionMode = 'observer' | 'confirm' | 'accept-edits' | 'bypass';

export function toPermissionMode(mode: AIPermissionMode | PermissionMode): PermissionMode {
  switch (mode) {
    case 'observer': return 'observer';
    case 'confirm': return 'confirm';
    case 'accept-edits': return 'accept-edits';
    case 'bypass': return 'bypass';
    case 'auto': return 'bypass';
    default: return 'confirm';
  }
}

export interface PermissionRule {
  id: string;
  behavior: 'allow' | 'deny' | 'ask';
  /** Capability id, or a tool name that resolves to one. Omit to match any capability. */
  capabilityId?: string;
  /**
   * Target host scope:
   *   'host:<huntianHostId>'  — one saved host
   *   'group:<group/path>'   — every host in the group, nested groups included
   *   a server IP/hostname pattern
   */
  target?: string;
  /** Host ids this rule never applies to (used to exempt a canary from a group rule). */
  exceptHosts?: string[];
  /**
   * Shell command pattern, matched per pipeline segment. DENY/ASK rules match
   * when ANY segment matches; ALLOW rules require EVERY segment to match
   * (an allow must cover the whole command, a deny only needs to catch part).
   */
  commandPattern?: string;
  /** Argument matchers: string values are glob/regex patterns, others compare by equality. */
  args?: Record<string, unknown>;
  /** Restrict to a chat session. */
  chatSessionId?: string;
  /** Free-text reason shown in the UI and written to the audit log. */
  reason?: string;
  /** Higher wins within a stage. Ties break by specificity, then deny-biased. */
  priority?: number;
  /** Shipped default entries; restored on load (docs/huntian/huntianAgent.md §policy). */
  builtin?: boolean;
}

export type SelfCheckVerdict =
  | { verdict: 'ok' }
  | { verdict: 'ask' | 'deny'; reason: string };

export interface ToolSelfCheckContext {
  sessionId?: string;
  hostId?: string;
  mode: PermissionMode;
}

export type ToolSelfCheckFn = (
  args: Record<string, unknown>,
  ctx: ToolSelfCheckContext,
) => SelfCheckVerdict;

/** Capability id → self-check. The literal 'none' opts a tool out explicitly. */
export type SelfCheckRegistry = Record<string, ToolSelfCheckFn | 'none'>;

export interface PlanGrantKey {
  planId: string;
  stepId: string;
  invocationHash: string;
}

/** One-shot grants written when the user approves a plan step (spec.md §2.2). */
export interface PlanGrantStore {
  tryConsume(key: PlanGrantKey): boolean;
  /** Whether a grant exists, without spending it. */
  has?(key: PlanGrantKey): boolean;
}

export class InMemoryPlanGrantStore implements PlanGrantStore {
  private readonly grants = new Set<string>();

  private static keyOf(key: PlanGrantKey): string {
    return `${key.planId}\n${key.stepId}\n${key.invocationHash}`;
  }

  add(key: PlanGrantKey): void {
    this.grants.add(InMemoryPlanGrantStore.keyOf(key));
  }

  /** Matches only the exact frozen invocation and is spent on first use. */
  tryConsume(key: PlanGrantKey): boolean {
    return this.grants.delete(InMemoryPlanGrantStore.keyOf(key));
  }

  has(key: PlanGrantKey): boolean {
    return this.grants.has(InMemoryPlanGrantStore.keyOf(key));
  }

  /** Editing an approved step voids its grant (spec.md §3.1). */
  revoke(key: PlanGrantKey): boolean {
    return this.grants.delete(InMemoryPlanGrantStore.keyOf(key));
  }

  /** Move only the grants computed for a reviewed revision, without re-hashing or duplicating them. */
  takeApprovedPlan(planId: string, staged: InMemoryPlanGrantStore): void {
    this.revokePlan(planId);
    for (const key of staged.grants) {
      if (!key.startsWith(planId + '\n')) continue;
      staged.grants.delete(key);
      this.grants.add(key);
    }
  }

  revokePlan(planId: string): void {
    const prefix = planId + '\n';
    for (const key of this.grants) if (key.startsWith(prefix)) this.grants.delete(key);
  }

  get size(): number {
    return this.grants.size;
  }
}

export interface PermissionCallContext {
  toolName: string;
  /** Resolved on demand when omitted. */
  capabilityId?: string;
  args: Record<string, unknown>;
  policy?: { write?: boolean; bypassesApproval?: boolean; bypassesObserverBlock?: boolean };
  sessionId?: string;
  hostId?: string;
  hostname?: string;
  remoteIp?: string;
  /** Vault group path of the target host, when known (e.g. 'prod/web'). */
  groupPath?: string;
  chatSessionId?: string;
  /** Plugin/MCP-contributed tools get a conservative default self-check. */
  external?: boolean;
  /** Present while executing an approved plan step (Phase 5). */
  plan?: PlanGrantKey;
}

export interface PermissionDecision {
  behavior: 'allow' | 'deny' | 'ask';
  ruleId?: string;
  reason: string;
  /**
   * Where the decision came from. 'self-check' decisions are bypass-immune:
   * neither a stored grant nor a plan grant may satisfy them.
   */
  source: 'self-check' | 'rule' | 'plan-grant' | 'mode';
}

// --- shipped self-checks (bypass-immune, stage 1) ---------------------------

const DESTRUCTIVE_COMMAND_CHECKS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    // rm -rf / and rm -rf /* (flag order and clustering variants).
    pattern: /\brm\s+(?:-\w*r\w*f\w*|-\w*f\w*r\w*|-r\s+-f|-f\s+-r)\s+\/(?:\s|$|\*)/,
    reason: 'Blocked by self-check: recursive forced deletion of the filesystem root.',
  },
  {
    pattern: /\bmkfs(?:\.|\s|$)/,
    reason: 'Blocked by self-check: filesystem format command.',
  },
  {
    pattern: /\bdd\b[^\n;|&]*\bof=\/dev\//,
    reason: 'Blocked by self-check: raw write to a block device.',
  },
  {
    // Classic bash fork bomb: :(){ :|:& };:
    pattern: /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*&\s*\}\s*;?\s*:/,
    reason: 'Blocked by self-check: fork bomb.',
  },
];

export function terminalCommandSelfCheck(
  args: Record<string, unknown>,
  _ctx: ToolSelfCheckContext,
): SelfCheckVerdict {
  const command = typeof args.command === 'string' ? args.command : '';
  if (!command) return { verdict: 'ok' };
  for (const check of DESTRUCTIVE_COMMAND_CHECKS) {
    if (check.pattern.test(command)) return { verdict: 'deny', reason: check.reason };
  }
  return { verdict: 'ok' };
}

/** Top-level remote directories that must never be deleted wholesale. */
const PROTECTED_REMOTE_PATHS: ReadonlySet<string> = new Set([
  '/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/proc',
  '/root', '/run', '/sbin', '/sys', '/usr', '/var',
]);

export function sftpDeleteSelfCheck(
  args: Record<string, unknown>,
  _ctx: ToolSelfCheckContext,
): SelfCheckVerdict {
  const raw = typeof args.path === 'string' ? args.path.trim() : '';
  if (!raw) return { verdict: 'ok' };
  const normalized = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  if (PROTECTED_REMOTE_PATHS.has(normalized)) {
    return { verdict: 'deny', reason: `Blocked by self-check: refusing to delete the system path ${normalized}.` };
  }
  return { verdict: 'ok' };
}

export const BUILTIN_SELF_CHECKS: SelfCheckRegistry = Object.freeze({
  'terminal.execute': terminalCommandSelfCheck,
  'terminal.start': terminalCommandSelfCheck,
  'sftp.delete': sftpDeleteSelfCheck,
});

/** External tools without a declared self-check get this conservative default. */
function conservativeExternalSelfCheck(
  policy: PermissionCallContext['policy'],
): ToolSelfCheckFn {
  return () => (
    policy?.write
      ? { verdict: 'ask', reason: 'External tool with a declared write effect requires approval.' }
      : { verdict: 'ok' }
  );
}

// --- engine ------------------------------------------------------------------

export interface PermissionEngineOptions {
  /** Operator rules; defaults to the shipped builtin DENY set. */
  rules?: readonly PermissionRule[];
  /** Extends (or overrides, including 'none') the builtin self-check registry. */
  selfChecks?: SelfCheckRegistry;
  planGrants?: PlanGrantStore;
  /** accept-edits mode: writes inside an approved scope pass without a card (Phase 5). */
  isScopeApproved?: (call: PermissionCallContext) => boolean;
}

function ruleSpecificity(rule: PermissionRule): number {
  return targetSpecificity(rule.target)
    + (rule.commandPattern ? 1 : 0)
    + (rule.args ? 1 : 0);
}

/**
 * Scope grading for the tie-break inside one stage: a single host is more
 * specific than a group, which is more specific than an IP/hostname pattern.
 */
function targetSpecificity(target: string | undefined): number {
  if (!target) return 0;
  if (target.startsWith('host:')) return 3;
  if (target.startsWith('group:')) return 2;
  return 1;
}

function targetMatches(target: string, call: PermissionCallContext): boolean {
  if (target.startsWith('host:')) {
    return Boolean(call.hostId) && patternMatches(target, call.hostId ?? '');
  }
  if (target.startsWith('group:')) {
    const groupPath = call.groupPath?.trim() ?? '';
    if (!groupPath) return false;
    const ruleGroup = target.slice('group:'.length).trim();
    if (!ruleGroup) return false;
    // Same nested-prefix semantics as the vault group tree: the rule covers
    // the group itself and every group below it.
    return groupPath === ruleGroup || groupPath.startsWith(`${ruleGroup}/`);
  }
  return [call.hostname, call.remoteIp].some(
    value => typeof value === 'string' && value.length > 0 && patternMatches(target, value),
  );
}

function ruleArgsMatch(
  expected: Record<string, unknown>,
  args: Record<string, unknown>,
): boolean {
  for (const [key, pattern] of Object.entries(expected)) {
    const value = args[key];
    if (typeof value === 'undefined') return false;
    if (typeof pattern === 'string') {
      if (!patternMatches(pattern, String(value))) return false;
    } else if (value !== pattern) {
      return false;
    }
  }
  return true;
}

/**
 * Five-stage permission evaluation (docs/huntian/spec.md §2.2, arch.md).
 * The ordering IS the security property:
 *
 *   1. SELF-CHECK (bypass-immune)  2. DENY rules  3. ASK rules
 *   4. ALLOW rules (+ plan grants) 5. mode default
 */
export class PermissionEngine {
  private readonly rules: readonly PermissionRule[];
  private readonly selfChecks: SelfCheckRegistry;
  private readonly planGrants?: PlanGrantStore;
  private readonly isScopeApproved?: (call: PermissionCallContext) => boolean;

  constructor(options: PermissionEngineOptions = {}) {
    this.rules = options.rules ?? BUILTIN_DENY_RULES;
    this.selfChecks = { ...BUILTIN_SELF_CHECKS, ...options.selfChecks };
    if (options.planGrants) this.planGrants = options.planGrants;
    if (options.isScopeApproved) this.isScopeApproved = options.isScopeApproved;
  }

  evaluate(rawCall: PermissionCallContext, mode: AIPermissionMode | PermissionMode): PermissionDecision {
    return this.decide(rawCall, mode, true);
  }

  /**
   * The decision a call would get, without spending a one-shot plan grant.
   * The rollout card previews a batch before the user approves it.
   */
  preview(rawCall: PermissionCallContext, mode: AIPermissionMode | PermissionMode): PermissionDecision {
    return this.decide(rawCall, mode, false);
  }

  private decide(
    rawCall: PermissionCallContext,
    mode: AIPermissionMode | PermissionMode,
    consumeGrants: boolean,
  ): PermissionDecision {
    const resolvedMode = toPermissionMode(mode);
    const call: PermissionCallContext = {
      ...rawCall,
      capabilityId: rawCall.capabilityId ?? resolveCapabilityId(rawCall.toolName),
    };

    // Stage 1 — SELF-CHECK. Always runs, even under bypass; runs before any
    // grant lookup, so no stored grant or plan grant can satisfy it.
    const registered = this.selfChecks[call.capabilityId ?? ''];
    const selfCheck: ToolSelfCheckFn | 'none' | undefined = registered
      ?? (call.external ? conservativeExternalSelfCheck(call.policy) : undefined);
    let selfAskReason: string | undefined;
    if (selfCheck && selfCheck !== 'none') {
      const verdict = selfCheck(call.args, {
        sessionId: call.sessionId,
        hostId: call.hostId,
        mode: resolvedMode,
      });
      if (verdict.verdict === 'deny') {
        return { behavior: 'deny', reason: verdict.reason, source: 'self-check' };
      }
      if (verdict.verdict === 'ask') selfAskReason = verdict.reason;
    }

    // Stage 2 — DENY rules. A DENY overrides every stored grant and plan grant.
    const denied = this.bestMatch(call, 'deny');
    if (denied) {
      return {
        behavior: 'deny',
        ruleId: denied.id,
        reason: denied.reason ?? 'Blocked by a DENY permission rule.',
        source: 'rule',
      };
    }

    // A self-check ASK cannot be downgraded by allow rules, grants, or plan grants.
    if (selfAskReason) {
      return { behavior: 'ask', reason: selfAskReason, source: 'self-check' };
    }

    // Stage 3 — ASK rules.
    const asked = this.bestMatch(call, 'ask');
    if (asked) {
      return {
        behavior: 'ask',
        ruleId: asked.id,
        reason: asked.reason ?? 'A permission rule requires approval for this call.',
        source: 'rule',
      };
    }

    // Stage 4 — ALLOW rules, then one-shot plan grants (spent on first use).
    const allowed = this.bestMatch(call, 'allow');
    if (allowed) {
      return {
        behavior: 'allow',
        ruleId: allowed.id,
        reason: allowed.reason ?? 'Allowed by a permission rule.',
        source: 'rule',
      };
    }
    if (call.plan) {
      const granted = consumeGrants
        ? this.planGrants?.tryConsume(call.plan) === true
        : this.planGrants?.has?.(call.plan) === true;
      if (granted) {
        return {
          behavior: 'allow',
          reason: `Approved plan step ${call.plan.stepId} (frozen invocation).`,
          source: 'plan-grant',
        };
      }
    }

    // Stage 5 — mode default.
    return this.modeDefault(call, resolvedMode);
  }

  private bestMatch(call: PermissionCallContext, behavior: PermissionRule['behavior']): PermissionRule | undefined {
    return this.rules
      .filter(rule => rule.behavior === behavior && ruleMatches(rule, call))
      .sort((a, b) => (
        (b.priority ?? 0) - (a.priority ?? 0)
        || ruleSpecificity(b) - ruleSpecificity(a)
      ))[0];
  }

  private modeDefault(call: PermissionCallContext, mode: PermissionMode): PermissionDecision {
    const write = call.policy?.write === true;
    switch (mode) {
      case 'observer':
        if (write && !call.policy?.bypassesObserverBlock) {
          return { behavior: 'deny', reason: 'Observer mode blocks write operations.', source: 'mode' };
        }
        return { behavior: 'allow', reason: 'Read-only operations are permitted in observer mode.', source: 'mode' };
      case 'confirm':
        if (write && !call.policy?.bypassesApproval) {
          return { behavior: 'ask', reason: 'Write operations require approval in confirm mode.', source: 'mode' };
        }
        return { behavior: 'allow', reason: 'Permitted in confirm mode.', source: 'mode' };
      case 'accept-edits':
        if (write && !call.policy?.bypassesApproval && !this.isScopeApproved?.(call)) {
          return { behavior: 'ask', reason: 'Writes outside an approved scope require approval.', source: 'mode' };
        }
        return { behavior: 'allow', reason: 'Permitted in accept-edits mode.', source: 'mode' };
      case 'bypass':
        return { behavior: 'allow', reason: 'Bypass mode permits the operation.', source: 'mode' };
      default:
        return { behavior: 'ask', reason: 'Unknown permission mode; asking to be safe.', source: 'mode' };
    }
  }
}

export function ruleMatches(rule: PermissionRule, call: PermissionCallContext): boolean {
  if (rule.capabilityId && rule.capabilityId !== '*') {
    const capabilityId = call.capabilityId ?? resolveCapabilityId(call.toolName);
    if (resolveCapabilityId(rule.capabilityId) !== capabilityId) return false;
  }
  if (rule.chatSessionId && rule.chatSessionId !== call.chatSessionId) return false;
  if (rule.target && !targetMatches(rule.target, call)) return false;
  if (rule.exceptHosts?.length && call.hostId && rule.exceptHosts.includes(call.hostId)) return false;
  if (rule.commandPattern) {
    const command = typeof call.args.command === 'string' ? call.args.command : '';
    if (!command) return false;
    const segments = extractGrantableShellCommandSegments(command);
    if (segments.length === 0) return false;
    const pattern = rule.commandPattern;
    if (rule.behavior === 'allow') {
      // An allow must cover the whole command.
      if (!segments.every(segment => patternMatches(pattern, segment))) return false;
    } else if (!segments.some(segment => patternMatches(pattern, segment))) {
      // A deny/ask only needs to catch one segment.
      return false;
    }
  }
  if (rule.args && !ruleArgsMatch(rule.args, call.args)) return false;
  return true;
}

/**
 * The shipped default DENY set (docs/huntian/huntianAgent.md §policy).
 * Missing builtin entries are restored on load by permissionRules.ts.
 */
export const BUILTIN_DENY_RULES: readonly PermissionRule[] = Object.freeze([
  {
    id: 'builtin-destructive-fs',
    behavior: 'deny',
    builtin: true,
    commandPattern: 'rm -rf / *',
    reason: 'Destructive filesystem op',
  },
  {
    id: 'builtin-mkfs',
    behavior: 'deny',
    builtin: true,
    commandPattern: 'mkfs*',
    reason: 'Filesystem format',
  },
  {
    id: 'builtin-dd-device',
    behavior: 'deny',
    builtin: true,
    commandPattern: 'dd *of=/dev/*',
    reason: 'Raw write to a block device',
  },
  {
    id: 'builtin-fork-bomb',
    behavior: 'deny',
    builtin: true,
    commandPattern: '/^:\\s*\\(\\s*\\)/',
    reason: 'Fork bomb',
  },
]);
