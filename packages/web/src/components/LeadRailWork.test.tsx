// @vitest-environment jsdom
import { openWire } from '../transport/fake-wire';
import { type RpcOutput, type SessionId, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { LeadRail } from './LeadRail';
import type { RunningAgent } from './lead-chat-state';
type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };
const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const sliceId = (n: number) => `${n.toString(16)}b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f` as SliceId;
const held = (code: string, reason: string) => ({ hold: { code, reason, since: 0 } });
/** A slice as the `workRail` view carries it. */
const railSlice = (n: number, title: string, over: object = {}) => ({
  sliceId: sliceId(n), milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Rail', sliceCode: `M6-${n}`, title, state: 'active', hold: null, nextRetryAt: null,
  currentStep: null, workflowSlug: 'feature', queuedSeq: null, updatedAt: 0, ...over,
});
const GATES = [{ releaseId: 'r3', milestoneCode: 'M6', milestoneTitle: 'Rail', version: 'v3.14.0', updatedAt: 0 }];
const AGENT: RunningAgent = { sessionId: '22222222-3333-4444-8555-666666666666' as SessionId, agent: 'Coder', title: 'Fix the parser', kind: 'worker', state: 'running', startedAt: 0, endedAt: null };
const WORK = {
  active: [
    railSlice(1, 'Composer', { currentStep: 'build' }),
    railSlice(2, 'Retry one', { nextRetryAt: 5, currentStep: 'test' }),
    railSlice(3, 'Gated one', held('waiting_owner', 'Ready for review')),
  ],
  queued: [], recent: [], playbooks: [], gates: GATES,
};
const roots: Root[] = [];
afterEach(() => { act(() => roots.splice(0).forEach((root) => root.unmount())); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.useRealTimers(); });

type Fed = { readonly work: object; readonly needs: RpcOutput<'chat.inbox'>['needs']; readonly agents: readonly RunningAgent[] };
const BUSY: Fed = { work: WORK, needs: [{ id: 'n1', sessionId: null, sliceId: sliceId(3), title: 'Approve the gate', at: 0 }], agents: [AGENT] };

/** The docked rail on a fake wire, with the work rail view sent. */
function renderRail(fed: Fed = BUSY) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 1280px)', media: query, addEventListener() {}, removeEventListener() {} }));
  const { sent, events, socket } = openWire<Sent>();
  const opened: SliceId[] = [];
  const agents: string[] = [];
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider><LeadRail
        projectId="p1" needs={fed.needs} leadChats={[]} runningAgents={fed.agents}
        onOpenChat={() => undefined} onOpenAgent={(agent) => void agents.push(agent.title)} onOpenSlice={(id) => void opened.push(id)} onOpenPlaybook={() => undefined}
      /></TooltipProvider>
    </TransportProvider>,
  ));
  const patch = (name: string, value: object) => {
    const subId = sent.find((message) => message.view?.name === name)?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name, value } })));
  };
  patch('workRail', fed.work);
  return { sent, opened, agents };
}
const rail = () => document.querySelector('aside[aria-label="Lead panel"]');
const section = (title: string) => rail()?.querySelector(`section[aria-label="${title}"]`);
const rows = (title: string) => Array.from(section(title)?.querySelectorAll<HTMLElement>('[role="button"]') ?? []);
const texts = (title: string) => rows(title).map((row) => row.textContent);
const link = (label: string) => Array.from(rail()?.querySelectorAll<HTMLElement>('button') ?? []).find((each) => each.textContent === label)!;

const exhausted = held('escalation_exhausted', 'The build step failed after 3 attempts');
const emptyBuild = 'Nothing committed to merge: rebuild needed';

