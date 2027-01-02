// @vitest-environment jsdom
import { encodeSurfaceDetails } from '@relay-v3/contract';
import { pendingLeadDraft, setPendingLeadDraft } from './lead-draft-handoff';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import type { DispatchId, RpcOutput, RunId, SessionId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { BELOW_MD } from '../ui/use-media-query';
import { SliceSlideOver } from './SliceSlideOver';
type Sent = { readonly type: string; readonly subId?: string; readonly stream?: { readonly name: string; readonly sessionId?: string }; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
type Detail = RpcOutput<'pipeline.slice'>;
const SLICE = '11111111-1111-4111-8111-111111111111' as SliceId;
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
/** A FlatGroup section by its label. */
const panel = (title: string) => Array.from(document.querySelectorAll('[role="dialog"] section')).find((each) => each.getAttribute('aria-label') === title || each.querySelector(':scope > header')?.textContent?.startsWith(title));
/** Below `md` the one media query the sheet asks, `BELOW_MD`, matches: a phone. */
const stubPhone = () => void ((window as { matchMedia?: unknown }).matchMedia = (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} }));
const detail = (over: Partial<Detail> = {}): Detail => ({
  sliceId: SLICE, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: 'build',
  steps: [], checks: [], evidence: [], revisions: [], tasksDone: [1], events: [], more: false, ...over,
});
afterEach(() => { unmountPages(); sessionStorage.clear(); delete (window as { matchMedia?: unknown }).matchMedia; vi.unstubAllGlobals(); });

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
  const root = pageRoot();
  const render = (sliceId: SliceId | null) => act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <SliceSlideOver projectId="p1" sliceId={sliceId} place="M6 · 11c" deps={[{ sliceId: DEP, place: 'M6 · 11a', status: { kind: 'merged', label: 'Merged' } }]}
          onClose={() => void (closed += 1)} onOpenSlice={(id) => void opened.push(id)} />
      </TooltipProvider>
    </TransportProvider>,
  ));
  render(SLICE);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  let rev = 0;
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const screen = {
    opened,
    sliceReads: () => sent.filter(message => message.view?.name === 'slice').length,
    closed: () => closed,
    hide: () => render(null),
    calls: (name: string) => named(name).map((message) => message.call?.input),
    /** The sessions whose transcripts were followed, in order. */
    transcripts: () => sent.filter((message) => message.type === 'stream.sub' && message.stream?.name === 'chat').map((message) => message.stream?.sessionId),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    /** The plan view with the slice carrying `over`. */
    showPlan: (over: object, parent: object = {}) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'plan')?.subId, rev: (rev += 1), view: { name: 'plan', value: { milestones: [{ milestoneId: '33333333-3333-4333-8333-333333333333', code: 'M6', title: 'Work', purpose: '', status: 'active', ...parent, slices: [{ sliceId: SLICE, title: 'Gate cards', state: 'completed', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [], ...over }] }] } } }),
    /** The work rail with the slice carrying `over`. */
    showRail: (over: object) => say({ type: 'view.patch', subId: sent.findLast((message) => message.view?.name === 'workRail')?.subId, rev: (rev += 1), view: { name: 'workRail', value: { active: [{ sliceId: SLICE, milestoneId: '33333333-3333-4333-8333-333333333333', milestoneCode: 'M6', milestoneTitle: 'Work', title: 'Gate cards', state: 'active', hold: null, nextRetryAt: null, currentStep: 'build', workflowSlug: 'feature', queuedSeq: null, updatedAt: 0, ...over }], queued: [], playbooks: [], gates: [] } } }),
    show: (value: Detail) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'slice')?.subId, rev: (rev += 1), view: { name: 'slice', value } }),
  };
  if (named('roadmap.item').length > 0) await screen.answer('roadmap.item', { title: '**Gate cards**', plan });
  return screen;
}
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).map((each) => each.textContent?.trim() ?? '');
const hrefs = () => Array.from(document.querySelectorAll('a'), (each) => each.getAttribute('href'));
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
test('System settings take the screen from the drawer, so its scrim never covers the Settings Dock, and it returns when they close', async () => {
  window.location.hash = '#/p/p1/work?settings=server';
  try {
    const screen = await open();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(screen.calls('roadmap.item')).toEqual([]);
    window.location.hash = '#/p/p1/work';
    await act(async () => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  } finally { window.location.hash = ''; }
});
test('closing keeps the drawer mounted as closed so its exit animation can play', async () => {
  // jsdom runs no CSS animations: name one per state so Radix holds the content as a browser would
  const real = window.getComputedStyle.bind(window);
  const styles = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
    if (el.getAttribute('data-slot') !== 'sheet-content') return real(el, pseudo);
    return { get animationName() { return el.getAttribute('data-state') === 'open' ? 'in' : 'out'; }, display: 'flex', getPropertyValue: () => '' } as unknown as CSSStyleDeclaration;
  });
  try {
    const screen = await open();
    screen.hide();
    expect(document.querySelector('[data-slot="sheet-content"]')?.getAttribute('data-state')).toBe('closed');
    expect(document.querySelector('[data-slot="sheet-content"]')?.textContent).toContain('Gate cards');
  } finally { styles.mockRestore(); }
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
  expect([document.querySelector('[role="alert"]')?.textContent, screen.closed()]).toEqual([expect.stringContaining('Something went wrong on Relay’s side.'), 0]);
  choose('Delete slice');
  click('Delete slice');
  await screen.answer('roadmap.remove', { ok: true });
  expect(screen.closed()).toBe(1);
});
test('a gate needs a note to send back, and each owner hold resolves through its own card without repeating the header', async () => {
  const screen = await open();
  await screen.show(detail({ ...held('waiting_owner', 'Waiting at the review gate') })); // the runner's gate hold
  click('Request changes');
  expect(document.querySelector('textarea[aria-label="Note"]')?.getAttribute('aria-invalid')).toBe('true');
  expect(screen.calls('pipeline.resolve')).toEqual([]);
  type('Note', 'Split the card');
  click('Request changes');
  await screen.answer('pipeline.resolve', { ok: true });
  click('Approve & continue');
  expect(screen.calls('pipeline.resolve')).toEqual([
    { sliceId: SLICE, of: 'gate', approve: false, note: 'Split the card', revise: true },
    { sliceId: SLICE, of: 'gate', approve: true, note: 'Split the card' },
  ]);
  await screen.answer('pipeline.resolve', { ok: true });
  await screen.show(detail({ ...held('needs_decision', 'The review and the tests disagree', { code: 'needs_decision', dispatchId: '33333333-3333-4333-8333-333333333333' as never, summary: 'The review and the tests disagree', findings: ['No test'] }) }));
  expect(buttons().filter((text) => text === 'Put back')).toHaveLength(1);
  expect(card('Needs decision')?.textContent).toContain('No test');
  click('Approve as-is');
  expect(screen.calls('pipeline.resolve').at(-1)).toEqual({ sliceId: SLICE, of: 'failure', settle: 'accept' });
  window.location.hash = '#/p/p1/work?tab=board';
  await screen.show(detail({
    ...held('no_model', 'No model is available for review', { code: 'no_model', workflowSlug: 'delivery', stepName: 'review', stepType: 'review', missingSlots: [{ runner: 'codex', model: 'gpt-5.5', reason: 'signed_out' }] }),
  }));
  expect(card('No model ready')?.textContent).toContain('gpt-5.5');
  expect(buttons()).toContain('Open Subscriptions');
  await screen.answer('pipeline.resolve', { ok: true });
  click('Resume');
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.answer('pipeline.retry', { ok: true });
  await screen.show(detail({ ...held('no_reviewer', 'No reviewer outside the claude family for review', { code: 'no_reviewer', workflowSlug: 'delivery', stepName: 'review', builderFamily: 'claude', configuredCount: 2 }) }));
  expect(card('Reviewer needed')?.textContent).toContain('An independent reviewer is needed');
  expect(buttons()).toContain('Edit workflow');
});
test('a stuck build shows findings instead of internal details and prepares a Lead draft', async () => {
  const screen = await open();
  const summary = { code: 'escalation_exhausted', stepName: 'review', attempts: 3, lastError: 'Saving failed' } as const;
  const findings = ['Write lost', 'Missing error message. '.repeat(15) + 'Restore the save button.'];
  const reason = 'The same check failed three times.';
  await screen.show(detail(held(summary.code, reason, { ...summary, findings })));
  const stuck = card('Build stuck')!;
  expect(stuck.textContent).not.toContain(summary.lastError);
  expect(stuck.textContent).not.toContain('Put back');
  expect(stuck.textContent).not.toContain('Restore the save button.');
  expect(stuck.textContent).toContain('Write lost');
  click('Ask Lead to fix');
  const draft = pendingLeadDraft('p1');
  setPendingLeadDraft('p1', null);
  for (const context of ['Gate cards', reason, ...findings]) expect(draft).toContain(context);
  expect(window.location.hash).toBe('#/p/p1/lead');
  click('Technical details');
  for (const finding of findings) expect(stuck.textContent).toContain(finding);
  click('Technical details');
  await screen.show(detail(held(summary.code, 'Build stuck', summary)));
  expect(card('Build stuck')?.textContent).not.toContain(summary.lastError);
  click('Technical details');
  expect(card('Build stuck')?.textContent).toContain(summary.lastError);
  expect(card('Build stuck')?.querySelector('ul')).toBeNull();
});
test('failure holds offer recovery through the control that moves it on; retrying announces the scheduled attempt', async () => {
  const screen = await open();
  const log = Array.from({ length: 20 }, (_, at) => `line ${at + 1}`).join('\n');
  await screen.show(detail(held('check_did_not_run', 'The tests did not run', { code: 'check_did_not_run', stepName: 'test', lastError: encodeSurfaceDetails('Could not start checks', log, ['Error: no executable']) })));
  expect(document.body.textContent).toContain('Error: no executable');
  expect(document.body.textContent).not.toContain('line 1');
  click('Technical details');
  expect(document.body.textContent).toContain(log);
  expect(buttons()).toContain('Ask Lead to fix');
  click('Try again');
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.answer('pipeline.retry', { ok: true });
  await screen.show(detail({ state: 'active', nextRetryAt: 5 }));
  expect(document.body.textContent).toContain('Retry scheduled');
});
test('merge, quota, stopped and main check holds offer recovery for their cause', async () => {
  const screen = await open();
  await screen.show(detail(held('merge_failed', 'Merge failed', { code: 'merge_failed', files: ['index.ts'], lastError: 'Conflict on line 4' })));
  const conflict = card('Merge conflict')!;
  expect(conflict.textContent).toContain('index.ts');
  click('Technical details');
  expect(conflict.textContent).toContain('Conflict on line 4');
  expect(Array.from(conflict.querySelectorAll('button'), b => b.textContent)).toEqual(expect.arrayContaining(['Ask Lead to resolve', 'Try again']));
  await screen.show(detail(held('quota', 'Limit', { code: 'quota', runners: ['codex'], earliestResetAt: 1000 })));
  expect(document.body.textContent).toContain('Resumes automatically at ');
  expect(buttons()).toContain('Edit workflow');
  click('Resume now');
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.answer('pipeline.retry', { ok: true });
  await screen.show(detail(held('stopped', 'Stopped')));
  expect(card('Stopped')?.textContent).toContain('You stopped this build');
  expect(card('Stopped')?.querySelector('button')).toBeNull();
  expect(buttons().filter(label => ACTS.includes(label))).toEqual(['Put back', 'Retry']);
  await screen.show(detail(held('baseline_failing', 'Main failed')));
  expect(document.body.textContent).toContain('Relay paused new merges until the main branch checks pass again.');
  expect(buttons()).toEqual(expect.arrayContaining(['Recheck now', 'Ask Lead to fix']));
  click('View main checks');
  expect(window.location.hash).toBe('#/p/p1/work?panel=checks');
});
test('sign-off approves only the displayed checks and refreshes a stale decision without replaying it', async () => {
  const screen = await open();
  await screen.show(detail(held('owner_requested', 'Checks not ruled: manual-ok (Owner verified); docs-ok (Docs updated)')));
  expect(card('Confirm checks')).toBeTruthy();
  expect(buttons()).not.toContain('Approve checks');

  type SignOff = Extract<Detail['holdDetail'], { code: 'owner_requested' }>;
  const row = { proof: 'review', reason: null, ruledBy: null, ruledAt: null };
  const snapshot = (destination: SignOff['destination'], revision: number): SignOff => ({
    code: 'owner_requested', kind: 'checks_sign_off', destination,
    expectedHold: { runId: '22222222-2222-4222-8222-222222222222' as RunId, code: 'owner_requested', since: 1, revision, checkedTip: 'abc', destination, evidenceHash: 'hash' },
    checks: [
      { ...row, checkId: 'z', text: 'Keep Sports; retain Live', status: 'failed', reason: encodeSurfaceDetails('Expected two filters, received none', 'Detailed comparison', ['FAIL filters']) },
      { ...row, checkId: 'a', text: 'Compare snapshots', status: 'unruled' },
    ],
  });
  const show = (value: SignOff) => screen.show(detail(held('owner_requested', 'Confirm these checks before merging: obsolete', value)));
  const first = snapshot({ mode: 'milestone_branch', milestoneId: 'm46', code: 'M46', branch: 'guide' }, 1);
  await show(first);
  const review = () => panel('Checks to review');
  const reviewText = () => review()?.textContent;
  const rows = Array.from(review()?.querySelectorAll('li') ?? []);
  expect(rows.map(li => li.querySelector('strong')?.textContent)).toEqual(['Keep Sports; retain Live', 'Compare snapshots']);
  expect(rows[0]?.textContent).toContain('Failed');
  expect(rows[0]?.textContent).toContain('Expected two filters, received none');
  expect(buttons()).toContain('Ask Lead to fix');
  expect(reviewText()).toContain('FAIL filters');
  expect(reviewText()).not.toContain('Detailed comparison');
  click('Technical details');
  expect(reviewText()).toContain('Detailed comparison');
  expect(rows[1]?.textContent).toContain('No rule');
  expect(reviewText()).toContain('milestone branch (M46 · guide). No pull request is opened yet.');
  expect(buttons().filter(label => label === 'Approve checks')).toHaveLength(1);
  click('Approve checks');
  const accept = { sliceId: SLICE, of: 'failure', settle: 'accept' };
  expect(screen.calls('pipeline.resolve')).toEqual([{ ...accept, expectedHold: first.expectedHold }]);
  const reads = screen.sliceReads();
  const next = snapshot({ mode: 'direct', branch: 'stable' }, 2);
  await screen.answer('pipeline.resolve', { ok: false, stale: held('owner_requested', 'Confirm these checks before merging: updated', next) });
  expect(screen.sliceReads()).toBe(reads + 1);
  expect(button('Approve checks').disabled).toBe(true);
  await show(next);
  expect(reviewText()).toContain('directly into stable');
  expect(screen.calls('pipeline.resolve')).toHaveLength(1);
  click('Approve checks');
  expect(screen.calls('pipeline.resolve').at(-1)).toEqual({ ...accept, expectedHold: next.expectedHold });
  await screen.answer('pipeline.resolve', { ok: true });
  expect(button('Approve checks').disabled).toBe(true);
  await show(snapshot({ mode: 'pull_request', branch: 'develop', autoMerge: true }, 3));
  expect(reviewText()).toContain('pull request into develop with auto-merge enabled');
  await show(snapshot({ mode: 'pr_fix', number: 185, branch: 'filters' }, 4));
  expect(reviewText()).toContain('updates pull request #185 on filters');
  await show(snapshot({ mode: 'no_merge' }, 5));
  expect(reviewText()).toContain('without a merge or pull request');
  click('Re-run checks');
  expect(screen.calls('pipeline.resolve').at(-1)).toMatchObject({ of: 'failure', settle: 'retry', expectedHold: expect.anything() });
});
test('failed acceptance reasons expand and copy their technical details', async () => {
  const screen = await open();
  const log = 'Comparison failed\nExpected 2, received 0';
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await screen.show(detail({ checks: [{
    checkId: 'gate-check', n: 1, status: 'not-met', ruledBy: 'review', ruledAt: 16, evidence: [],
    reason: encodeSurfaceDetails('Check failed', log, ['FAIL filters']),
  }] }));
  tab('Checks');
  const row = document.querySelector('[data-check="gate-check"]')!;
  expect(row.textContent).toContain('FAIL filters');
  expect(row.textContent).not.toContain(log);
  click('Technical details');
  expect(row.textContent).toContain(log);
  await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="Copy technical details"]')!.click());
  expect(writeText).toHaveBeenCalledWith(log);
});

