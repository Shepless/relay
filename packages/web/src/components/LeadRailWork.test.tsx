// @vitest-environment jsdom
import { openWire } from '../transport/fake-wire';
import { type SessionId, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { LeadRail } from './LeadRail';
import type { RunningAgent } from './lead-chat-state';
type Sent = { readonly type: string; readonly callId?: string; readonly subId?: string; readonly view?: { readonly name: string } };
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
  queued: [], playbooks: [], gates: GATES,
};
const roots: Root[] = [];
afterEach(() => { act(() => roots.splice(0).forEach((root) => root.unmount())); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.useRealTimers(); window.location.hash = ''; });

type Fed = { readonly work: object; readonly agents: readonly RunningAgent[] };
const BUSY: Fed = { work: WORK, agents: [AGENT] };

/** The docked rail's Agents tab on a fake wire, with the work rail view sent. */
function renderRail(fed: Fed = BUSY) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 1280px)', media: query, addEventListener() {}, removeEventListener() {} }));
  window.location.hash = '#/p/p1/lead?panel=agents';
  const { sent, events, socket } = openWire<Sent>();
  const opened: SliceId[] = [];
  const agents: string[] = [];
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider><LeadRail
        projectId="p1" leadChats={[]} runningAgents={fed.agents}
        onOpenMessage={() => undefined} onOpenAgent={(agent) => void agents.push(agent.title)} onOpenSlice={(id) => void opened.push(id)} onOpenPlaybook={() => undefined}
      /></TooltipProvider>
    </TransportProvider>,
  ));
  const patch = (name: string, value: object) => {
    const subId = sent.find((message) => message.view?.name === name)?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name, value } })));
  };
  patch('workRail', fed.work);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return { sent, opened, agents, say };
}
const rail = () => document.querySelector('aside[aria-label="Lead panel"]');
const section = (title: string) => rail()?.querySelector(`section[aria-label="${title}"]`);
const rows = (title: string) => Array.from(section(title)?.querySelectorAll<HTMLElement>('[role="button"]') ?? []);
const texts = (title: string) => rows(title).map((row) => row.textContent);
const link = (label: string) => Array.from(rail()?.querySelectorAll<HTMLElement>('button') ?? []).find((each) => each.textContent === label)!;

test('rows open the selected slice or agent transcript, and only live and queued work is listed', () => {
  const done: RunningAgent = { ...AGENT, sessionId: '44444444-3333-4444-8555-666666666666' as SessionId, title: 'Finished', state: 'done', endedAt: 1 };
  const { opened, agents, sent } = renderRail({ ...BUSY, agents: [AGENT, done] });
  expect(section('Needs you')).toBeNull();
  expect(section('Active')?.textContent).not.toMatch(/Gated one|Finished|Approve release/);
  act(() => rows('Active')[0]!.click());
  expect(opened).toEqual([sliceId(1)]);
  act(() => rows('Active')[2]!.click());
  expect(agents).toEqual(['Fix the parser']);
  expect(sent.some(frame => frame.type === 'rpc.call')).toBe(false);
});

test('active cards show the slice total without a View code action and keep the live step time separate', () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const active = [railSlice(1, 'Composer', {
    currentStep: 'build', stepStartedAt: 93_000,
    stepNames: ['plan', 'build', 'review', 'merge'], stepDurationsMs: [10_000, 30_000, 5_000, null],
  })];
  renderRail({ work: { ...WORK, active }, agents: [] });
  const card = rows('Active')[0]!;
  expect(card.textContent).not.toContain('View code');
  expect(card.textContent).toContain('22s');
  expect(card.querySelector('[aria-label$="(7s)"]')).not.toBeNull();
});

test('a slice between steps keeps its total, from finished steps or else the run start', () => {
  vi.useFakeTimers();
  vi.setSystemTime(200_000);
  const between = { currentStep: 'build', stepNames: ['plan', 'build', 'merge'], runStartedAt: 20_000 };
  const active = [
    railSlice(1, 'Timed', { ...between, stepDurationsMs: [60_000, 60_000, null] }),
    railSlice(2, 'Untimed', { ...between, runStartedAt: 80_000, stepDurationsMs: [null, null, null], waitingFor: 'agent_slot' }),
  ];
  renderRail({ work: { ...WORK, active }, agents: [] });
  const [timed, untimed] = texts('Active');
  expect(timed).toContain('2m');
  expect(untimed).toContain('2m');
});