test.each([
  [emptyBuild, { ...held('merge_failed', emptyBuild), currentStep: 'merge' }],
  ['The build step failed after 3 attempts', { ...exhausted, budgetCapReached: false }],
] as const)('%s fires Retry once while pending and only Inspect opens the held slice', (reason, hold) => {
  const active = [railSlice(4, 'Failed step', hold)];
  const { opened, sent } = renderRail({ ...BUSY, work: { ...WORK, active, gates: [] }, needs: [] });
  expect(texts('Needs you')[0]).toContain(reason);
  expect(section('Needs you')?.textContent).toContain('Retry uses saved models to rerun the step or start a repair. It may rebuild if no committed work is available.');
  const retry = link('Retry');
  act(() => retry.click());
  expect(retry.hasAttribute('disabled')).toBe(true);
  act(() => retry.click());
  expect(opened).toEqual([]);
  expect(sent.filter(frame => frame.type === 'rpc.call')).toEqual([
    expect.objectContaining({ projectId: 'p1', call: { name: 'pipeline.retry', input: { target: 'slice', sliceId: sliceId(4) } } }),
  ]);
  act(() => link('Inspect →').click());
  expect(opened).toEqual([sliceId(4)]);
});

test.each([
  ['Choose model', held('no_model', 'Choose model')],
  ['Budget cap reached', { ...exhausted, budgetCapReached: true }],
  ['The build step failed after 3 attempts', exhausted],
] as const)('%s only offers inspection for %j', (reason, hold) => {
  const active = [railSlice(7, 'Paused step', { ...hold, currentStep: 'build', stepNames: ['build', 'test'] })];
  const { opened, sent } = renderRail({ ...BUSY, work: { ...WORK, active, gates: [] }, needs: [] });
  expect(texts('Needs you')[0]).toContain(reason);
  expect(rows('Needs you')[0]?.querySelector('[aria-label="Build · Needs you"]')).not.toBeNull();
  expect(section('Needs you')?.querySelectorAll('button')).toHaveLength(1);
  act(() => link('Inspect →').click());
  expect(opened).toEqual([sliceId(7)]);
  expect(sent.some(frame => frame.type === 'rpc.call')).toBe(false);
});
test('rows open the selected slice, agent transcript or release list', () => {
  const { opened, agents, sent } = renderRail();
  act(() => rows('Active')[0]!.click());
  act(() => link('Review →').click());
  expect(opened).toEqual([sliceId(1), sliceId(3)]);
  expect(sent.some(frame => frame.type === 'rpc.call')).toBe(false);
  act(() => rows('Active')[2]!.click());
  expect(agents).toEqual(['Fix the parser']);
  act(() => rows('Needs you')[0]!.click());
  expect(window.location.hash).toBe('#/p/p1/releases');
});

test('rail slice, playbook-less agent cards keep one-line titles with the full title in a tooltip', () => {
  const long = 'A very long slice title that would otherwise wrap onto a second line in the rail';
  renderRail({ ...BUSY, work: { ...WORK, active: [railSlice(9, long, { currentStep: 'build' })] } });
  const title = Array.from(section('Active')?.querySelectorAll<HTMLElement>('p[title]') ?? []).find((el) => el.title.includes('A very long'))!;
  expect(title.className).toContain('truncate');
  expect(title.className).not.toContain('line-clamp');
  expect(title.title).toBe(title.textContent);
  expect(title.textContent).toMatch(/^M6-9 /);
  const agent = section('Active')?.querySelector<HTMLElement>('span.truncate[title="Fix the parser"]');
  expect(agent?.textContent).toBe('Fix the parser');
});

test('active slice card renders formatted model, effort, brand icon and raw slug tooltip', () => {
  renderRail({
    ...BUSY,
    work: {
      ...WORK,
      active: [railSlice(5, 'Model badge', { currentStep: 'build', activeModel: 'gemini-helium', activeRunner: 'agy', activeEffort: 'xhigh' })],
      playbooks: [{
        runId: '11111111-2222-4333-8444-555555555555', workflowSlug: 'investigate', title: 'Investigate', objective: 'Why?',
        state: 'running', error: null, createdAt: 0, updatedAt: 0,
        steps: [{ name: 'research', type: 'agent', output: 'report', status: 'running', sessionId: null, artifacts: [], startedAt: 0, endedAt: null, runner: 'claude', model: 'opus' }],
      }],
    },
  });
  const active = rows('Active');
  expect(active[0]?.querySelector('[data-provider-logo="agy"]')).not.toBeNull();
  expect(active[0]?.querySelector('[title="gemini-helium"]')?.textContent).toBe('Gemini Helium');
  expect(active[0]?.textContent).toContain(' · XHigh');
  expect(active[1]?.querySelector('[data-provider-logo="claude"]')).not.toBeNull();
  expect(active[1]?.querySelector('[title="opus"]')?.textContent).toBe('Opus');
});