/** One step's waterfall answer holding `runs`. */
const waterfall = (runs: readonly { readonly checkRunId: number; readonly outcome: string; readonly cwd?: string }[], summary: string | null = null): RpcOutput<'efficiency.sliceWaterfall'> => ({
  sliceId: SLICE, title: 'Gate cards', sliceKind: 'feature', state: 'active', hold: null, releaseId: null, runId: null,
  runs: [], events: [], truncated: false,
  summary: { deliveryMs: null, queueWaitMs: null, holdWaitMs: null, llmActiveMs: 0, checkDurationMs: 6, checkLeaseWaitMs: 0,
    costUsd: null, reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, cacheHitRate: null },
  steps: [{ dispatchId: 'd1', stepName: 'test', stepType: 'command', role: null, runner: null, model: null, effort: null,
    state: 'done', outcome: 'failed', verdict: null, failureKind: 'tests_failed', costUsd: null, costSource: 'unknown',
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0,
    activeMs: 0, waitMs: 0, createdAt: 1, endedAt: 2, attempt: 1, summary,
    checkRuns: runs.map(run => ({ command: 'npm test', phase: 'initial', durationMs: 3, classification: null, leaseWaitMs: null, cpuMs: null, peakRssMb: null, peakProcs: null, ...run })) }],
});

