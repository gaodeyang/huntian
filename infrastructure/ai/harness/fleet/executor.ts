import type { ExecutorContext, HuntianBridge } from '../../agentBridge';
import { executeTerminalExecute } from '../../shared/toolExecutors';
import type { AIPermissionMode } from '../../types';
import { redactSecretsForModel } from '../modelSecretRedaction';
import type {
  PermissionDecision,
  PermissionEngine,
  PlanGrantKey,
} from '../policy/permissionEngine';
import { DEFAULT_FLEET_MAX_CONCURRENCY } from './sessionPool';
import { mapWithConcurrency } from './semaphore';
import type { FleetSessionHandle, FleetSessionProvider } from './sessionPool';
import type { FleetRunStore } from './runStore';
import type { FleetHostResult, FleetTarget } from './types';

/** Captured output per stream. Longer output is truncated before it is stored. */
export const MAX_FLEET_OUTPUT_CHARS = 4000;

/** The approval the batch asks for — one card, not one per machine. */
export interface FleetApprovalRequest {
  command: string;
  /** The machines the approval covers. */
  hosts: Array<{ hostId: string; hostname: string; label: string }>;
  reason: string;
}

export interface FleetExecutorOptions {
  bridge: HuntianBridge;
  permissionEngine: PermissionEngine;
  permissionMode: AIPermissionMode;
  chatSessionId?: string;
  commandBlocklist?: string[];
  /** The user's own scope; the fleet session is appended to it. */
  getExecutorContext?: () => ExecutorContext;
  /** Per-machine plan grant key, when the run executes an approved plan step. */
  planKeyFor?: (target: FleetTarget) => PlanGrantKey | undefined;
  /** One approval for the whole batch. */
  requestApproval?: (request: FleetApprovalRequest) => Promise<boolean>;
  /** The run the results belong to; the per-machine state is written live. */
  runStore?: FleetRunStore;
  runId?: string;
  /** Called as each machine finishes, so a live card can follow the rollout. */
  onResult?: (result: FleetHostResult) => void;
  /** Concurrent command executions (default 8). */
  maxConcurrency?: number;
  now?: () => number;
}

export interface FleetExecutionRequest {
  command: string;
  targets: readonly FleetTarget[];
  signal?: AbortSignal;
  /**
   * Close the fleet sessions when the batch ends (default true). The pool
   * owns the sessions it opened; the user's own sessions are never touched.
   */
  releaseSessions?: boolean;
}

export interface FleetExecutionResult {
  results: FleetHostResult[];
  /** False when the batch approval was refused — nothing ran. */
  approved: boolean;
}

function truncateOutput(value: string | undefined): string {
  const redacted = redactSecretsForModel(value ?? '');
  if (redacted.length <= MAX_FLEET_OUTPUT_CHARS) return redacted;
  const dropped = redacted.length - MAX_FLEET_OUTPUT_CHARS;
  return `${redacted.slice(0, MAX_FLEET_OUTPUT_CHARS)}\n[truncated ${dropped} chars]`;
}

function baseResult(
  target: FleetTarget,
  status: FleetHostResult['status'],
  extra: Partial<FleetHostResult> = {},
): FleetHostResult {
  return {
    hostId: target.hostId,
    hostname: target.hostname,
    label: target.label,
    ...(target.groupPath ? { groupPath: target.groupPath } : {}),
    status,
    exitCode: null,
    stdout: '',
    stderr: '',
    durationMs: 0,
    ...extra,
  };
}

function buildExecutorContext(
  deps: FleetExecutorOptions,
  handle: FleetSessionHandle,
): ExecutorContext {
  const base = deps.getExecutorContext?.() ?? { sessions: [] };
  return {
    ...base,
    sessions: [
      ...base.sessions,
      {
        sessionId: handle.sessionId,
        hostId: handle.hostId,
        hostname: handle.hostname,
        label: handle.label,
        protocol: 'ssh',
        connected: true,
      },
    ],
  };
}

/**
 * Runs one command across a set of machines.
 *
 * The permission pre-flight happens before any machine is touched: a DENY
 * machine is recorded and skipped, and the machines that still need an
 * approval ask once for the whole batch. Only then does the fleet dial.
 */
export async function executeFleetCommand(
  deps: FleetExecutorOptions & { sessions: FleetSessionProvider },
  request: FleetExecutionRequest,
): Promise<FleetExecutionResult> {
  const now = deps.now ?? (() => Date.now());
  const targets = [...request.targets];
  const byHost = new Map<string, FleetHostResult>();
  const record = (result: FleetHostResult): void => {
    byHost.set(result.hostId, result);
    deps.onResult?.(result);
    if (deps.runStore && deps.runId) {
      deps.runStore.recordHostResult(deps.runId, result);
    }
  };

  const decisions = targets.map(target => {
    // The grant key is resolved once: looking it up twice would spend the
    // one-shot grant on the first lookup and lose it on the second.
    const plan = deps.planKeyFor?.(target);
    return {
      target,
      decision: deps.permissionEngine.evaluate(
        {
          toolName: 'terminal.execute',
          capabilityId: 'terminal.execute',
          args: { command: request.command },
          hostId: target.hostId,
          hostname: target.hostname,
          ...(target.groupPath ? { groupPath: target.groupPath } : {}),
          ...(deps.chatSessionId ? { chatSessionId: deps.chatSessionId } : {}),
          ...(plan ? { plan } : {}),
        },
        deps.permissionMode,
      ),
    };
  });

  for (const { target, decision } of decisions) {
    if (decision.behavior !== 'deny') continue;
    record(baseResult(target, 'denied', {
      reason: decision.reason,
      finishedAt: now(),
    }));
  }

  const asking = decisions.filter(entry => entry.decision.behavior === 'ask');
  let approved = true;
  if (asking.length > 0) {
    approved = deps.requestApproval
      ? await deps.requestApproval({
        command: request.command,
        hosts: asking.map(entry => ({
          hostId: entry.target.hostId,
          hostname: entry.target.hostname,
          label: entry.target.label,
        })),
        reason: asking[0].decision.reason,
      })
      : false;
    if (!approved) {
      for (const { target } of asking) {
        record(baseResult(target, 'skipped', {
          reason: 'The approval was declined.',
          finishedAt: now(),
        }));
      }
      finishRun(deps, byHost, targets.length, 'aborted');
      return { results: orderResults(targets, byHost), approved: false };
    }
  }

  const runnable = decisions.filter(entry =>
    entry.decision.behavior === 'allow'
    // The batch approval covers the machines that asked for it.
    || (entry.decision.behavior === 'ask' && approved));
  try {
    await mapWithConcurrency(
      runnable,
      deps.maxConcurrency ?? DEFAULT_FLEET_MAX_CONCURRENCY,
      entry => executeOnHost(deps, request, entry.target, now, record),
    );
  } finally {
    // The pool opened the sessions; the batch closes them on every path.
    if (request.releaseSessions !== false && deps.sessions.releaseAll) {
      await deps.sessions.releaseAll();
    }
  }

  finishRun(deps, byHost, targets.length, 'completed');
  return { results: orderResults(targets, byHost), approved: true };
}

