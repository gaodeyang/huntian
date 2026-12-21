import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { I18nProvider } from '../application/i18n/I18nProvider';
import ChatMessageList from '../components/ai/ChatMessageList';
import { TooltipProvider } from '../components/ui/tooltip';
import { requestApproval, resolveApproval } from '../infrastructure/ai/shared/approvalGate';
import { requestInteraction } from '../infrastructure/ai/shared/interaction/gate';
import { stopAgentTurn } from '../infrastructure/ai/harness/agentStop';
import { inspectUnknownStep } from '../infrastructure/ai/harness/orchestration/planInspection';
import { getPlanRecovery } from '../infrastructure/ai/harness/orchestration/planRecovery';
import { OpsPlanStore, type OpsPlan } from '../infrastructure/ai/harness/policy/planStore';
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

Object.assign(window, { fixture: {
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