test('the Architecture review under way is one Active card: its pass agent is not listed again, and it opens and cancels', () => {
  const architecture = { runId: 'run', depth: 'deep', label: 'Auditing web…', progressPct: 40, startedAt: 0, sessionId: AGENT.sessionId };
  const { agents, sent } = renderRail({ work: { active: [], queued: [], recent: [], playbooks: [], gates: [], architecture }, needs: [], agents: [AGENT] });
  expect(texts('Active')).toEqual([expect.stringContaining('Deep architecture audit')]);
  expect(section('Active')?.textContent).not.toContain('Fix the parser');
  expect(section('Active')?.textContent).toContain('Auditing web…40%');
  act(() => rows('Active')[0]!.click());
  expect(agents).toEqual(['Deep architecture audit']);
  act(() => link('Cancel').click());
  expect(sent.filter(frame => frame.type === 'rpc.call')).toEqual([expect.objectContaining({ projectId: 'p1', call: { name: 'architecture.act', input: { op: 'cancel' } } })]);
  act(() => link('Open Architecture').click());
  expect(window.location.hash).toBe('#/p/p1/architecture');
});

test('a Fast review shows no percentage', () => {
  const architecture = { runId: 'run', depth: 'fast', label: 'Checking code quality…', progressPct: 40, startedAt: 0, sessionId: null };
  renderRail({ work: { active: [], queued: [], recent: [], playbooks: [], gates: [], architecture }, needs: [], agents: [] });
  expect(section('Active')?.textContent).toContain('Checking code quality…');
  expect(section('Active')?.textContent).not.toContain('%');
});

const AB_RUN = '33333333-4444-4555-8666-777777777777';
const ENDED_TRIAL: RunningAgent = { ...AGENT, sessionId: '33333333-3333-4444-8555-666666666666' as SessionId, title: 'Ended trial', state: 'done', endedAt: 1 };
const AB_TEST = {
  runId: AB_RUN, workflowSlug: 'feature', workflowTitle: 'Feature', stepName: 'build', challenger: { runner: 'codex', model: 'gpt-5' },
  completedTrials: 1, totalTrials: 3, passedTrials: 1, failedTrials: 0, currentTrialTitle: 'Parser slice', currentTrialStartedAt: 5,
  currentSessionId: AGENT.sessionId, sessionIds: [ENDED_TRIAL.sessionId, AGENT.sessionId], startedAt: 0,
};
// The chats view lists every session of the open run: the ended trial's, and the running one's before its card names it.
const renderAbTest = (over: object = {}) =>
  renderRail({ work: { ...WORK, active: [], gates: [], abTests: [{ ...AB_TEST, ...over }] }, needs: [], agents: [AGENT, ENDED_TRIAL] });

test('an A/B test is one card with its progress, opening its trial and stopping its run, with no row for its ended trial', () => {
  const { agents, sent } = renderAbTest();
  expect(rows('Active')).toHaveLength(1);
  expect(texts('Active')[0]).toContain('A/B test · Feature build');
  expect(texts('Active')[0]).toContain('Trial 2 of 31 passed · 0 failed');
  expect(section('Active')?.textContent).not.toMatch(/Ended trial|Fix the parser/);
  act(() => rows('Active')[0]!.click());
  expect(agents).toEqual(['A/B test · Feature build · Parser slice']);
  act(() => link('Stop').click());
  expect(sent.filter(frame => frame.type === 'rpc.call')).toEqual([
    expect.objectContaining({ projectId: 'p1', call: { name: 'pipeline.stop', input: { target: 'run', runId: AB_RUN } } }),
  ]);
});

test('a starting A/B trial has no row of its own, and a review counts verdicts', () => {
  renderAbTest({ stepName: 'review', currentSessionId: null });
  expect(section('Active')?.textContent).toContain('1 with verdict · 0 without');
  expect(section('Active')?.textContent).not.toMatch(/Ended trial|Fix the parser/);
});
