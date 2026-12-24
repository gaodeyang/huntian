import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { I18nProvider } from '../application/i18n/I18nProvider';
import { PlanResumeBanner } from '../components/ai/PlanResumeBanner';
import { usePlanResumeBanner, endPausedPlan } from '../application/state/usePlanResumeBanner';
import { AgentRuntime } from '../infrastructure/ai/harness/agentRuntime';
import type { AgentEvent } from '../infrastructure/ai/harness/types';
import { initGlobalPlanReconcile, getPlanReconcileReports } from '../infrastructure/ai/harness/orchestration/planReconcile';
import { getGlobalPlanPersistence } from '../infrastructure/ai/harness/policy/planPersistence';
import { createPlanProposeTool, createPlanResumeTool } from '../infrastructure/ai/harness/turnDrivers/policyOps/opsTools/planTools';
import { createAskUserTool } from '../infrastructure/ai/harness/turnDrivers/policyOps/opsTools/askUserTool';
import { validateSurface } from '../infrastructure/ai/harness/turnDrivers/policyOps/opsTools/a2uiSurface';
import ChatMessageList from '../components/ai/ChatMessageList';
import { InteractionCard } from '../components/ai/InteractionCard';
import { TooltipProvider } from '../components/ui/tooltip';
import { requestApproval, resolveApproval } from '../infrastructure/ai/shared/approvalGate';
import { requestInteraction } from '../infrastructure/ai/shared/interaction/gate';
import { stopAgentTurn } from '../infrastructure/ai/harness/agentStop';
import { inspectUnknownStep } from '../infrastructure/ai/harness/orchestration/planInspection';
import { getPlanRecovery } from '../infrastructure/ai/harness/orchestration/planRecovery';
import { globalOpsPlanStore, OpsPlanStore, type OpsPlan } from '../infrastructure/ai/harness/policy/planStore';
import { createPanelPlanRunner } from '../infrastructure/ai/harness/orchestration/panelRunner';
import type { HuntianBridge } from '../infrastructure/ai/agentBridge';