test('failed commands keep output and Lead drafts separate within a step', async () => {
  const screen = await open();
  const failures = ['FAIL views/chats.test.ts', 'FAIL views/cards.test.ts'];
  const outputs = failures.map((line, i) => ['game', 'web'][i] + ': npm test: exited 1, 2 passed, 1 failed\n' + 'noise\n'.repeat(20) + line);
  await screen.show(detail({ evidence: outputs.map((text, i) => ({
    id: 20 + i, checkRunId: i + 2, checkId: null, kind: 'tests', result: 'failed', text,
    highlights: [failures[i]!], files: [], by: 'build', at: 16, current: true,
  })) }));
  tab('Checks');
  await screen.answer('efficiency.sliceWaterfall', waterfall([
    { checkRunId: 1, outcome: 'passed' }, { checkRunId: 2, cwd: 'game', outcome: 'failed' }, { checkRunId: 3, cwd: 'web', outcome: 'failed' },
  ], encodeSurfaceDetails('Tests failed', undefined, failures)));
  expect(screen.calls('pipeline.slice')).toEqual([]); // every output is already in the slice's evidence
  const rows = document.querySelectorAll('[aria-label="Project checks"] [role="alert"]');
  expect(rows).toHaveLength(2);
  rows.forEach((row, i) => {
    expect(row.textContent).toContain(failures[i]);
    expect(row.textContent).not.toContain(failures[1 - i]);
    expect(row.textContent).not.toContain('noise');
    const actions = Array.from(row.querySelectorAll('button'));
    expect(actions.map(action => action.textContent)).toEqual(['Technical details', 'Ask Lead to fix']);
    act(() => actions[0]!.click());
    expect(row.textContent).toContain(outputs[i]);
    act(() => actions[1]!.click());
    const draft = pendingLeadDraft('p1');
    for (const word of ['Gate cards', 'npm test', i ? 'web' : 'game', failures[i]]) expect(draft).toContain(word);
    expect(draft).not.toContain(failures[1 - i]);
    setPendingLeadDraft('p1', null);
  });
});

