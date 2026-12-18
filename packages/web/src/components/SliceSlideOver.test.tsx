// @vitest-environment jsdom
import type { DispatchId, RpcOutput, SessionId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { BELOW_MD } from '../ui/use-media-query';
import { SliceSlideOver } from './SliceSlideOver';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly stream?: { readonly name: string; readonly sessionId?: string }; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
type Detail = RpcOutput<'pipeline.slice'>;

const SLICE = '11111111-1111-4111-8111-111111111111' as SliceId;
const REVERTED = '22222222-2222-4222-8222-222222222222' as SliceId;
const DEP = '55555555-5555-4555-8555-555555555555' as SliceId;
const PLAN = [
  '## Outcome', '', 'Gates resolve from the slide-over.', '',
  '## Acceptance', '', '- [ ] The gate resolves (proof: tests | id: gate-check)', '',
  '## Tasks', '', '- [ ] Build the card', '- [x] Write the test', '',
  '## Notes', '', 'Keep the **gate** copy short.',
].join('\r\n');

/** A slice held for `code`, with the plain words the engine gives it. */
const held = (code: NonNullable<Detail['hold']>['code'], reason: string, holdDetail: Detail['holdDetail'] = null): Partial<Detail> =>
  ({ hold: { code, reason, since: 1 }, holdDetail });
const card = (heading: string) => document.querySelector(`[role="region"][aria-label="${heading}"]`);
/** A Panel by the start of its header: its title and count. */
const panel = (title: string) => Array.from(document.querySelectorAll('[role="dialog"] section')).find((each) => each.querySelector(':scope > header')?.textContent?.startsWith(title));
/** The header's work type and state, in order. */
const badges = () => Array.from(document.querySelectorAll('[role="dialog"] header [data-work-type], [role="dialog"] header [data-tone]'), (each) => each.hasAttribute('data-tone') ? each.parentElement?.textContent : each.textContent);
/** Below `md` the one media query the sheet asks, `BELOW_MD`, matches: a phone. */
const stubPhone = () => void ((window as { matchMedia?: unknown }).matchMedia = (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} }));

const detail = (over: Partial<Detail> = {}): Detail => ({
  sliceId: SLICE, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: 'build',
  steps: [], checks: [], evidence: [], revisions: [], tasksDone: [1], events: [], more: false, ...over,
});

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  sessionStorage.clear();
  delete (window as { matchMedia?: unknown }).matchMedia;
  vi.unstubAllGlobals();
});

/** The slide-over open on a fake wire, its plan answered: `show` pushes the slice view, `answer`/`fail` settle a call. */
async function open(plan = PLAN) {
  const sent: Sent[] = [];
  const opened: SliceId[] = [];
  let closed = 0;
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <SliceSlideOver projectId="p1" sliceId={SLICE} place="M6 · 11c" deps={[{ sliceId: DEP, place: 'M6 · 11a', status: { kind: 'merged', label: 'Merged' } }]}
          onClose={() => void (closed += 1)} onOpenSlice={(id) => void opened.push(id)} />
      </TooltipProvider>
    </TransportProvider>,
  ));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  let rev = 0;
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const screen = {
    opened,
    closed: () => closed,
    calls: (name: string) => named(name).map((message) => message.call?.input),
    /** The sessions whose transcripts were followed, in order. */
    transcripts: () => sent.filter((message) => message.type === 'stream.sub' && message.stream?.name === 'chat').map((message) => message.stream?.sessionId),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    /** The plan view with the slice carrying `over`. */
    showPlan: (over: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'plan')?.subId, rev: (rev += 1), view: { name: 'plan', value: { milestones: [{ milestoneId: '33333333-3333-4333-8333-333333333333', code: 'M6', title: 'Work', purpose: '', status: 'active', slices: [{ sliceId: SLICE, title: 'Gate cards', state: 'completed', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [], ...over }] }] } } }),
    show: (value: Detail) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'slice')?.subId, rev: (rev += 1), view: { name: 'slice', value } }),
  };
  if (named('roadmap.item').length > 0) await screen.answer('roadmap.item', { title: '**Gate cards**', plan });
  return screen;
}