test('a playbook card shows the time since its run started, and its live step time in the step tooltip', () => {
  vi.useFakeTimers();
  vi.setSystemTime(600_000);
  const step = (name: string, status: string, startedAt: number, endedAt: number | null) =>
    ({ name, type: 'agent', output: 'report', status, sessionId: null, artifacts: [], startedAt, endedAt });
  const run = {
    runId: '11111111-2222-4333-8444-555555555555', workflowSlug: 'research', title: 'Research', objective: 'Why?', state: 'running', error: null, createdAt: 0, updatedAt: 0,
    steps: [step('research', 'succeeded', 0, 593_000), step('report', 'running', 593_000, null)],
  };
  renderRail({ work: { active: [], queued: [], playbooks: [run], gates: [] }, agents: [] });
  const card = rows('Active')[0]!;
  expect(card.textContent).toContain('10m');
  expect(card.textContent).not.toContain('7s');
  expect(card.querySelector('[aria-label$="(7s)"]')).not.toBeNull();
});

test('architecture review, A/B test and standalone agent cards show total time in the same format', () => {
  vi.useFakeTimers();
  vi.setSystemTime(600_000);
  const architecture = { runId: 'run', state: 'reviewing', label: 'Checking', checkedAreas: 0, totalAreas: 5, checkedFiles: 0, totalFiles: 20, startedAt: 0, sessionId: null };
  renderRail({ work: { active: [], queued: [], playbooks: [], gates: [], architecture, abTests: [{ ...AB_TEST, currentSessionId: null, sessionIds: [] }] }, agents: [AGENT] });
  const cards = Array.from(section('Active')?.querySelectorAll('[data-presence]') ?? [], (each) => each.textContent);
  expect(cards).toHaveLength(3);
  for (const card of cards) {
    expect(card).toContain('10m');
    expect(card).not.toContain('10:00');
  }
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

const WORKER = '55555555-3333-4444-8555-666666666666';
test('an active slice running on a remote worker and a local one each badge their machine, one between retries badges none, and the workers are read once', async () => {
  const work = { ...WORK, active: [railSlice(1, 'Far', { currentStep: 'build', activeWorkerId: WORKER }), railSlice(2, 'Near', { currentStep: 'build' }), railSlice(3, 'Retry', { currentStep: 'build', nextRetryAt: 5 })] };
  const { sent, say } = renderRail({ work, agents: [] });
  const calls = sent.filter((frame) => frame.type === 'rpc.call');
  expect(calls).toEqual([expect.objectContaining({ call: { name: 'global.workers', input: { op: 'list' } } })]);
  const worker = { id: WORKER, name: 'studio-mac', status: 'online', paused: false, labels: [], capabilities: null, createdAt: 0, lastSeenAt: null, telemetry: null, running: 1, slots: 1, signIns: [] };
  await say({ type: 'rpc.answer', callId: calls[0]?.callId, answer: { name: 'global.workers', output: { serverVersion: '3.93.0', workers: [worker], requests: [], setups: [] } } });
  expect(texts('Active')[0]).toContain('studio-mac');
  expect(texts('Active')[0]).not.toContain('Main host');
  expect(texts('Active')[1]).toContain('Main host');
  expect(texts('Active')[1]).not.toMatch(/studio-mac|Remote worker/);
  expect(texts('Active')[2]).toContain('Retry');
  expect(texts('Active')[2]).not.toMatch(/Main host|Remote worker/);
});

test('the Architecture review under way is one Active card: its pass agent is not listed again, and it opens Architecture', () => {
  const architecture = { runId: 'run', state: 'reviewing', label: 'Checking 2 of 5 areas', checkedAreas: 2, totalAreas: 5, checkedFiles: 8, totalFiles: 20, startedAt: 0, sessionId: AGENT.sessionId };
  const { agents } = renderRail({ work: { active: [], queued: [], playbooks: [], gates: [], architecture }, agents: [AGENT] });
  expect(texts('Active')).toEqual([expect.stringContaining('System Architecture review')]);
  expect(section('Active')?.textContent).not.toContain('Fix the parser');
  expect(section('Active')?.textContent).toContain('Checking 2 of 5 areas');
  expect(section('Active')?.textContent).toContain('2 / 5');
  act(() => rows('Active')[0]!.click());
  expect(agents).toEqual(['System Architecture review']);
  act(() => link('Open Architecture').click());
  expect(window.location.hash).toBe('#/p/p1/architecture?mode=architecture');
});

test('a step running several models is one playbook card listing each lane, its lane agents are not listed again, and a lane opens its own transcript', () => {
  const other: RunningAgent = { ...AGENT, sessionId: '33333333-3333-4444-8555-666666666666' as SessionId, title: 'Second model' };
  const lane = (n: number, sessionId: SessionId, model: string) => ({ lane: n, state: 'running', sessionId, runner: 'claude', model, artifacts: [] });
  const run = {
    runId: '11111111-2222-4333-8444-555555555555', workflowSlug: 'research', title: 'Research', objective: 'Why?', state: 'running', error: null, createdAt: 0, updatedAt: 0,
    steps: [{ name: 'research', type: 'agent', output: 'report', status: 'running', sessionId: other.sessionId, artifacts: [], startedAt: 0, endedAt: null,
      lanes: [lane(0, AGENT.sessionId, 'opus-5'), lane(1, other.sessionId, 'sonnet-5')] }],
  };
  const { agents } = renderRail({ work: { active: [], queued: [], playbooks: [run], gates: [] }, agents: [AGENT, other] });
  expect(texts('Active')).toHaveLength(1);
  expect(section('Active')?.textContent).not.toMatch(/Fix the parser|Second model/);
  expect(Array.from(section('Active')?.querySelectorAll('ul[aria-label="Research models"] li') ?? [], (each) => each.textContent)).toEqual(['Opus 5RunningTranscript', 'Sonnet 5RunningTranscript']);
  // The lanes name every running model, so the card header names none.
  expect(section('Active')?.querySelectorAll('[data-provider-logo]')).toHaveLength(2);
  act(() => rail()!.querySelector<HTMLElement>('button[aria-label="Open opus-5 transcript for Research"]')!.click());
  expect(agents).toEqual(['Why? · Research']);
});

test('a run started in a Prototype carries a badge that opens it, not the run', () => {
  const run = {
    runId: '11111111-2222-4333-8444-555555555555', workflowSlug: 'research', title: 'Research', objective: 'Why?', state: 'running', error: null, createdAt: 0, updatedAt: 0, steps: [],
    prototype: { sessionId: '44444444-3333-4444-8555-666666666666', title: 'Dark mode', branch: 'pair/dark-mode' },
  };
  renderRail({ work: { active: [], queued: [], playbooks: [run], gates: [] }, agents: [] });
  act(() => link('Dark mode').click());
  expect(window.location.hash).toBe('#/p/p1/prototypes?prototype=44444444-3333-4444-8555-666666666666');
});

test('a review with unknown totals shows no percentage', () => {
  const architecture = { runId: 'run', state: 'scanning', label: 'Finding areas…', checkedAreas: 0, totalAreas: null, checkedFiles: 0, totalFiles: null, startedAt: 0, sessionId: null };
  renderRail({ work: { active: [], queued: [], playbooks: [], gates: [], architecture }, agents: [] });
  expect(section('Active')?.textContent).toContain('Finding areas…');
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
  renderRail({ work: { ...WORK, active: [], gates: [], abTests: [{ ...AB_TEST, ...over }] }, agents: [AGENT, ENDED_TRIAL] });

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

test('a merging slice says its live merge phase in place of "Running", a slot wait first, and a neutral "Project checks off" chip when checks are off', () => {
  const merging = (over: object) => railSlice(1, 'Merging', { currentStep: 'merge', stepNames: ['build', 'merge'], stepTypes: { build: 'agent', merge: 'merge' }, ...over });
  renderRail({ work: { ...WORK, gates: [], active: [merging({ mergeActivity: { phase: 'queued', count: 2 }, checksOff: true }), railSlice(2, 'Slot', { ...merging({ mergeActivity: { phase: 'checking' }, waitingFor: 'test_slot' }), sliceId: sliceId(2) })] }, agents: [] });
  const [queued, slot] = texts('Active');
  expect(queued).toContain('Queued behind 2 slices');
  expect(queued).toContain('Project checks off');
  expect(queued).not.toContain('Running');
  expect(slot).toContain('Waiting for test slot');
  expect(slot).not.toMatch(/Checking before merge|Project checks off/);
});
