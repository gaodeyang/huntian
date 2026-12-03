/**
 * A ToolRunner for a plan nobody asked a model about.
 *
 * The chat runs a plan through the turn's runner: the model-facing bundle,
 * the turn's middleware chain, the turn's session scope. The fleet panel runs
 * a plan the operator composed, with no turn behind it — so it needs a runner
 * of its own, built from the same catalog tools and the same permission
 * engine, minus everything that only exists to talk to a model (the meta
 * tools, the memory injection, the instructions, the context-budget guard).
 *
 * What it does NOT get is a shortcut past the policy: the calls it replays
 * carry the plan grant the approval issued, and the engine spends it exactly
 * as it does for the chat. A panel rollout is authorized by the card the
 * operator answered, not by the fact that the panel asked.
 */

import type { ExecutorContext, HuntianBridge } from '../../agentBridge';
import type { AIPermissionMode } from '../../types';
import { createAgentToolsFromCatalog } from '../capabilityTools';
import { MiddlewareChain } from '../middleware/chain';
import { createAuditMiddleware } from '../middleware/auditMiddleware';
import { createPermissionMiddleware } from '../middleware/permissionMiddleware';
import { createPlanModeMiddleware } from '../middleware/planModeMiddleware';
import type { MiddlewareBase } from '../middleware/types';
import { createOperatorPermissionEngine } from '../policy/operatorRules';
import type { AuditSink } from '../policy/auditLog';
import { sharedPlanGrantStore, type OpsPlanStore } from '../policy/planStore';
import { createToolRunner, type RunnerToolsBundle, type ToolRunner } from '../turnDrivers/policyOps/toolExecutor';

export interface PanelPlanRunnerOptions {
  bridge: HuntianBridge;
  /**
   * The mode the panel's calls are judged in.
   *
   * The panel does not inherit the chat's global mode: the card the operator
   * answered IS the panel's authority, and the mode default must not become a
   * second way to authorize. 'confirm' is the strict default — a write the
   * card did not cover asks, and the panel's approval channel fails closed,
   * so it does not run.
   */
  permissionMode?: AIPermissionMode;
  /** The session the plan belongs to — the audit trail and the run record key on it. */
  chatSessionId: string;
  turnId: string;
  commandBlocklist?: string[];
  /**
   * The sessions a plan step may touch, read at call time: the rollout dials
   * its machines as it goes, so the scope grows while the run is in flight.
   */
  sessions: () => ExecutorContext['sessions'];
  signal: AbortSignal;
  planStore?: OpsPlanStore;
  audit?: AuditSink;
}

/**
 * Builds the runner a panel rollout replays its frozen invocations through.
 *
 * The permission engine is the operator's own rule set and the same grant
 * store the chat's approvals write to, so a plan approved in one surface is
 * executable in either — and a plan step can never run twice: the grant is
 * one-shot, and a call whose grant is already spent asks the panel for an
 * approval it cannot give, so the call is refused instead of running again
 * under the mode default.
 */
export async function createPanelPlanRunner(options: PanelPlanRunnerOptions): Promise<ToolRunner> {
  const permissionMode = options.permissionMode ?? 'confirm';
  const context = (): ExecutorContext => ({ sessions: options.sessions() });
  const catalog = createAgentToolsFromCatalog(
    options.bridge,
    context,
    options.commandBlocklist,
    permissionMode,
    undefined,
    options.chatSessionId,
  );
  // The catalog alone: a plan the operator composed needs the capabilities,
  // not the tools that exist to negotiate with a model.
  const toolsBundle: RunnerToolsBundle = {
    toolsContext: catalog.toolsContext,
    specByToolName: new Map((catalog.specs ?? []).map(spec => [spec.toolName, spec])),
    buildTools: () => catalog.tools,
    isKnownTool: toolName => toolName in catalog.tools,
  };

  const engine = await createOperatorPermissionEngine({ planGrants: sharedPlanGrantStore });
  const middleware: MiddlewareBase[] = [
    createPermissionMiddleware({
      engine,
      permissionMode,
      // The panel has no live approval channel: the card was answered before
      // the run started. A call the card does not cover is refused, never
      // queued for an answer that will never come.
      requestApproval: async () => false,
    }),
    // The scheduler's replays carry the plan grant key, so they pass the
    // plan-mode gate — but a stray write without one is still blocked while
    // the plan is live.
    createPlanModeMiddleware(options.planStore ? { planStore: options.planStore } : {}),
    ...(options.audit ? [createAuditMiddleware({ audit: options.audit })] : []),
  ];

  return createToolRunner({
    chain: new MiddlewareChain(middleware),
    toolsBundle,
    signal: options.signal,
    chatSessionId: options.chatSessionId,
    turnId: options.turnId,
    permissionMode,
    resolveTarget: (args: Record<string, unknown>) => {
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;
      const info = options.sessions().find(session => session.sessionId === sessionId);
      return {
        sessionId,
        hostId: info?.hostId,
        hostname: info?.hostname,
      };
    },
  });
}