/** The results in the order the machines were targeted. */
function orderResults(
  targets: readonly FleetTarget[],
  byHost: Map<string, FleetHostResult>,
): FleetHostResult[] {
  return targets
    .map(target => byHost.get(target.hostId))
    .filter((result): result is FleetHostResult => result !== undefined);
}

function finishRun(
  deps: FleetExecutorOptions,
  byHost: Map<string, FleetHostResult>,
  targetCount: number,
  fallback: 'completed' | 'aborted',
): void {
  if (!deps.runStore || !deps.runId) return;
  const results = [...byHost.values()];
  const allSucceeded = results.length === targetCount
    && results.every(result => result.status === 'succeeded');
  deps.runStore.finishRun(deps.runId, allSucceeded ? 'completed' : (fallback === 'completed' ? 'failed' : fallback));
}

async function executeOnHost(
  deps: FleetExecutorOptions & { sessions: FleetSessionProvider },
  request: FleetExecutionRequest,
  target: FleetTarget,
  now: () => number,
  record: (result: FleetHostResult) => void,
): Promise<FleetHostResult> {
  const startedAt = now();
  const acquired = await deps.sessions.acquire(target, { signal: request.signal });
  if (acquired.ok === false) {
    const status: FleetHostResult['status'] =
      acquired.reason === 'unreachable' ? 'unreachable'
        : acquired.reason === 'auth-required' ? 'auth-required'
          : acquired.reason === 'cancelled' ? 'skipped'
            : 'error';
    const failure = baseResult(target, status, {
      reason: acquired.message,
      durationMs: now() - startedAt,
      startedAt,
      finishedAt: now(),
    });
    record(failure);
    return failure;
  }

  const handle = acquired.session;
  if (deps.runStore && deps.runId) {
    deps.runStore.markRunning(deps.runId, target.hostId);
  }
  const outcome = await executeTerminalExecute(
    {
      bridge: deps.bridge,
      context: buildExecutorContext(deps, handle),
      permissionMode: deps.permissionMode,
      ...(deps.commandBlocklist ? { commandBlocklist: deps.commandBlocklist } : {}),
      ...(deps.chatSessionId ? { chatSessionId: deps.chatSessionId } : {}),
    },
    { sessionId: handle.sessionId, command: request.command },
  );

  const finishedAt = now();
  const stdout = truncateOutput(outcome.data?.stdout);
  const stderr = truncateOutput(outcome.data?.stderr);
  const exitCode = outcome.data?.exitCode ?? null;

  if (outcome.ok === false) {
    const failure = baseResult(target, 'error', {
      exitCode,
      stdout,
      stderr,
      reason: outcome.error,
      durationMs: finishedAt - startedAt,
      startedAt,
      finishedAt,
    });
    record(failure);
    return failure;
  }

  const succeeded = exitCode === 0;
  const result = baseResult(target, succeeded ? 'succeeded' : 'failed', {
    exitCode,
    stdout,
    stderr,
    ...(succeeded ? {} : { reason: `Command exited with code ${exitCode ?? 'unknown'}.` }),
    durationMs: finishedAt - startedAt,
    startedAt,
    finishedAt,
  });
  record(result);
  return result;
}

/**
 * The permission decisions a batch would make, without dialing anything and
 * without spending a one-shot plan grant. The rollout card uses it to show
 * what will run before the user approves.
 */
export function previewFleetPermissions(
  deps: Pick<FleetExecutorOptions, 'permissionEngine' | 'permissionMode' | 'chatSessionId' | 'planKeyFor'>,
  command: string,
  targets: readonly FleetTarget[],
): Array<{ target: FleetTarget; decision: PermissionDecision }> {
  return targets.map(target => {
    const plan = deps.planKeyFor?.(target);
    return {
      target,
      decision: deps.permissionEngine.preview(
        {
          toolName: 'terminal.execute',
          capabilityId: 'terminal.execute',
          args: { command },
          hostId: target.hostId,
          hostname: target.hostname,
          ...(target.groupPath ? { groupPath: target.groupPath } : {}),
          ...(deps.chatSessionId ? { chatSessionId: deps.chatSessionId } : {}),
          ...(plan ? { plan } : {}),
        },
        deps.permissionMode,
      ),
    };
  });
}