const root = createRoot(document.getElementById('root')!);
const answers: boolean[] = [];
const waitFor = async (matches: () => boolean) => {
  const deadline = Date.now() + 4000;
  while (!matches()) {
    if (Date.now() > deadline) throw new Error(`Unexpected UI: ${document.body.innerText.slice(0, 300)}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

const button = (text: string) => Array.from(document.querySelectorAll('button')).find(el => el.textContent?.trim() === text);

async function inspect() {
  const store = new OpsPlanStore();
  const target = { hostId: 'demo', hostname: 'demo.invalid', host: 'demo' };
  const plan: OpsPlan = {
    id: 'plan-demo', chatSessionId: 'a', status: 'executing', createdAt: 1, updatedAt: 2, goal: 'Demo',
    steps: [{ id: 'upload', title: 'Upload', hosts: ['demo'], dependsOn: [], status: 'failed',
      recovery: { kind: 'unknown', attempted: [target] },
      invocation: { capabilityId: 'sftp.upload', args: { remotePath: '/demo.txt', localPath: 'never-read.txt' } } }],
  };
  store.set(plan);
  const recovery = getPlanRecovery(plan);
  if (recovery?.kind !== 'unknown') throw new Error('Missing unknown recovery');
  const calls: string[] = [];
  const bridge = { aiCapability: async (method: string) => {
    calls.push(method);
    return { ok: true, stat: { type: 'file', sizeKnown: true, size: 128 } };
  } } as unknown as HuntianBridge;
  const session = { ...target, label: 'Demo', connected: true, sessionId: 'synthetic' };
  const context = { chatSessionId: 'a', turnId: 'demo-turn', signal: new AbortController().signal };
  const evidence = await inspectUnknownStep({
    plan, store, recovery, canProceed: () => true, approval: { source: 'huntian' },
    execution: async () => ({
      ...context, permissionMode: 'confirm', resolveSession: async () => session,
      runner: await createPanelPlanRunner({ ...context, bridge, sessions: () => [session], planStore: store }),
    }),
  });
  return { calls, evidence, paused: store.get('a') === plan };
}
let inspection: ReturnType<typeof inspect> | undefined;

const controller = new AbortController();
const runtime = new AgentRuntime({ drivers: [{
  backend: 'policy-ops',
  async run(input, ctx) {
    ctx.emit({ type: 'plan_update', id: 'failed-event', planId: 'failed', itemId: 'plan_failed', status: 'failed',
      items: [{ text: 'Demo', completed: false }] } as AgentEvent);
    await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }));
  },
}] });
function PausedPlan() {
  const state = usePlanResumeBanner('paused', true);
  if (!state?.revision) return null;
  const plan = state.revision;
  return <PlanResumeBanner state={state} disabled onResume={() => { throw new Error('unexpected resume'); }}
    onEnd={async () => {
      await endPausedPlan(plan, runtime, async id => {
        await stopAgentTurn({ chatSessionId: id, abortController: controller });
        await runtime.waitForActiveTurn(id);
      }, () => true);
    }} />;
}
let revisionRun: Promise<string>;
const revisedCommands: string[] = [];
Object.assign(window, { fixture: {
  async reopen() {
    await initGlobalPlanReconcile();
    const plan = globalOpsPlanStore.get('a');
    return { status: plan?.status, version: plan?.revisions?.at(-1)?.version,
      ended: globalOpsPlanStore.get('ended')?.status, resumable: getPlanReconcileReports().some(r => r.resumable) };
  },
  async beginRepair() {
    await initGlobalPlanReconcile();
    globalOpsPlanStore.set({ id: 'revision', chatSessionId: 'a', status: 'executing', createdAt: 1, updatedAt: 2, goal: 'Demo',
      steps: [{ id: 'bad', title: 'Demo', hosts: ['demo'], dependsOn: [], status: 'failed', statusReason: 'exit 2',
        invocation: { capabilityId: 'terminal.execute', args: { command: 'broken' } } }] });
    await waitFor(() => getGlobalPlanPersistence()?.getOwnership('a').state === 'owner');
    const tool = createPlanResumeTool({ chatSessionId: 'a', permissionMode: 'confirm', emit: () => {},
      getRunner: () => ({ toolNameForCapability: () => 'synthetic', lookupToolEntry: () => undefined,
        executeToolCall: async () => { throw new Error('unexpected direct execution'); },
        runToolCall: async call => {
          revisedCommands.push(String(call.args.command));
          return { isError: false, preview: 'ok', output: { type: 'json', value: { exitCode: 0 } } };
        } }) });
    const execute = tool.execute as unknown as (input: unknown, options: unknown) => Promise<string>;
    revisionRun = execute({ repair: { planId: 'revision', stepId: 'bad', version: 1, command: 'corrected', reason: 'Demo repair' } }, { toolCallId: 'repair' });
  },
  async checkForeign() {
    await initGlobalPlanReconcile();
    const plan = globalOpsPlanStore.get('a');
    if (!plan || !getPlanReconcileReports().some(r => r.liveOwner && r.chatSessionId === 'a')) throw new Error('Missing foreign owner');
    if (await endPausedPlan(plan, runtime, async () => { throw new Error('foreign stop'); }, () => true)) throw new Error('Foreign end');
    if (await getGlobalPlanPersistence()!.saveEnd(plan, { ...plan, status: 'aborted' })) throw new Error('Foreign write');
  },
  async approveRepair() {
    await waitFor(() => !!document.querySelector('[data-testid="plan-revision"]') && !!button('Approve'));
    const diff = document.querySelector('[data-testid="plan-revision"]')!.textContent!;
    if (!['v1', 'v2', 'broken', 'corrected'].every(text => diff.includes(text))) throw new Error(diff);
    button('Approve')!.click();
    await waitFor(() => button('Submit decisions')?.disabled === false);
    button('Submit decisions')!.click();
  },
  async finishRepair() {
    const result = await revisionRun;
    if (!result.includes('completed')) throw new Error(result);
    await getGlobalPlanPersistence()!.flush('a');
    return revisedCommands;
  },
  async closePlan() {
    const plan: OpsPlan = {
      id: 'failed', chatSessionId: 'paused', status: 'executing', createdAt: 1, updatedAt: 2, goal: 'Demo',
      steps: [{ id: 'bad', title: 'Demo', hosts: ['demo'], dependsOn: [], status: 'failed' }],
    };
    globalOpsPlanStore.set(plan);
    const ended = { ...plan, id: 'ended', chatSessionId: 'ended' };
    globalOpsPlanStore.set(ended);
    if (!await endPausedPlan(ended, runtime, async () => {}, () => true)) throw new Error('Failed to persist end');
    const turn = runtime.runTurn({ backend: 'policy-ops', chatSessionId: 'paused', sendScopeKey: 'paused',
      userText: 'demo', signal: controller.signal, currentSession: undefined, assistantMsgId: 'msg',
      maxIterations: 1, context: {} as never, ui: {} as never });
    flushSync(() => root.render(<I18nProvider locale="en"><PausedPlan /></I18nProvider>));
    const control = (id: string) => document.querySelector<HTMLButtonElement>('[data-testid="plan-banner-' + id + '"]');
    await waitFor(() => !!control('collapse'));
    control('collapse')!.click();
    await waitFor(() => !!control('expand'));
    if (globalOpsPlanStore.get('paused') !== plan) throw new Error('Collapse mutated plan');
    control('expand')!.click();
    await waitFor(() => !!control('end-button'));
    if (!control('resume-button')?.disabled || control('end-button')!.disabled) throw new Error('Wrong controls');
    control('end-button')!.click();
    await waitFor(() => document.body.innerText.includes('will not be rolled back'));
    control('end-button')!.click();
    await waitFor(() => !control('end-button'));
    const status = globalOpsPlanStore.get('paused')?.status;
    let approvals = 0;
    const propose = createPlanProposeTool({ chatSessionId: 'paused', permissionMode: 'confirm',
      getRunner: () => undefined, emit: () => {}, requestInteraction: async request => {
        approvals++;
        return { interactionId: request.interactionId, status: 'cancelled', answeredAt: Date.now() };
      } });
    const execute = propose.execute as unknown as (input: unknown, options: unknown) => Promise<string>;
    await execute({ goal: 'New', steps: [{ id: 'fresh', title: 'Demo', hosts: ['demo'],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'synthetic' } } }] }, { toolCallId: 'new' });
    await getGlobalPlanPersistence()!.flush('paused');
    return { reason: (await turn).reason, status, approvals, goal: globalOpsPlanStore.get('paused')?.goal };
  },
  inspect() { inspection = inspect(); },
  inspectionResult: () => inspection,
  async approveInspection() {
    await waitFor(() => document.body.innerText.includes('/demo.txt') && !!button('Approve'));
    if (!button('Edit step')?.disabled || document.body.innerText.includes('never-read.txt')) throw new Error('Unexpected approval scope');
    button('Approve')!.click();
    await waitFor(() => button('Submit decisions')?.disabled === false);
    button('Submit decisions')!.click();
    await waitFor(() => !button('Submit decisions'));
  },
  async a2uiCardSafe() {
    try { return await this.a2uiCard(); }
    catch (error) { return 'FIXTURE_ERROR: ' + (error instanceof Error ? error.stack || error.message : String(error)); }
  },
  async a2uiCard() {
    const surface = {
      components: [
        { id: 'title', component: 'Text', text: 'Deploy nginx' },
        { id: 'port', component: 'TextField', label: 'Port', value: { '@path': '/port' } },
        { id: 'mode', component: 'ChoicePicker', label: 'Mode', options: [{ value: 'add', label: 'Add' }, { value: 'replace', label: 'Replace' }], value: { '@path': '/mode' } },
        { id: 'go', component: 'Button', child: 'gotext', action: { event: { name: 'apply' } } },
        { id: 'gotext', component: 'Text', text: 'Apply' },
      ],
      dataModel: { port: 8080, mode: 'add' },
    };
    const invalid = validateSurface('demo', surface);
    if (invalid.length) throw new Error('fixture surface invalid: ' + JSON.stringify(invalid));
    let result: unknown;
    const tool = createAskUserTool({ chatSessionId: 'a', requestInteraction: async request => {
      flushSync(() => root.render(
        <I18nProvider locale='en'><TooltipProvider>
          <InteractionCard request={request} onSubmit={payload => { result = payload; }} />
        </TooltipProvider></I18nProvider>,
      ));
      try {
        await waitFor(() => document.querySelectorAll('[data-testid=a2ui-card] button').length > 0);
      } catch {
        throw new Error('surface never rendered buttons; body=' + document.querySelector('[data-testid=a2ui-card]')!.innerHTML.slice(0, 300));
      }
      await new Promise(r => setTimeout(r, 150));
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid=a2ui-card] button'));
      const apply = buttons.find(b => b.textContent?.includes('Apply'));
      if (!apply) throw new Error('Apply button missing; got: ' + buttons.map(b => b.textContent).join(','));
      apply.click();
      await new Promise(r => setTimeout(r, 120));
      return { interactionId: request.interactionId, status: 'answered', answeredAt: Date.now(),
        value: result && (result as { value: unknown }).value };
    } });
    return (tool.execute as unknown as (i: unknown, o: unknown) => Promise<string>)(
      { question: 'Confirm deployment', surface }, { toolCallId: 'a2ui-demo' });
  },
  select(id: string) {
    flushSync(() => root.render(
      <I18nProvider locale="en"><TooltipProvider>
        <ChatMessageList activeSessionId={id} messages={[]} isStreaming />
      </TooltipProvider></I18nProvider>,
    ));
  },
  ask(id: string) {
    void requestApproval(id, 'terminal_execute', { command: 'synthetic' }, 'a', id === 'timeout' ? 1200 : 15000)
      .then(answer => answers.push(answer));
  },
  question() {
    void requestInteraction({ kind: 'select', title: 'Pick a target', source: 'huntian', persistence: 'turn',
      chatSessionId: 'a', interactionId: 'question', options: [{ label: 'Demo', value: 'demo' }] });
  },
  waitForCard: (show: boolean) => waitFor(() =>
    document.querySelectorAll('[data-approval="once"]').length === Number(show)
    && document.body.innerText.includes('Waiting for your approval') === show),
  waitForQuestion: (show: boolean) => waitFor(() => document.body.innerText.includes('Waiting for your reply') === show
    && document.body.innerText.includes('Pick a target') === show),
  locate() {
    Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Go to request'))!.click();
    if (document.activeElement?.getAttribute('tabindex') !== '-1' || !document.activeElement.querySelector('[data-approval]')) {
      throw new Error('Locate did not focus the neutral approval wrapper');
    }
  },
  click: (action: string) => document.querySelector<HTMLButtonElement>(`[data-approval="${action}"]`)!.click(),
  late: (id: string) => resolveApproval(id, true),
  stop: () => stopAgentTurn({ chatSessionId: 'a' }),
  results: () => answers,
} });