const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).map((each) => each.textContent?.trim() ?? '');
const button = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string) => act(() => button(text).click());
const type = (label: string, text: string) =>
  act(() => {
    const input = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`) as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const ACTS = ['Build', 'Unqueue', 'Stop', 'Retry', 'Put back', 'Revert'];
const menuTrigger = () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Slice actions"]');
const tab = (name: string) => click(name);
const box = (task: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="checkbox"]')).find((each) => each.closest('label')?.textContent === task);
/** Opens the footer's `⋯` menu and returns its items; the menu stays open for a pick. */
const openMenu = () => {
  const trigger = menuTrigger();
  if (trigger !== null) act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
};
const closeMenu = () => act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
/** The buttons in `place` (the header, or the phone's footer), then each action behind `⋯` (marked so). */
const actionsOf = (place: 'header' | 'footer' = 'footer') => {
  const filled = Array.from(document.querySelectorAll<HTMLButtonElement>(`[role="dialog"] ${place} button`), (each) => each.textContent?.trim() ?? '').filter((text) => ACTS.includes(text));
  const more = openMenu().map((item) => `⋯${item.textContent ?? ''}`);
  if (more.length > 0) closeMenu();
  return [...filled, ...more];
};
const choose = (text: string) => {
  const item = openMenu().find((each) => each.textContent === text);
  if (item === undefined) throw new Error(`no menu item ${text}`);
  act(() => item.click());
};

test('the drawer header says where the slice sits, its title, type and state once, with state-specific footer actions', async () => {
  const screen = await open();
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  expect(dialog.className).toContain('md:w-sheet-lg');
  expect(dialog.className).toContain('max-md:h-[92vh]'); // the phone's bottom sheet, a fixed height so it never collapses while closing
  expect(dialog.dataset.side).toBe('right');
  expect(dialog.querySelector('footer')).toBeNull(); // actions wait for the slice
  expect(dialog.className).not.toMatch(/slide-(in|out)/); // no per-screen motion fighting the shared sheet's vertical one
  await screen.show(detail({ state: 'planned' }));
  const header = dialog.querySelector('header') as HTMLElement;
  expect(header.querySelector('code')?.textContent).toBe('M6-11c');
  expect(header.querySelector('h2')?.textContent).toBe('Gate cards');
  expect(badges()).toEqual(['Feature', 'Planned']);
  for (const word of ['Gate cards', 'Feature', 'Planned']) expect(dialog.textContent?.split(word)).toHaveLength(2);
  expect(button('Build').className).toContain('bg-primary');
  const shown: [Partial<Detail>, string[]][] = [
    [{ state: 'planned' }, ['Build', '⋯Delete slice']], // only a slice that never ran can be deleted
    [{ state: 'queued' }, ['Unqueue', 'Put back']],
    [{ state: 'active' }, ['Stop', 'Put back']],
    [{ state: 'active', nextRetryAt: 5 }, ['Stop', 'Put back', 'Retry']],
    [{ state: 'active', ...held('stopped', 'Stopped by you') }, ['Put back', 'Retry']],
    [{ state: 'completed' }, ['Revert']],
    [{ state: 'released' }, ['Revert']],
  ];
  const seen: string[][] = [];
  for (const [over] of shown) {
    await screen.show(detail(over));
    seen.push(actionsOf());
  }
  expect(seen).toEqual(shown.map(([, labels]) => labels));

  click('Revert');
  await screen.answer('pipeline.revert', { sliceId: REVERTED });
  expect(screen.calls('pipeline.revert')).toEqual([{ sliceId: SLICE }]);
  expect(screen.opened).toEqual([REVERTED]);

  // a preflight hold leaves the slice queued with nothing running: it is unqueued, never stopped
  await screen.show(detail({ state: 'queued', ...held('no_model', 'No model is available for build') }));
  expect(actionsOf()).toEqual(['Unqueue', 'Put back']);
  click('Unqueue');
  expect(screen.calls('pipeline.stop')).toEqual([{ target: 'slice', sliceId: SLICE, unqueue: true }]);
  await screen.fail('pipeline.stop', 'Already running');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Already running');
});

test('System settings take the screen from the drawer, so its scrim never covers the Settings Dock, and it returns when they close', async () => {
  window.location.hash = '#/p/p1/work?settings=server';
  try {
    const screen = await open();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(screen.calls('roadmap.item')).toEqual([]);
    window.location.hash = '#/p/p1/work';
    await act(async () => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  } finally {
    window.location.hash = '';
  }
});

test('a planned slice is deleted only after a confirmation, then the drawer closes; a failure stays in the header', async () => {
  const screen = await open();
  await screen.show(detail({ state: 'planned' }));
  choose('Delete slice');
  expect(screen.calls('roadmap.remove')).toEqual([]);
  click('Cancel');
  expect(screen.calls('roadmap.remove')).toEqual([]);

  choose('Delete slice');
  click('Delete slice');
  expect(screen.calls('roadmap.remove')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.fail('roadmap.remove', 'Slice has history');
  expect([document.querySelector('[role="alert"]')?.textContent, screen.closed()]).toEqual(['Slice has history', 0]);

  choose('Delete slice');
  click('Delete slice');
  await screen.answer('roadmap.remove', { ok: true });
  expect(screen.closed()).toBe(1);
});

test('a gate needs a note to send back, and each owner hold resolves through its own card without repeating the header', async () => {
  const screen = await open();
  await screen.show(detail({ ...held('waiting_owner', 'Waiting at the review gate') })); // the runner's gate hold
  click('Changes needed');
  expect(document.querySelector('textarea[aria-label="Note"]')?.getAttribute('aria-invalid')).toBe('true');
  expect(screen.calls('pipeline.resolve')).toEqual([]);
  type('Note', 'Split the card');
  click('Changes needed');
  await screen.answer('pipeline.resolve', { ok: true });
  click('Approve');
  expect(screen.calls('pipeline.resolve')).toEqual([
    { sliceId: SLICE, of: 'gate', approve: false, note: 'Split the card', revise: true },
    { sliceId: SLICE, of: 'gate', approve: true, note: 'Split the card' },
  ]);
  await screen.answer('pipeline.resolve', { ok: true });

  await screen.show(detail({ ...held('needs_decision', 'The review and the tests disagree', { code: 'needs_decision', dispatchId: '33333333-3333-4333-8333-333333333333' as never, summary: 'The review and the tests disagree', findings: ['No test'] }) }));
  expect(card('The review and the tests disagree')?.textContent).toContain('The review and the tests disagreeNo test'); // the summary is the heading, said once
  expect(buttons().filter((text) => text === 'Put back')).toHaveLength(1); // the card's settle, not the header's too
  expect(card('The review and the tests disagree')?.textContent).toContain('Allow skips this step and continues without changes.');
  click('Allow');
  expect(screen.calls('pipeline.resolve').at(-1)).toEqual({ sliceId: SLICE, of: 'failure', settle: 'accept' });

  window.location.hash = '#/p/p1/work?tab=board';
  await screen.show(detail({
    ...held('no_model', 'No model is available for review', { code: 'no_model', workflowSlug: 'delivery', stepName: 'review', stepType: 'review', missingSlots: [{ runner: 'codex', model: 'gpt-5.5', reason: 'signed_out' }] }),
  }));
  expect(card('No model is available for review')?.textContent).toContain('gpt-5.5');
  expect(document.querySelector('a[href="#/p/p1/work?tab=board&settings=subscriptions"]')).not.toBeNull();
  await screen.answer('pipeline.resolve', { ok: true });
  click('Resume');
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.answer('pipeline.retry', { ok: true });

  await screen.show(detail({ ...held('no_reviewer', 'No reviewer outside the claude family for review', { code: 'no_reviewer', workflowSlug: 'delivery', stepName: 'review', builderFamily: 'claude', configuredCount: 2 }) }));
  expect(card('No reviewer outside the claude family for review')?.textContent).toContain('2 configured, all from the claude family.');
  expect(document.querySelector('a[href="#/p/p1/work?tab=board&settings=workflows"]')).not.toBeNull();
});

test('every hold but the gate shows its plain reason, what it carries and the control that moves it on; retrying announces the scheduled attempt', async () => {
  const screen = await open();
  const log = Array.from({ length: 20 }, (_, at) => `line ${at + 1}`).join('\n');
  const emptyBuild = 'Nothing committed to merge: rebuild needed';
  const shown: [Partial<Detail>, string, string, string, string][] = [
    [{ ...held('owner_requested', 'Changes asked for at the gate: split the card') }, 'Needs you', 'Changes asked for at the gate: split the card', '', 'Resume'],
    [{ ...held('check_did_not_run', 'The tests did not run', { code: 'check_did_not_run', stepName: 'test', lastError: log }) }, 'Check not run', 'The tests did not run', 'line 9', 'Retry'],
    [{ ...held('merge_failed', 'Merging into main failed', { code: 'merge_failed', files: ['src/a.ts'], lastError: 'CONFLICT (content): src/a.ts' }) }, 'Merge failed', 'Merging into main failed', 'src/a.tsCONFLICT (content): src/a.ts', 'Retry'],
    [{ ...held('merge_failed', emptyBuild), currentStep: 'merge' }, 'Merge failed', emptyBuild, '', 'Retry'],
    [{ ...held('quota', 'Out of quota on codex', { code: 'quota', runners: ['codex'], earliestResetAt: null }) }, 'Waiting for quota', 'Out of quota on codex', '', 'Resume'],
    [{ ...held('stopped', 'Stopped by you') }, 'Stopped', 'Stopped by you', '', 'returns the slice to Planned.'],
  ];
  for (const [over, label, reason, body, control] of shown) {
    await screen.show(detail(over));
    expect(badges()).toEqual(['Feature', label]);
    const text = card(reason)?.textContent;
    if (reason === emptyBuild) expect(text).toContain('may rebuild if no committed work is available');
    expect([text?.startsWith(`${reason}${body}`), text?.endsWith(control)]).toEqual([true, true]);
    expect(document.querySelector('textarea[aria-label="Note"]')).toBeNull(); // a refused gate is not the gate
  }
  await screen.show(detail(shown[1]?.[0]));
  expect(document.querySelector('pre[aria-label="Failure output"]')?.textContent).toBe(log.split('\n').slice(-12).join('\n'));
  click('Retry');
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.answer('pipeline.retry', { ok: true });

  await screen.show(detail({ state: 'active', nextRetryAt: 5 }));
  expect(badges()).toEqual(['Feature', 'Retrying']);
  expect(document.body.textContent).toContain('Retry scheduled');
});

test('a hold on unruled checks offers Approve checks, which accepts them', async () => {
  const screen = await open();
  await screen.show(detail({ ...held('owner_requested', 'Checks not ruled: manual-ok (Owner verified)') }));
  expect(card('Checks not ruled: manual-ok (Owner verified)')?.textContent?.endsWith('Approve checksRetry')).toBe(true);
  click('Approve checks');
  expect(screen.calls('pipeline.resolve')).toEqual([{ sliceId: SLICE, of: 'failure', settle: 'accept' }]);
});

test('the step track draws each step in the shared track\'s states and leaves out a repair step that never ran', async () => {
  const screen = await open();
  await screen.show(detail({ currentStep: null, steps: [
    { name: 'build', type: 'agent', status: 'succeeded', durationMs: 240_000 },
    { name: 'review', type: 'review', status: 'running', durationMs: null },
    { name: 'repair', type: 'repair', status: 'pending' },
    { name: 'test', type: 'tests', status: 'failed', durationMs: 40_000 },
    { name: 'merge', type: 'merge', status: 'pending' },
  ] }));
  const marks = () => Array.from(document.querySelectorAll('[aria-label="Steps"] li'), row => row.textContent);
  expect(marks()).toEqual(['Build, done4m 00s', 'Review, active—', 'Test, failed40s', 'Merge, pending—']);

  await screen.show(detail({ ...held('waiting_owner', 'Waiting at the review gate'), steps: [{ name: 'review', type: 'review', status: 'running' }] }));
  expect(screen.calls('pipeline.runs')).toHaveLength(2); // read again as the slice moves
  expect(marks()).toEqual(['Review, needs your input—']);

  await screen.show(detail({ ...held('stopped', 'Stopped by you'), steps: [{ name: 'review', type: 'review', status: 'running' }, { name: 'repair', type: 'repair', status: 'interrupted' }] }));
  expect(marks()).toEqual(['Review, failed—', 'Repair, failed—']);
});

test('the step track lists the whole workflow, with the steps not yet reached pending', async () => {
  const screen = await open();
  await screen.show(detail({ stepNames: ['build', 'test', 'review', 'merge'], steps: [{ name: 'build', type: 'agent', status: 'running', durationMs: null }] }));
  expect(Array.from(document.querySelectorAll('[aria-label="Steps"] li'), row => row.textContent))
    .toEqual(['Build, active—', 'Test, pending—', 'Review, pending—', 'Merge, pending—']);
});

test('the step track shows an undispatched current step as it stands and a passed gate as done', async () => {
  const screen = await open();
  const marks = () => Array.from(document.querySelectorAll('[aria-label="Steps"] li'), row => row.textContent);
  const stepNames = ['build', 'human_gate', 'review', 'merge'];
  const built = { name: 'build', type: 'agent', status: 'succeeded', durationMs: 240000 };
  await screen.show(detail({ ...held('waiting_owner', 'Waiting at the gate'), stepNames, currentStep: 'human_gate', steps: [built] }));
  expect(marks()).toEqual(['Build, done4m 00s', 'Human gate, needs your input—', 'Review, pending—', 'Merge, pending—']);

  await screen.show(detail({ stepNames, currentStep: 'review', steps: [built, { name: 'review', type: 'review', status: 'running' }] }));
  expect(marks()).toEqual(['Build, done4m 00s', 'Human gate, done—', 'Review, active—', 'Merge, pending—']);
  // Recovery steps run out of order, so neither a live replan nor a repair still waiting for its dispatch passes the steps after them.
  const tested = { name: 'test', type: 'tests', status: 'succeeded', durationMs: 40000 };
  await screen.show(detail({ stepNames: ['build', 'test', 'review', 'merge', 'replan'], currentStep: 'replan', steps: [built, tested, { name: 'replan', type: 'agent', status: 'running' }] }));
  expect(marks()).toEqual(['Build, done4m 00s', 'Test, done40s', 'Review, pending—', 'Merge, pending—', 'Replan, active—']);

  await screen.show(detail({ stepNames: ['build', 'test', 'review', 'repair', 'merge'], currentStep: 'repair', steps: [built] }));
  expect(marks()).toEqual(['Build, done4m 00s', 'Test, pending—', 'Review, pending—', 'Repair, active—', 'Merge, pending—']);
});

test('Overview isolates four facts from Plan tasks, criteria and Checks evidence', async () => {
  const screen = await open();
  await screen.show(detail({
    checks: [{ checkId: 'gate-check', n: 1, status: 'met', reason: null, evidence: [], ruledBy: 'review', ruledAt: 1 }],
    revisions: [{ n: 2, commit: 'e0a3aa61ff', at: 1, met: 1, total: 1, current: true, outcome: 'approved', outcomeText: 'Reads well' }],
    steps: [{ name: 'review', type: 'review', status: 'succeeded', model: 'opus', runner: 'claude', effort: 'high' }],
    evidence: [{ id: 1, checkId: null, kind: 'review', result: 'passed', text: 'ok', files: [], by: 'review', at: 1, current: true, findings: ['Name it'] }],
  }));
  expect(document.querySelector('dl')?.textContent).toBe('Model & effortopus · highCommite0a3aa6Elapsed time—Acceptance1 of 1 met');
  expect(document.body.textContent).not.toMatch(/Gates resolve|Reads well|The gate resolves|Build the card/);
  expect(screen.calls('efficiency.sliceWaterfall')).toEqual([]);
  tab('Plan');
  expect(document.querySelector('section[aria-label="Outcome"]')?.textContent).toBe('OutcomeGates resolve from the slide-over.');
  expect(panel('Acceptance criteria')?.textContent).toContain('✓The gate resolves');
  click('M6 · 11aMerged');
  expect(screen.opened).toEqual([DEP]);
  const planNotes = document.querySelector('[role="dialog"] details');
  expect(planNotes?.querySelector('summary')?.textContent).toBe('Full plan notes');
  expect(planNotes?.querySelector('strong')?.textContent).toBe('gate');

  const ticked = (task: string) => box(task)?.getAttribute('aria-checked');
  // tasks are numbered from 1, as the engine keeps them: `tasksDone: [1]` is the first task
  const tasks = () => panel('Tasks')?.querySelector('header')?.textContent;
  expect([ticked('Build the card'), ticked('Write the test')]).toEqual(['true', 'false']);
  expect(tasks()).toBe('Tasks1/2');
  act(() => box('Write the test')?.click());
  expect(ticked('Write the test')).toBe('true');
  expect(tasks()).toBe('Tasks2/2');
  expect(screen.calls('roadmap.tick')).toEqual([{ sliceId: SLICE, task: 2, done: true }]);
  await screen.fail('roadmap.tick', 'Slice has no task 2');
  expect(ticked('Write the test')).toBe('false');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Slice has no task 2');

  tab('Checks');
  type Waterfall = RpcOutput<'efficiency.sliceWaterfall'>;
  type Check = Waterfall['steps'][number]['checkRuns'][number];
  const checkRun = (checkRunId: number, phase: Check['phase'], outcome = 'passed'): Check => ({
    checkRunId, cwd: 'web', command: 'npm run check:static', outcome, classification: null, phase, durationMs: 45000,
    leaseWaitMs: null, cpuMs: null, peakRssMb: null, peakProcs: null,
  });
  const checkStep = {
    stepName: 'test', stepType: 'command', role: 'test', runner: null, model: null, effort: null, state: 'done', outcome: 'ok', verdict: null,
    failureKind: null, summary: null, costUsd: null, costSource: 'unknown', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0,
    activeMs: 45000, waitMs: 0, createdAt: 0, endedAt: 45000,
  } as const;
  await screen.answer('efficiency.sliceWaterfall', {
    sliceId: SLICE, title: 'Gate cards', sliceKind: 'feature', state: 'active', hold: null, releaseId: null, runId: null, runs: [], events: [], truncated: false,
    summary: { deliveryMs: 180000, queueWaitMs: 0, holdWaitMs: 0, llmActiveMs: 0, checkDurationMs: 180000, checkLeaseWaitMs: 0, costUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, cacheHitRate: null },
    steps: [
      { ...checkStep, dispatchId: 'd1', attempt: 1, outcome: 'failed', checkRuns: [checkRun(1, 'initial', 'failed'), checkRun(2, 'baseline')] },
      { ...checkStep, dispatchId: 'd2', attempt: 2, checkRuns: [checkRun(3, 'initial')] },
      { ...checkStep, dispatchId: 'd3', stepName: 'merge', stepType: 'merge', attempt: 1, checkRuns: [checkRun(4, 'merge_retest')] },
    ],
  } satisfies Waterfall);
  expect(Array.from(panel('Project checks')!.querySelectorAll('[data-tone]'), node => [
    node.getAttribute('aria-label'), node.nextElementSibling?.getAttribute('title'), node.parentElement?.textContent,
  ])).toEqual([
    ['Failed', 'Initial', 'web/npm run check:staticAttempt 1 · 45s'],
    ['Passed', 'Baseline', 'web/npm run check:staticAttempt 1 · 45s'],
    ['Passed', 'Initial', 'web/npm run check:staticAttempt 2 · 45s'],
    ['Passed', 'Merge retest', 'web/npm run check:staticAttempt 1 · 45s'],
  ]);
  const review = panel('Code review')!;
  expect(review.textContent).toBe('Code review1 findingApprovedRev 2 · e0a3aa6 · opusReads well');
  expect(review.querySelector('[data-provider-logo="claude"]')?.parentElement?.textContent).toBe('opus');
  const ruled = document.querySelector('[data-check="gate-check"]')!;
  expect(ruled.textContent).toBe('gate-checkMet');
  expect(ruled.querySelectorAll('[data-tone]')).toHaveLength(1);
});

test('Plan lists the designs and specs between the tasks and the notes: own ones detachable, the milestone\'s marked and read-only', async () => {
  const screen = await open();
  await screen.show(detail({ attachments: [
    { path: 'qa/slide-over-390.png', kind: 'screenshot', note: '', source: 'slice' },
    { path: 'reports/m60-architect.md', kind: 'report', note: '§2.5', source: 'milestone' },
  ] }));
  tab('Plan');
  // the project holds only the inherited report, so the slice's own screenshot reads as missing
  await screen.answer('files.list', { retentionDays: null, files: [{ path: 'reports/m60-architect.md', kind: 'report', name: 'm60-architect.md', title: 'M60 architect', summary: null, alwaysInclude: false, bytes: 1, mtimeMs: 1, attachments: [], origin: null }] });
  const section = document.querySelector('section[aria-labelledby]') as HTMLElement;
  expect(section.previousElementSibling?.querySelector('header')?.textContent).toBe('Acceptance criteria');
  expect(Array.from(section.querySelectorAll('li'), (row) => row.textContent)).toEqual(['Slide over 390No longer on disk · Screenshot', 'M60 architectM6Report · §2.5']);
  expect(badges()).toEqual(['Feature', 'Running']); // the header's badges stay as they were

  act(() => (document.querySelector('button[aria-label="Detach Slide over 390"]') as HTMLButtonElement).click());
  expect(screen.calls('roadmap.detach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'qa/slide-over-390.png' }]);
  await screen.fail('roadmap.detach', 'not attached');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Couldn't detach Slide over 390: not attached");
});

test('a one-task slice with `tasksDone: [1]` shows its only task ticked and unticks it as task 1', async () => {
  const screen = await open(['## Tasks', '', '- [ ] Ship it', ''].join('\n'));
  await screen.show(detail({ tasksDone: [1] }));
  tab('Plan');
  expect(box('Ship it')?.getAttribute('aria-checked')).toBe('true');
  expect(panel('Tasks')?.querySelector('header')?.textContent).toBe('Tasks1/1');
  act(() => box('Ship it')?.click());
  expect(screen.calls('roadmap.tick')).toEqual([{ sliceId: SLICE, task: 1, done: false }]);
});

test('a failed check keeps its output and findings folded inside Evidence, never open in the list', async () => {
  const screen = await open();
  await screen.show(detail({
    checks: [{ checkId: 'gate-check', n: 1, status: 'not-met', reason: null, evidence: [], ruledBy: 'review', ruledAt: 1 }],
    evidence: [{ id: 3, checkId: 'gate-check', kind: 'review', result: 'failed', text: 'Needs a test', files: [], by: 'review', at: 3, current: true, findings: ['No test for the gate'] }],
  }));
  tab('Checks');
  const check = document.querySelector('[data-check="gate-check"]') as HTMLElement;
  expect(check.querySelector('pre[aria-label="Failure output"]')).toBeNull();
  expect(check.querySelector('details')?.hasAttribute('open')).toBe(false);
  expect(check.querySelector('details pre')?.textContent).toBe('Needs a test');
  expect(check.querySelector('details ul[aria-label="Findings"]')?.textContent).toBe('No test for the gate');
});

test('Checks shows each check with its evidence folded; Timeline lists each run chronologically as a stepper, with lifecycle events', async () => {
  const screen = await open();
  await screen.show(detail({
    checks: [{ checkId: 'gate-check', n: 1, status: 'not-met', reason: 'No test yet', evidence: [], ruledBy: 'review', ruledAt: 1 }],
    evidence: [
      { id: 1, checkId: 'gate-check', kind: 'tests', result: 'failed', text: 'gate.test.ts failed', files: ['gate.test.ts'], by: 'tests', at: 1, current: true },
      { id: 2, checkId: null, kind: 'review', result: 'passed', text: 'Looks right', files: [], by: 'review', at: 2, current: true, findings: ['Name the helper', 'Drop the log'] },
    ],
    events: [{ at: 300, kind: 'step', detail: 'active [review]' }],
  }));
  await screen.answer('pipeline.runs', { more: false, runs: [
    { runId: '44444444-4444-4444-8444-444444444444', sliceId: SLICE, sessionId: null, step: 'build', status: 'running', startedAt: 500_000, endedAt: null, steps: [
      { name: 'build', type: 'agent', status: 'running', startedAt: 500_000, sessionId: '66666666-6666-4666-8666-666666666666', model: 'sonnet', runner: 'claude' },
    ] },
    { runId: '55555555-5555-4555-8555-555555555555', sliceId: SLICE, sessionId: null, step: 'review', status: 'failed', startedAt: 100_000, endedAt: 280_000, steps: [
      { name: 'review', type: 'review', status: 'failed', startedAt: 160_000, endedAt: 220_000, summary: 'Add a test', model: 'opus', runner: 'claude', dispatchId: '88888888-8888-4888-8888-888888888888', handoff: { kind: 'build_to_review', tokens: 1_200, preview: 'diff head', fromStep: 'build' } },
      { name: 'build', type: 'agent', status: 'succeeded', startedAt: 100_000, endedAt: 150_000, model: 'sonnet', runner: 'claude', inputTokens: 12_000, outputTokens: 3_100, cacheReadTokens: 88_000 },
    ] },
  ] });
  tab('Checks');
  const check = document.querySelector('[data-check="gate-check"]') as HTMLElement;
  expect(check.textContent).toContain('gate-checkUnmetNo test yet');
  expect(check.querySelector('details')?.hasAttribute('open')).toBe(false);
  expect(check.querySelector('details pre')?.textContent).toBe('gate.test.ts failed');
  // a review's findings are a list in its evidence, not spliced into its text
  const loose = panel('Slice evidence');
  expect(Array.from(loose?.querySelectorAll('details ul[aria-label="Findings"] li') ?? [], (each) => each.textContent)).toEqual(['Name the helper', 'Drop the log']);

  tab('Timeline');
  const dialog = document.querySelector('[role="dialog"]')?.textContent ?? '';
  expect(dialog).toMatch(/active \[review\].*Attempt 1.*Build.*Review.*Attempt 2.*Build/);
  const steps = Array.from(document.querySelectorAll('ol[aria-label="Timeline"] li[data-step]'), row => row.textContent?.slice(row.querySelector('time')?.textContent?.length));
  expect(steps).toEqual(['Buildsonnet · claude50s100k in · 88% cached · 3.1k out', 'Reviewopus · claude1mHandoff · 1.2k tokens · diff + commitAdd a test', 'Buildsonnet · claudeTranscript']);
  expect(screen.calls('pipeline.dispatchHandoff')).toEqual([]); // read only when a handoff is opened
});

test('a by-hand check says so; Timeline waits for the runs, then reads an interrupted or timed-out step as failed', async () => {
  const screen = await open(PLAN.replace('(proof: tests | id: gate-check)', '(proof: by hand | id: gate-check)'));
  await screen.show(detail({ checks: [{ checkId: 'gate-check', n: 1, status: 'unknown', reason: null, evidence: [], ruledBy: 'tests', ruledAt: 1 }] }));
  tab('Checks');
  expect(document.querySelector('[data-check="gate-check"]')?.textContent).toContain('By hand');
  tab('Timeline');
  const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? '';
  expect(document.querySelector('[aria-label="Loading runs"]')).not.toBeNull();
  expect(dialog()).not.toContain('No runs yet');
  await screen.answer('pipeline.runs', { more: false, runs: [
    { runId: '55555555-5555-4555-8555-555555555555', sliceId: SLICE, sessionId: null, step: 'test', status: 'failed', startedAt: 100_000, endedAt: 280_000, steps: [
      { name: 'build', type: 'agent', status: 'interrupted', startedAt: 100_000, endedAt: 150_000 },
      { name: 'test', type: 'test', status: 'timed_out', startedAt: 160_000, endedAt: 220_000 },
    ] },
  ] });
  expect(Array.from(document.querySelectorAll('ol[aria-label="Timeline"] li > span > span[data-tone]'), (each) => each.getAttribute('data-tone'))).toEqual(['failed', 'failed']);
});

test('the hold card and its controls belong to Overview; the slim tab row has five labels and the other tabs leave the card behind', async () => {
  const screen = await open();
  await screen.show(detail({
    ...held('owner_requested', 'Changes asked for at the gate'),
    checks: [{ checkId: 'gate-check', n: 1, status: 'met', reason: null, evidence: [], ruledBy: 'review', ruledAt: 1 }],
  }));
  expect(document.querySelector('[aria-label="Slice details"]')?.classList.contains('h-7')).toBe(true);
  expect(Array.from(document.querySelectorAll('[data-slot="toggle-group-item"]'), (each) => each.textContent)).toEqual(['Overview', 'Plan', 'Checks', 'Changes', 'Timeline']);
  expect(card('Changes asked for at the gate')?.closest('footer')).toBeNull();
  tab('Timeline');
  expect(card('Changes asked for at the gate')).toBeNull();
  expect(document.querySelector('[data-slot="toggle-group-item"][data-state="on"]')?.textContent).toBe('Timeline');
  tab('Overview');
  expect(card('Changes asked for at the gate')).not.toBeNull();
});

test('on a phone the actions move to a sticky footer of 44px buttons, Put back asks why there, and the hold card stacks', async () => {
  stubPhone();
  const screen = await open();
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  await screen.show(detail({ state: 'active', nextRetryAt: 5 }));
  expect(dialog.querySelector('header [data-tone="retrying"]')).not.toBeNull(); // the header keeps its badges, never its actions
  expect(Array.from(dialog.querySelectorAll('header button'), (each) => each.getAttribute('aria-label'))).toEqual(['Close']);
  expect(actionsOf('footer')).toEqual(['Stop', 'Put back', 'Retry']);
  const heights = Array.from(dialog.querySelectorAll('footer button'), (each) => each.className.includes('h-11') || each.className.includes('size-11'));
  expect(heights).toEqual([true, true, true]);


  click('Put back');
  expect(dialog.querySelector('footer textarea[aria-label="Why put it back"]')).not.toBeNull();
  expect(buttons()).not.toContain('Retry');
  expect(Array.from(dialog.querySelectorAll('footer button'), (each) => each.className.includes('h-11'))).toEqual([true, true]); // the note's own buttons too
  type('Why put it back', 'Wrong approach');
  click('Put back'); // the form's confirm
  expect(screen.calls('pipeline.putBack')).toEqual([{ sliceId: SLICE, reason: 'Wrong approach' }]);
  expect(dialog.querySelector('footer textarea')).toBeNull();

  // a hold's own controls stay in its card: stacked, and not in the footer too
  await screen.show(detail({ ...held('owner_requested', 'Changes asked for at the gate') }));
  expect(actionsOf('footer')).toEqual(['Stop', 'Put back']);
  expect(card('Changes asked for at the gate')?.textContent?.endsWith('Resume')).toBe(true);

  // a decision's three settles wrap inside the card rather than clip at 390px
  await screen.show(detail({ ...held('needs_decision', 'The review and the tests disagree') }));
  const settles = Array.from(card('The review and the tests disagree')?.querySelectorAll('button') ?? []);
  expect(settles.map((each) => each.textContent)).toEqual(['Allow', 'Retry', 'Put back']);
  expect(settles.every((each) => each.className.includes('h-11') && each.parentElement?.className.includes('flex-wrap'))).toBe(true);
});

test('canceling Put back on a phone restores the pending gate note', async () => {
  stubPhone();
  const screen = await open();
  await screen.show(detail(held('waiting_owner', 'Waiting at the review gate')));
  type('Note', 'Keep the heading');
  click('Put back');
  type('Why put it back', 'Separate reason');
  click('Cancel');
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')?.value).toBe('Keep the heading');
  expect(screen.calls('pipeline.putBack')).toEqual([]);
});

test('on desktop Put back asks why in a panel above the tabs\' content and sends the note', async () => {
  const screen = await open();
  await screen.show(detail({ state: 'queued' }));
  click('Put back');
  expect(panel('Put back')?.querySelector('textarea[aria-label="Why put it back"]')).not.toBeNull();
  type('Why put it back', 'Needs a new plan');
  act(() => (panel('Put back')?.querySelector('button') as HTMLButtonElement).click());
  expect(screen.calls('pipeline.putBack')).toEqual([{ sliceId: SLICE, reason: 'Needs a new plan' }]);
  expect(panel('Put back')).toBeUndefined();
});

test('a step with a session opens its transcript only from each lane of a historical run, a step without one stays plain text', async () => {
  const screen = await open();
  const S1 = '66666666-6666-4666-8666-666666666666';
  const S2 = '77777777-7777-4777-8777-777777777777';
  await screen.show(detail({ steps: [
    { name: 'build', type: 'agent', status: 'succeeded', sessionId: S1 as never, startedAt: 1, endedAt: 2 },
    { name: 'merge', type: 'merge', status: 'pending' },
  ] }));
  await screen.answer('pipeline.runs', { more: false, runs: [{ runId: '44444444-4444-4444-8444-444444444444', sliceId: SLICE, sessionId: null, step: 'review', status: 'succeeded', startedAt: 5, endedAt: 6, steps: [
    { name: 'review', type: 'review', status: 'succeeded', sessionId: S1, agent: 'claude' },
    { name: 'review-2', type: 'review', status: 'succeeded', sessionId: S2, agent: 'codex' },
  ] }] });
  expect(document.querySelector('[aria-label="Steps"] button')).toBeNull();
  tab('Timeline');
  const opener = document.querySelector<HTMLButtonElement>('li[data-step="review"] button')!;
  opener.focus();
  act(() => opener.click());
  expect(document.body.textContent).toContain('Gate cards · review');
  expect(screen.transcripts()).toEqual([S1]);
  vi.useFakeTimers();
  try {
    act(() => document.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"]')[1]!.click());
    act(() => vi.runOnlyPendingTimers());
    expect(document.activeElement).toBe(opener);
  } finally {
    vi.useRealTimers();
  }

  const views = Array.from(document.querySelectorAll('ol[aria-label="Timeline"] button'));
  expect(views.map((each) => each.textContent)).toEqual(['Transcript', 'Transcript']);
  act(() => (views[1] as HTMLButtonElement).click());
  expect(document.body.textContent).toContain('Gate cards · review-2');
  expect(screen.transcripts()).toEqual([S1, S2]);
});

test('Timeline keeps one row per dispatch and links its transcript when the worker session arrives mid-step', async () => {
  const screen = await open();
  const sessionId = '66666666-6666-4666-8666-666666666666' as SessionId;
  const step = {
    name: 'build', type: 'agent', status: 'running', startedAt: 300, attempt: 2,
    dispatchId: '88888888-8888-4888-8888-888888888888' as DispatchId, sessionId: null,
  };
  const slice = detail({ steps: [step], events: [
    { at: 300, kind: 'dispatch', detail: 'build (attempt 2)' },
    { at: 300, kind: 'dispatch', detail: 'build' },
    { at: 100, kind: 'queue', detail: 'queued' },
  ] });
  const run = {
    runId: '44444444-4444-4444-8444-444444444444', sliceId: SLICE, sessionId: null, step: 'build',
    status: 'running', startedAt: 200, endedAt: null,
  };
  await screen.show(slice);
  await screen.answer('pipeline.runs', { more: false, runs: [{ ...run, steps: [step] }] });
  tab('Timeline');
  const timeline = document.querySelector('[aria-label="Timeline"]')!;
  expect(timeline.querySelector('button')).toBeNull();

  const live = { ...step, sessionId };
  await screen.show({ ...slice, steps: [live] });
  expect(screen.calls('pipeline.runs')).toHaveLength(2);
  expect(screen.calls('git.diff')).toHaveLength(1);
  await screen.answer('pipeline.runs', { more: false, runs: [{ ...run, steps: [live] }] });

  expect(Array.from(timeline.children, row => row.textContent?.replace(row.querySelector('time')?.textContent ?? '', ''))).toEqual([
    'Queue · queued', 'Attempt 1Running', 'Dispatch · build', 'Buildattempt 2Transcript',
  ]);
  const opener = timeline.querySelector<HTMLButtonElement>('li[data-step="build"] button[aria-label="Open build transcript"]')!;
  act(() => opener.click());
  expect(screen.transcripts()).toEqual([sessionId]);
});

test('Timeline links both dual-review lanes of one step, though the lower attempt gains its session last', async () => {
  const screen = await open();
  const [D1, D2] = ['88888888-8888-4888-8888-888888888881' as DispatchId, '88888888-8888-4888-8888-888888888882' as DispatchId];
  const [S1, S2] = ['66666666-6666-4666-8666-666666666661' as SessionId, '66666666-6666-4666-8666-666666666662' as SessionId];
  const lane = (dispatchId: DispatchId, attempt: number, sessionId: SessionId | null) => ({
    name: 'review', type: 'review', status: 'running', startedAt: 300 + attempt, attempt, dispatchId, sessionId,
  });
  const run = { runId: '44444444-4444-4444-8444-444444444444', sliceId: SLICE, sessionId: null, step: 'review', status: 'running', startedAt: 200, endedAt: null };
  // The slice view shows only the highest attempt of a step; `lanes` lists every running dispatch.
  const first = detail({ steps: [lane(D2, 2, S2)], lanes: [{ dispatchId: D1, sessionId: null }, { dispatchId: D2, sessionId: S2 }] });
  await screen.show(first);
  await screen.answer('pipeline.runs', { more: false, runs: [{ ...run, steps: [lane(D1, 1, null), lane(D2, 2, S2)] }] });
  tab('Timeline');
  const timeline = document.querySelector('[aria-label="Timeline"]')!;
  expect(timeline.querySelectorAll('button')).toHaveLength(1);

  await screen.show({ ...first, lanes: [{ dispatchId: D1, sessionId: S1 }, { dispatchId: D2, sessionId: S2 }] });
  expect(screen.calls('pipeline.runs')).toHaveLength(2);
  await screen.answer('pipeline.runs', { more: false, runs: [{ ...run, steps: [lane(D1, 1, S1), lane(D2, 2, S2)] }] });

  const openers = Array.from(timeline.querySelectorAll<HTMLButtonElement>('li[data-step="review"] button[aria-label="Open review transcript"]'));
  expect(openers).toHaveLength(2);
  openers.forEach((opener) => act(() => opener.click()));
  expect(screen.transcripts()).toEqual([S1, S2]);
});

test('the header links the slice\'s pull request from the plan, toned by where it stands', async () => {
  const screen = await open();
  await screen.show(detail());
  await screen.showPlan({ prNumber: 42, prUrl: 'https://gh/pull/42', prState: 'merged' });
  const link = document.querySelector<HTMLAnchorElement>('[role="dialog"] header a[data-pr-state]');
  expect([link?.textContent, link?.getAttribute('data-pr-state'), link?.getAttribute('href')]).toEqual(['PR #42', 'merged', 'https://gh/pull/42']);
});

test('Changes waits for the slice view before diffing, stays read-only on non-gate holds, keeps the sheet open on composer Esc, and clears drafts on resolve even after unmounting', async () => {
  const screen = await open();
  expect(screen.calls('git.diff')).toEqual([]); // waits until the slice view arrives
  await screen.show(detail({ ...held('owner_requested', 'Changes asked for at the gate') }));
  expect(screen.calls('git.diff')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  const diff = {
    source: 'worktree', baseCommit: null, headCommit: null, worktree: null, totalFiles: 1, truncatedFiles: false, totalAdditions: 1, totalDeletions: 0, slices: [],
    files: [{
      path: 'src/a.ts', oldPath: null, status: 'modified', binary: false, additions: 1, deletions: 0, truncated: false, truncatedReason: null, slices: [],
      hunks: [{ header: '@@ -1,1 +1,2 @@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [{ kind: 'add', oldLine: null, newLine: 2, text: 'next();' }] }],
    }],
  };
  await screen.answer('git.diff', diff);
  tab('Changes');
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="modified src/a.ts"]')!.click());
  expect(document.querySelector('[role="toolbar"][aria-label="Review"]')).toBeNull();
  expect(document.querySelector('button[aria-label^="Comment on"]')).toBeNull();

  await screen.show(detail({ ...held('no_model', 'No model available') }));
  await screen.answer('git.diff', diff);
  expect(document.querySelector('[role="toolbar"][aria-label="Review"]')).toBeNull();

  await screen.show(detail({ ...held('waiting_owner', 'Waiting at the review gate') }));
  await screen.answer('git.diff', diff);
  expect(document.querySelector('[role="toolbar"][aria-label="Review"]')).not.toBeNull();
  act(() => (document.querySelector('button[aria-label="Comment on line 2"]') as HTMLButtonElement).click());
  expect(document.querySelector('textarea[aria-label="Comment"]')).not.toBeNull();
  act(() => void document.querySelector('textarea[aria-label="Comment"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  expect(document.querySelector('textarea[aria-label="Comment"]')).toBeNull();
  expect(screen.closed()).toBe(0); // Esc dismissed the composer, not the slide-over

  act(() => (document.querySelector('button[aria-label="Comment on line 2"]') as HTMLButtonElement).click());
  type('Comment', 'Guard this');
  click('Add comment');
  expect(sessionStorage.getItem(`relay:diff-drafts:${SLICE}`)).toContain('Guard this');
  click('Request changes (1)');
  tab('Overview'); // unmount Changes before the resolve RPC returns
  await screen.answer('pipeline.resolve', { ok: true });
  expect(sessionStorage.getItem(`relay:diff-drafts:${SLICE}`)).toBeNull();

  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  expect(screen.closed()).toBe(1); // with no open composer, Esc closes the slide-over
});

test('the gate card shows the slice\'s Visual QA proof, opening it in the lightbox, and previews the slice\'s live worktree', async () => {
  window.location.hash = '';
  const screen = await open();
  await screen.show(detail({ ...held('waiting_owner', 'Waiting at the review gate'), attachments: [{ path: 'qa/gate-shot.png', kind: 'screenshot', note: '', source: 'slice' }] }));
  await screen.answer('git.diff', { source: 'worktree', baseCommit: null, headCommit: null, worktree: { path: '/w/build/1', branch: 'relay/one' }, totalFiles: 0, truncatedFiles: false, totalAdditions: 0, totalDeletions: 0, slices: [], files: [] });
  const gate = card('Review the work at its gate');
  const fetched = vi.fn(() => new Promise<Response>(() => undefined));
  vi.stubGlobal('fetch', fetched);
  act(() => gate?.querySelector<HTMLButtonElement>('button[aria-label="Open Gate shot"]')?.click());
  expect(String((fetched.mock.calls as unknown[][])[0]?.[0])).toContain('qa/gate-shot.png'); // the lightbox reads the record
  expect(gate?.textContent).toContain('Preview this slice');
  click('Preview this slice');
  expect(window.location.hash).toBe('#/p/p1/preview?target=%2Fw%2Fbuild%2F1');
});