test('failed commands older than the newest evidence read their output in bounded batches', async () => {
  const screen = await open();
  const output = (id: number): Detail['evidence'][number] => ({
    id: id * 2, checkRunId: id, checkId: null, kind: 'tests', result: 'failed', text: `npm test: exited 1\nnoise ${id}\nFAIL old-${id}.test.ts`,
    highlights: [`FAIL old-${id}.test.ts`], files: [], by: 'build', at: 16, current: true,
  });
  await screen.show(detail({ evidence: [output(60)] }));
  tab('Checks');
  const ids = Array.from({ length: 60 }, (_, i) => i + 1);
  await screen.answer('efficiency.sliceWaterfall', waterfall(ids.map(checkRunId => ({ checkRunId, outcome: 'failed' }))));
  const alerts = () => Array.from(document.querySelectorAll('[aria-label="Project checks"] [role="alert"]'));
  expect(alerts()).toHaveLength(1); // the rest wait for their output, so no draft goes out without it
  expect(screen.calls('pipeline.slice')).toEqual([{ sliceId: SLICE, limit: 1, checkRunIds: ids.slice(0, 50) }]);
  await screen.answer('pipeline.slice', detail({ evidence: ids.slice(0, 50).map(output) }));
  expect(screen.calls('pipeline.slice')[1]).toEqual({ sliceId: SLICE, limit: 1, checkRunIds: ids.slice(50, 59) });
  const first = alerts()[0]!;
  expect(first.textContent).toContain('FAIL old-1.test.ts');
  const [details, askLead] = Array.from(first.querySelectorAll('button'));
  act(() => details!.click());
  expect(first.textContent).toContain('noise 1');
  act(() => askLead!.click());
  expect(pendingLeadDraft('p1')).toContain('FAIL old-1.test.ts');
  setPendingLeadDraft('p1', null);

  await screen.fail('pipeline.slice', 'engine stopped');
  const retry = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Project checks"] button')).find(each => /^(Retry|Try again)$/.test(each.textContent ?? ''));
  act(() => retry!.click());
  await screen.answer('pipeline.slice', detail({ evidence: ids.slice(50, 59).map(output) }));
  expect(screen.calls('pipeline.slice')).toHaveLength(3);
  expect(alerts().map(row => /old-\d+/.exec(row.textContent ?? '')?.[0])).toEqual(ids.map(id => `old-${id}`));
});
test('drawer-line: Overview lists attached records and only own records can be detached', async () => {
  const screen = await open();
  await screen.show(detail({ attachments: [
    { path: 'qa/slide-over-390.png', kind: 'screenshot', note: '', source: 'slice' },
    { path: 'reports/m60-architect.md', kind: 'report', note: '§2.5', source: 'milestone' },
  ] }));
  await screen.answer('files.list', { retentionDays: null, files: [{ path: 'reports/m60-architect.md', kind: 'report', name: 'm60-architect.md', title: 'M60 architect', summary: null, alwaysInclude: false, bytes: 1, mtimeMs: 1, attachments: [], origin: null }] });
  const line = document.querySelector('[aria-label="Attached records"]');
  expect(line?.textContent).toContain('Attached2');
  expect(line?.querySelector('[aria-label="From milestone M6"]')?.textContent).toBe('M6');
  expect(Array.from(line?.querySelectorAll('button[aria-label^="Detach "]') ?? [], (button) => button.getAttribute('aria-label'))).toEqual(['Detach Slide over 390']);
  await act(async () => line?.querySelector<HTMLButtonElement>('button[aria-label="Detach Slide over 390"]')?.click());
  expect(screen.calls('roadmap.detach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'qa/slide-over-390.png' }]);
  await screen.fail('roadmap.detach', 'not attached');
  expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn't detach Slide over 390.*Something went wrong on Relay’s side\./);
  tab('Plan');
  expect(document.querySelector('[aria-label="Attached records"]')).toBeNull();
});
test('on a phone the actions move to a sticky footer of 44px buttons, Put back asks why there, and the hold card stacks', async () => {
  stubPhone();
  const screen = await open();
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  await screen.show(detail({ state: 'active', nextRetryAt: 5 })); // the header keeps its badges, never its actions
  expect(Array.from(dialog.querySelectorAll('header button'), (each) => each.getAttribute('aria-label'))).toEqual(['Close']);
  expect(actionsOf('footer')).toEqual(['Stop', 'Put back', 'Retry']);
  click('Put back');
  expect(dialog.querySelector('footer textarea[aria-label="Why put it back"]')).not.toBeNull();
  expect(buttons()).not.toContain('Retry'); // the note's own buttons too
  type('Why put it back', 'Wrong approach');
  click('Put back'); // the form's confirm
  expect(screen.calls('pipeline.putBack')).toEqual([{ sliceId: SLICE, reason: 'Wrong approach' }]);
  expect(dialog.querySelector('footer textarea')).toBeNull();
  await screen.answer('pipeline.putBack', { ok: true });
  await screen.show(detail({ ...held('owner_requested', 'Changes asked for at the gate') }));
  expect(actionsOf('footer')).toEqual(['Stop', 'Put back']);
  expect(card('Changes asked for at the gate')?.textContent?.endsWith('Resume')).toBe(true);
  await screen.show(detail({ ...held('needs_decision', 'The review and the tests disagree') }));
  const settles = Array.from(card('Needs decision')?.querySelectorAll('button') ?? []);
  expect(settles.map((each) => each.textContent)).toEqual(['Reply & continue', 'Approve as-is']);
  expect(actionsOf('footer')).toEqual(['Stop', 'Put back']);
  type('Reply', 'Keep the tests');
  click('Reply & continue');
  expect(screen.calls('pipeline.resolve')).toEqual([{ sliceId: SLICE, of: 'failure', settle: 'retry', note: 'Keep the tests' }]);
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
test('Timeline keeps one row per dispatch and links its transcript when the worker session arrives mid-step, naming its machine only once it has a slot', async () => {
  const screen = await open();
  const sessionId = '66666666-6666-4666-8666-666666666666' as SessionId;
  const step = { name: 'build', type: 'agent', status: 'running', startedAt: 300, attempt: 2, dispatchId: '88888888-8888-4888-8888-888888888888' as DispatchId, sessionId: null };
  const slice = detail({ steps: [step], events: [
    // As the engine sends them: steps by display name, an event that recorded nothing with no detail.
    { at: 300, kind: 'dispatch', detail: 'Build (attempt 2)' },
    { at: 300, kind: 'dispatch', detail: 'Build' },
    { at: 150, kind: 'retry_scheduled', detail: 'until 1970-01-01T00:00:00.250Z' },
    { at: 100, kind: 'queued', detail: '' },
  ] });
  const run = { runId: '44444444-4444-4444-8444-444444444444', sliceId: SLICE, sessionId: null, step: 'build', status: 'running', startedAt: 200, endedAt: null };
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
  const rows = Array.from(timeline.children, row => row.textContent?.replace(row.querySelector('time')?.textContent ?? '', ''));
  expect(rows).toEqual([
    'Added to the build queue', expect.stringMatching(/^Will try again automatically · until \S/), 'Attempt 1Running', 'Step started · Build', 'Buildattempt 2Main hostTranscript',
  ]);
  expect(rows[1]).not.toContain('1970-01-01T');
  await screen.showRail({ waitingFor: 'agent_slot' });
  expect(timeline.textContent).not.toContain('Main host');
  await screen.showRail({ waitingFor: null });
  expect(timeline.textContent).toContain('Main host');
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
test('Timeline and checks show side-by-side reviews as lanes, keep attempt 2 for the next round, and match events by attempt or round', async () => {
  const screen = await open();
  const lane = (n: number, round: number, laneNo: number, verdict: 'approve' | 'changes_needed') => ({
    name: 'review', type: 'review', status: 'succeeded', startedAt: round * 300, endedAt: round * 300 + 1, attempt: n, round, lane: laneNo, laneCount: 2, verdict,
    dispatchId: `88888888-8888-4888-8888-88888888888${n}` as DispatchId, sessionId: null,
  });
  const steps = [lane(1, 1, 1, 'approve'), lane(2, 1, 2, 'changes_needed'), lane(3, 2, 1, 'approve'), lane(4, 2, 2, 'approve')];
  // Round one as recorded with raw attempts, round two with rounds.
  await screen.show(detail({ events: [
    { at: 600, kind: 'dispatch', detail: 'Review (attempt 2)' },
    { at: 600, kind: 'dispatch', detail: 'Review (attempt 2)' },
    { at: 300, kind: 'dispatch', detail: 'Review (attempt 2)' },
    { at: 300, kind: 'dispatch', detail: 'Review' },
  ] }));
  await screen.answer('pipeline.runs', { more: false, runs: [{ runId: '44444444-4444-4444-8444-444444444444', sliceId: SLICE, sessionId: null, step: 'review', status: 'succeeded', startedAt: 200, endedAt: 700, steps }] });
  tab('Timeline');
  const timeline = document.querySelector('[aria-label="Timeline"]')!;
  expect(timeline.textContent).not.toContain('Step started');
  const rows = Array.from(timeline.querySelectorAll('li[data-step="review"]'), (row) => row.textContent ?? '');
  expect(rows).toHaveLength(4);
  expect(rows[0]).toContain('Reviewlane 1 of 2');
  expect(rows[1]).toContain('Reviewlane 2 of 2Changes needed');
  expect(rows[1]).not.toContain('attempt');
  expect(rows[3]).toContain('Reviewattempt 2lane 2 of 2');
  expect(timeline.querySelectorAll('[aria-label="Changes needed"]')).toHaveLength(1);
  tab('Checks');
  const read = waterfall([{ checkRunId: 1, outcome: 'passed' }]);
  await screen.answer('efficiency.sliceWaterfall', { ...read, steps: read.steps.map((each) => ({ ...each, attempt: 2, round: 1, lane: 2, laneCount: 2 })) });
  expect(document.body.textContent).toContain('Attempt 1 · lane 2 of 2');
});
test('Changes waits for the slice view before diffing, stays read-only on non-gate holds, keeps the sheet open on composer Esc, and clears drafts on resolve even after unmounting', async () => {
  const screen = await open();
  expect(screen.calls('git.diff')).toEqual([]); // waits until the slice view arrives
  await screen.show(detail({ ...held('owner_requested', 'Changes asked for at the gate') }));
  expect(screen.calls('git.diff')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  const diff = {
    source: 'worktree', baseCommit: null, headCommit: null, worktree: null, totalFiles: 1, totalAdditions: 1, totalDeletions: 0, slices: [],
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
  await screen.answer('git.diff', { source: 'worktree', baseCommit: null, headCommit: null, worktree: { path: '/w/build/1', branch: 'relay/one' }, totalFiles: 0, totalAdditions: 0, totalDeletions: 0, slices: [], files: [] });
  const gate = card('Ready for your review');
  const fetched = vi.fn(() => new Promise<Response>(() => undefined));
  vi.stubGlobal('fetch', fetched);
  act(() => gate?.querySelector<HTMLButtonElement>('button[aria-label="Open Gate shot"]')?.click());
  expect(String((fetched.mock.calls as unknown[][])[0]?.[0])).toContain('qa/gate-shot.png'); // the lightbox reads the record
  click('Preview this slice');
  expect(window.location.hash).toBe('#/p/p1/preview?target=%2Fw%2Fbuild%2F1');
});
test('reverting opens the new slice and unqueue sends the preflight flag', async () => {
  const screen = await open();
  const reverted = '22222222-2222-4222-8222-222222222222' as SliceId;
  await screen.show(detail({ state: 'released' }));
  click('Revert');
  expect(screen.calls('pipeline.revert')).toEqual([{ sliceId: SLICE }]);
  await screen.answer('pipeline.revert', { sliceId: reverted });
  expect(screen.opened).toEqual([reverted]);
  await screen.show(detail({ state: 'queued', ...held('no_model', 'No model is available for build') }));
  click('Unqueue');
  expect(screen.calls('pipeline.stop')).toEqual([{ target: 'slice', sliceId: SLICE, unqueue: true }]);
});
test('Overview, Checks, and Timeline format model and effort names via ModelBadge with raw slug tooltips', async () => {
  const screen = await open();
  const step = {
    name: 'review', type: 'review', status: 'succeeded', startedAt: 300, endedAt: 900,
    model: 'claude-opus-4-6', runner: 'claude', effort: 'xhigh', dispatchId: '88888888-8888-4888-8888-888888888888' as DispatchId, sessionId: null,
  };
  await screen.show(detail({
    currentStep: 'review',
    steps: [step],
    revisions: [{ n: 1, commit: 'abcdef1234567', at: 200, current: true, outcome: 'approved', outcomeText: 'Looks good', met: 1, total: 1 }],
  }));
  const overview = document.querySelector('dl')!;
  expect(overview.querySelector('[title="claude-opus-4-6"]')?.textContent).toBe('Claude Opus 4.6');
  expect(overview.textContent).toContain('Claude Opus 4.6 · XHigh');
  await screen.answer('pipeline.runs', {
    more: false,
    runs: [{ runId: '44444444-4444-4444-8444-444444444444', sliceId: SLICE, sessionId: null, step: 'review', status: 'succeeded', startedAt: 200, endedAt: 900, steps: [step] }],
  });
  tab('Checks');
  expect(panel('Code review')?.querySelector('[title="claude-opus-4-6"]')?.textContent).toBe('Claude Opus 4.6');
  tab('Timeline');
  const header = document.querySelector('li[data-step="review"] header')!;
  expect(header.querySelector('[title="claude-opus-4-6"]')?.textContent).toBe('Claude Opus 4.6');
  expect(header.textContent).toContain('Claude Opus 4.6 · XHigh');
});

test('tasks are read-only: they show what the view says is done, and a click changes nothing', async () => {
  const screen = await open('## Tasks\n\n- [ ] Ship it\n- [x] Announce it\n');
  await screen.show(detail({ tasksDone: [1] }));
  tab('Plan');
  const rows = () => Array.from(panel('Implementation steps')!.querySelectorAll<HTMLElement>('[role="listitem"]'));
  const states = () => rows().map((row) => row.querySelector('[aria-label]')?.getAttribute('aria-label'));
  expect(panel('Implementation steps')!.textContent).toContain('1/2');
  expect(states()).toEqual(['Done', 'Pending']);
  expect(panel('Implementation steps')!.querySelector('[role="checkbox"]')).toBeNull();
  act(() => rows().forEach((row) => row.querySelector<HTMLElement>('div')!.click()));
  expect(screen.calls('roadmap.tick')).toEqual([]);
  expect(states()).toEqual(['Done', 'Pending']);
});

test('the plan reads outcome, then acceptance checks, then implementation steps; a standard plan shows no second copy', async () => {
  const screen = await open('## Outcome\n\nOwners see it.\n\n## Tasks\n\n- [ ] Ship it\n\n## Acceptance\n\n- [ ] It shows (proof: tests | id: shown)\n- [ ] an unreadable check\n');
  await screen.show(detail());
  tab('Plan');
  const text = document.querySelector('[role="dialog"]')!.textContent!;
  expect(text).toContain('Owners see it.');
  expect(text.indexOf('Owners see it.')).toBeLessThan(text.indexOf('Acceptance checks'));
  expect(text.indexOf('Acceptance checks')).toBeLessThan(text.indexOf('Implementation steps'));
  expect(text).not.toContain('Full plan');
  expect(text).not.toContain('Additional notes');
  screen.hide();
});

test('work-detail-pr-section: a related fix before push points to the original without claiming it is open', async () => {
  const screen = await open();
  await screen.show(detail({ state: 'completed', currentStep: null }));
  await screen.showPlan({}, { prNumber: 10, prState: 'open' });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Complete locally');
  expect(hrefs()).toContain('#/p/p1/work?milestone=33333333-3333-4333-8333-333333333333');
  await screen.showPlan({ relatedPrNumber: 14 });
  const related = panel('Related fix #14');
  expect(related).toBeDefined();
  expect(related?.textContent).not.toMatch(/open/i);
  await screen.showPlan({ prNumber: 15, prUrl: 'https://github.com/o/r/pull/15' });
  expect(panel('Related fix #14')).toBeUndefined();
  expect(hrefs()).toContain('https://github.com/o/r/pull/15');
});

test('Timeline loads older attempts and events, numbering attempts from the whole total', async () => {
  const screen = await open();
  const run = (n: number) => ({ runId: `4444444${n}-4444-4444-8444-444444444444`, sliceId: SLICE, sessionId: null, step: 'build', status: 'succeeded', startedAt: n * 100, endedAt: n * 100 + 1, steps: [] });
  await screen.show(detail({ more: true, events: [{ at: 900, kind: 'queued', detail: 'newest' }] }));
  await screen.answer('pipeline.runs', { more: true, total: 3, runs: [run(3)] });
  tab('Timeline');
  const timeline = () => document.querySelector('[aria-label="Timeline"]')!.textContent;
  expect(timeline()).toContain('Attempt 3');
  expect(document.body.textContent).toContain('Showing 1 of 3 attempts');
  click('Load older');
  expect(screen.calls('pipeline.runs').at(-1)).toEqual({ scope: 'list', sliceId: SLICE, before: 300 });
  expect(screen.calls('pipeline.slice').at(-1)).toEqual({ sliceId: SLICE, before: 900 });
  await screen.answer('pipeline.runs', { more: false, total: 3, runs: [run(2), run(1)] });
  await screen.answer('pipeline.slice', detail({ more: false, events: [{ at: 50, kind: 'queued', detail: 'oldest' }] }));
  expect(timeline()).toContain('Attempt 1');
  expect(timeline()).toContain('oldest');
  expect(timeline()).toContain('newest');
  expect(document.body.textContent).not.toContain('Load older');
});
