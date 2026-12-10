// @vitest-environment jsdom
import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { SliceSlideOver } from './SliceSlideOver';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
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
const card = (heading: string) => document.querySelector(`section[aria-label="${heading}"]`);
const badges = () => Array.from(document.querySelectorAll('[role="dialog"] header [data-slot="badge"]'), (each) => each.textContent);

const detail = (over: Partial<Detail> = {}): Detail => ({
  sliceId: SLICE, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: 'build',
  steps: [], checks: [], evidence: [], revisions: [], tasksDone: [1], events: [], more: false, ...over,
});
type Run = RpcOutput<'pipeline.runs'>['runs'][number];
const run = (over: Partial<Run>): Run => ({ runId: '44444444-4444-4444-8444-444444444444' as Run['runId'], sliceId: SLICE, sessionId: null, step: null, status: 'running', startedAt: 0, endedAt: null, ...over });

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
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
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    show: (value: Detail) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'slice')?.subId, rev: (rev += 1), view: { name: 'slice', value } }),
  };
  await screen.answer('roadmap.item', { title: 'Gate cards', plan });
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
const menuTrigger = () => document.querySelector<HTMLButtonElement>('[role="dialog"] header button[aria-label="More actions"]');
/** Opens the header's `⋯` menu and returns its items; the menu stays open for a pick. */
const openMenu = () => {
  const trigger = menuTrigger();
  if (trigger !== null) act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
};
const closeMenu = () => act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
/** The header's filled way forward, then each action behind `⋯` (marked so). */
const actionsOf = () => {
  const filled = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] header button'), (each) => each.textContent?.trim() ?? '').filter((text) => ACTS.includes(text));
  const more = openMenu().map((item) => `⋯${item.textContent ?? ''}`);
  if (more.length > 0) closeMenu();
  return [...filled, ...more];
};
const choose = (text: string) => {
  const item = openMenu().find((each) => each.textContent === text);
  if (item === undefined) throw new Error(`no menu item ${text}`);
  act(() => item.click());
};

test('the drawer header says where the slice sits, its title, type and state once, one filled way forward, Put back asking why, the rest behind ⋯', async () => {
  const screen = await open();
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  expect(dialog.className).toContain('md:w-[min(680px,92vw)]');
  expect(dialog.className).toContain('max-md:h-[92vh]'); // the phone's bottom sheet, a fixed height so it never collapses while closing
  expect(dialog.dataset.side).toBe('right');
  expect(dialog.className).not.toMatch(/slide-(in|out)/); // no per-screen motion fighting the shared sheet's vertical one
  await screen.show(detail({ state: 'planned' }));
  const header = dialog.querySelector('header') as HTMLElement;
  expect(Array.from(header.querySelectorAll('nav[aria-label="Breadcrumb"] span'), (each) => each.textContent)).toEqual(['M6', '11c']);
  expect(header.querySelector('h2')?.textContent).toBe('Gate cards');
  expect(badges()).toEqual(['Feature', 'Planned']);
  for (const word of ['Gate cards', 'Feature', 'Planned']) expect(dialog.textContent?.split(word)).toHaveLength(2);
  expect(button('Build').className).toContain('bg-primary');
  const shown: [Partial<Detail>, string[]][] = [
    [{ state: 'planned' }, ['Build', '⋯Delete slice']], // only a slice that never ran can be deleted
    [{ state: 'queued' }, ['Put back', '⋯Unqueue']],
    [{ state: 'active' }, ['Put back', '⋯Stop']],
    [{ state: 'active', nextRetryAt: 5 }, ['Retry', 'Put back', '⋯Stop']],
    [{ state: 'active', ...held('stopped', 'Stopped by you') }, ['Put back']], // its card retries
    [{ state: 'completed' }, ['⋯Revert']],
    [{ state: 'released' }, ['⋯Revert']],
  ];
  const seen: string[][] = [];
  for (const [over] of shown) {
    await screen.show(detail(over));
    seen.push(actionsOf());
  }
  expect(seen).toEqual(shown.map(([, labels]) => labels));

  choose('Revert');
  await screen.answer('pipeline.revert', { sliceId: REVERTED });
  expect(screen.calls('pipeline.revert')).toEqual([{ sliceId: SLICE }]);
  expect(screen.opened).toEqual([REVERTED]);

  // a preflight hold leaves the slice queued with nothing running: it is unqueued, never stopped
  await screen.show(detail({ state: 'queued', ...held('no_model', 'No model is available for build') }));
  expect(actionsOf()).toEqual(['Put back', '⋯Unqueue']);
  choose('Unqueue');
  expect(screen.calls('pipeline.stop')).toEqual([{ target: 'slice', sliceId: SLICE, unqueue: true }]);
  await screen.fail('pipeline.stop', 'Already running');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Already running');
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
    { sliceId: SLICE, of: 'gate', approve: false, note: 'Split the card' },
    { sliceId: SLICE, of: 'gate', approve: true, note: 'Split the card' },
  ]);
  await screen.answer('pipeline.resolve', { ok: true });

  await screen.show(detail({ ...held('needs_decision', 'The review and the tests disagree', { code: 'needs_decision', dispatchId: '33333333-3333-4333-8333-333333333333' as never, summary: 'The review and the tests disagree', findings: ['No test'] }) }));
  expect(card('The review and the tests disagree')?.textContent).toContain('The review and the tests disagreeNo test'); // the summary is the heading, said once
  expect(buttons().filter((text) => text === 'Put back')).toHaveLength(1); // the card's settle, not the header's too
  click('Accept as is');
  expect(screen.calls('pipeline.resolve').at(-1)).toEqual({ sliceId: SLICE, of: 'failure', settle: 'accept' });

  await screen.show(detail({
    ...held('no_model', 'No model is available for review', { code: 'no_model', workflowSlug: 'delivery', stepName: 'review', stepType: 'review', missingSlots: [{ runner: 'codex', model: 'gpt-5.5', reason: 'signed_out' }] }),
  }));
  expect(card('No model is available for review')?.textContent).toContain('gpt-5.5');
  expect(document.querySelector('a[href="#/settings/subscriptions?from=p1"]')).not.toBeNull();
  await screen.answer('pipeline.resolve', { ok: true });
  click('Resume');
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.answer('pipeline.retry', { ok: true });

  await screen.show(detail({ ...held('no_reviewer', 'No reviewer outside the claude family for review', { code: 'no_reviewer', workflowSlug: 'delivery', stepName: 'review', builderFamily: 'claude', configuredCount: 2 }) }));
  expect(card('No reviewer outside the claude family for review')?.textContent).toContain('2 configured, all from the claude family.');
  expect(document.querySelector('a[href="#/settings/workflows?from=p1"]')).not.toBeNull();
});

test('every hold but the gate shows its plain reason, what it carries and the control that moves it on; retrying has no card', async () => {
  const screen = await open();
  const log = Array.from({ length: 20 }, (_, at) => `line ${at + 1}`).join('\n');
  const shown: [Partial<Detail>, string, string, string, string][] = [
    [{ ...held('owner_requested', 'Changes asked for at the gate: split the card') }, 'Needs you', 'Changes asked for at the gate: split the card', '', 'Resume'],
    [{ ...held('check_did_not_run', 'The tests did not run', { code: 'check_did_not_run', stepName: 'test', lastError: log }) }, 'Check not run', 'The tests did not run', 'line 9', 'Retry'],
    [{ ...held('merge_failed', 'Merging into main failed', { code: 'merge_failed', files: ['src/a.ts'], lastError: 'CONFLICT (content): src/a.ts' }) }, 'Merge failed', 'Merging into main failed', 'src/a.tsCONFLICT (content): src/a.ts', 'Retry'],
    [{ ...held('quota', 'Out of quota on codex', { code: 'quota', runners: ['codex'], earliestResetAt: null }) }, 'Waiting for quota', 'Out of quota on codex', '', 'Resume'],
    [{ ...held('stopped', 'Stopped by you') }, 'Stopped', 'Stopped by you', '', 'Retry'],
  ];
  for (const [over, label, reason, body, control] of shown) {
    await screen.show(detail(over));
    expect(badges()).toEqual(['Feature', label]);
    const section = card(reason);
    expect(section?.querySelector('h3')?.textContent).toBe(reason);
    expect([section?.textContent?.startsWith(`${reason}${body}`), section?.textContent?.endsWith(control)]).toEqual([true, true]);
    expect(document.querySelector('textarea[aria-label="Note"]')).toBeNull(); // a refused gate is not the gate
  }
  await screen.show(detail(shown[1]?.[0]));
  expect(document.querySelector('pre[aria-label="Failure output"]')?.textContent).toBe(log.split('\n').slice(-12).join('\n'));
  click('Retry');
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.answer('pipeline.retry', { ok: true });

  await screen.show(detail({ state: 'active', nextRetryAt: 5 }));
  expect(badges()).toEqual(['Feature', 'Retrying']);
  expect(document.querySelector('[role="dialog"] section h3')).toBeNull();
});

test('the step track marks each step, times each from its own duration, and leaves out a repair step that never ran', async () => {
  const screen = await open();
  await screen.show(detail({ steps: [
    { name: 'build', type: 'agent', status: 'succeeded', durationMs: 240_000 },
    { name: 'review', type: 'review', status: 'running', durationMs: null },
    { name: 'repair', type: 'repair', status: 'pending' },
    { name: 'test', type: 'tests', status: 'failed', durationMs: 40_000 },
    { name: 'merge', type: 'merge', status: 'pending' },
  ] }));
  // the whole run's time is not a step's time
  await screen.answer('pipeline.runs', { runs: [run({ step: 'merge', status: 'succeeded', startedAt: 0, endedAt: 3_600_000 })], more: false });
  const marks = () => Array.from(document.querySelectorAll('[aria-label="Steps"] [data-step]'), (each) => `${each.getAttribute('data-step')}:${each.getAttribute('data-mark')}`);
  expect(marks()).toEqual(['build:done', 'review:active', 'test:failed', 'merge:pending']);
  const times = () => Array.from(document.querySelectorAll('[aria-label="Steps"] [data-step] > span:last-child'), (each) => each.textContent);
  expect(times()).toEqual(['4m', '', '40s', '']);
  expect(document.querySelector('[data-step="review"] [role="img"]')?.className).toContain('motion-safe:animate-pulse');

  await screen.show(detail({ ...held('waiting_owner', 'Waiting at the review gate'), steps: [{ name: 'review', type: 'review', status: 'running' }] }));
  expect(screen.calls('pipeline.runs')).toHaveLength(2); // read again as the slice moves
  expect(marks()).toEqual(['review:held']);
  expect(document.querySelector('[data-step="review"]')?.textContent).toBe('!reviewheld');

  await screen.show(detail({ ...held('stopped', 'Stopped by you'), steps: [{ name: 'review', type: 'review', status: 'running' }, { name: 'repair', type: 'repair', status: 'interrupted' }] }));
  expect(marks()).toEqual(['review:failed', 'repair:failed']);
  expect(document.querySelector('[data-step="review"] [role="img"]')?.textContent).toBe('×');
});

test('Overview shows the outcome, the facts strip, tickable tasks and the rest of the plan', async () => {
  const screen = await open();
  await screen.show(detail({
    checks: [{ checkId: 'gate-check', n: 1, status: 'met', reason: null, evidence: [], ruledBy: 'review', ruledAt: 1 }],
    revisions: [{ n: 2, commit: 'e0a3aa61ff', at: 1, met: 1, total: 1, current: true, outcome: null, outcomeText: null }],
  }));
  expect(document.querySelector('section[aria-label="Outcome"]')?.textContent).toBe('OutcomeGates resolve from the slide-over.');
  expect(Array.from(document.querySelectorAll('[role="dialog"] dl > div'), (cell) => cell.textContent)).toEqual(['Depends onM6 · 11aMerged', 'RevisionRev 2 · e0a3aa6', 'Checks1 / 1 met', 'TimingNot started']);
  click('M6 · 11aMerged');
  expect(screen.opened).toEqual([DEP]);
  const notes = document.querySelector('[role="dialog"] details');
  expect(notes?.querySelector('summary')?.textContent).toBe('Full plan notes');
  expect(notes?.querySelector('strong')?.textContent).toBe('gate');

  const box = (task: string) => document.querySelector(`[role="checkbox"][aria-label="${task}"]`)?.getAttribute('aria-checked');
  // tasks are numbered from 1, as the engine keeps them: `tasksDone: [1]` is the first task
  const tasks = () => document.querySelector('section[aria-label="Tasks"] .font-mono')?.textContent;
  expect([box('Build the card'), box('Write the test')]).toEqual(['true', 'false']);
  expect(tasks()).toBe('1/2');
  act(() => (document.querySelector('[aria-label="Write the test"]') as HTMLElement).click());
  expect(box('Write the test')).toBe('true');
  expect(tasks()).toBe('2/2');
  expect(screen.calls('roadmap.tick')).toEqual([{ sliceId: SLICE, task: 2, done: true }]);
  await screen.fail('roadmap.tick', 'Slice has no task 2');
  expect(box('Write the test')).toBe('false');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Slice has no task 2');

  click('1 / 1 met');
  expect(document.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe('Checks & Evidence 1');
  expect(document.querySelector('[data-check="gate-check"]')?.textContent).toBe('MetThe gate resolves'); // a ruled check with no reason says nothing more
  expect(document.querySelector('[data-check="gate-check"] [data-slot="badge"]')?.getAttribute('data-tone')).toBe('completed');
});

test('Overview lists the designs and specs between the outcome and the facts: own ones detachable, the milestone\'s marked and read-only', async () => {
  // the records folder holds only the inherited report, so the slice's own screenshot reads as missing
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(url === '/api/file/p1@records/reports/'
    ? { ok: true, status: 200, json: () => Promise.resolve({ entries: [{ name: 'm60-architect.md', isDir: false, mtimeMs: 1 }] }) }
    : { ok: false, status: 404 })));
  const screen = await open();
  await screen.show(detail({ attachments: [
    { path: 'qa/slide-over-390.png', kind: 'screenshot', note: '', source: 'slice' },
    { path: 'reports/m60-architect.md', kind: 'report', note: '§2.5', source: 'milestone' },
  ] }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  const section = document.querySelector('section[aria-labelledby]') as HTMLElement;
  expect(section.previousElementSibling?.getAttribute('aria-label')).toBe('Outcome');
  expect(section.nextElementSibling?.tagName).toBe('DL');
  expect(Array.from(section.querySelectorAll('li'), (row) => row.textContent)).toEqual(['Slide over 390No longer on disk · Screenshot', 'M60 architectM6Report · §2.5']);
  expect(document.querySelectorAll('[role="dialog"] header [data-slot="badge"]')).toHaveLength(2); // the header's badges stay as they were

  act(() => (document.querySelector('button[aria-label="Detach Slide over 390"]') as HTMLButtonElement).click());
  expect(screen.calls('roadmap.detach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'qa/slide-over-390.png' }]);
  await screen.fail('roadmap.detach', 'not attached');
  expect(document.querySelector('header [role="alert"]')?.textContent).toBe("Couldn't detach Slide over 390: not attached");
});

test('a one-task slice with `tasksDone: [1]` shows its only task ticked and unticks it as task 1', async () => {
  const screen = await open(['## Tasks', '', '- [ ] Ship it', ''].join('\n'));
  await screen.show(detail({ tasksDone: [1] }));
  const box = () => document.querySelector('[role="checkbox"][aria-label="Ship it"]')?.getAttribute('aria-checked');
  expect(box()).toBe('true');
  expect(document.querySelector('section[aria-label="Tasks"] .font-mono')?.textContent).toBe('1/1');
  act(() => (document.querySelector('[aria-label="Ship it"]') as HTMLElement).click());
  expect(screen.calls('roadmap.tick')).toEqual([{ sliceId: SLICE, task: 1, done: false }]);
});

test('a failed review shows its findings open right below its failure output, and again inside the Evidence disclosure', async () => {
  const screen = await open();
  await screen.show(detail({
    checks: [{ checkId: 'gate-check', n: 1, status: 'not-met', reason: null, evidence: [], ruledBy: 'review', ruledAt: 1 }],
    evidence: [{ id: 3, checkId: 'gate-check', kind: 'review', result: 'failed', text: 'Needs a test', files: [], by: 'review', at: 3, current: true, findings: ['No test for the gate'] }],
  }));
  click('Checks & Evidence 1');
  const check = document.querySelector('[data-check="gate-check"]') as HTMLElement;
  const tail = check.querySelector('pre[aria-label="Failure output"]') as HTMLElement;
  expect(tail.textContent).toBe('Needs a test');
  expect(tail.nextElementSibling?.matches('ul[aria-label="Findings"]')).toBe(true);
  expect(tail.nextElementSibling?.closest('details')).toBeNull();
  expect(check.querySelector('details ul[aria-label="Findings"]')?.textContent).toBe('No test for the gate');
});

test('Checks & Evidence shows the verdict and each check with its evidence; Activity groups events and runs by revision and pages older', async () => {
  const screen = await open();
  await screen.show(detail({
    checks: [{ checkId: 'gate-check', n: 1, status: 'not-met', reason: 'No test yet', evidence: [], ruledBy: 'review', ruledAt: 1 }],
    revisions: [
      { n: 1, commit: 'abcdef1234', at: 100, met: 0, total: 1, current: false, outcome: 'changes', outcomeText: 'Add a test' },
      { n: 2, commit: null, at: 250, met: 0, total: 1, current: true, outcome: null, outcomeText: null },
    ],
    evidence: [
      { id: 1, checkId: 'gate-check', kind: 'tests', result: 'failed', text: 'gate.test.ts failed', files: ['gate.test.ts'], by: 'tests', at: 1, current: true },
      { id: 2, checkId: null, kind: 'review', result: 'passed', text: 'Looks right', files: [], by: 'review', at: 2, current: true, findings: ['Name the helper', 'Drop the log'] },
    ],
    events: [{ at: 300, kind: 'step', detail: 'review started' }], more: true,
  }));
  await screen.answer('pipeline.runs', { runs: [run({ step: 'build', status: 'succeeded', startedAt: 260, endedAt: 280 })], more: false });
  click('Checks & Evidence 1');
  const verdict = document.querySelector('section[aria-label="Verdict"]')?.textContent;
  expect(verdict).toBe('ChangesRev 1 · abcdef1Add a test');
  expect(document.querySelector('section[aria-label="Verdict"] [data-slot="badge"]')?.getAttribute('data-tone')).toBe('retrying');
  const check = document.querySelector('[data-check="gate-check"]');
  expect(check?.textContent).toContain('Not metThe gate resolvesNo test yet');
  expect(check?.querySelector('pre[aria-label="Failure output"]')?.textContent).toBe('gate.test.ts failed'); // the failure is open to read
  expect(check?.querySelector('details pre')?.textContent).toBe('gate.test.ts failed');
  // a review's findings are a list in its evidence, not spliced into its text
  const loose = document.querySelector('section[aria-label="Slice evidence"]');
  expect(Array.from(loose?.querySelectorAll('details ul[aria-label="Findings"] li') ?? [], (each) => each.textContent)).toEqual(['Name the helper', 'Drop the log']);
  expect(loose?.querySelector('details pre')?.textContent).toBe('Looks right');

  click('Activity');
  const rows = () => Array.from(document.querySelectorAll('[aria-label="Activity"] > li'), (row) => row.textContent ?? '');
  const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? '';
  expect(rows().map((row) => row.slice(0, 30))).toEqual([expect.stringMatching(/^REVISION 2stepreview started/), expect.stringMatching(/^succeededbuild run/)]);
  click('Load older');
  expect(button('Load older').disabled).toBe(true);
  expect(screen.calls('pipeline.slice')).toEqual([{ sliceId: SLICE, before: 300 }]);
  await screen.fail('pipeline.slice', 'Engine away');
  expect(dialog()).toContain('Engine away');
  click('Load older');
  await screen.answer('pipeline.slice', detail({ events: [{ at: 200, kind: 'step', detail: 'queued' }], more: true }));
  expect(dialog()).not.toContain('Engine away');
  click('Load older');
  expect(screen.calls('pipeline.slice').at(-1)).toEqual({ sliceId: SLICE, before: 200 });
  await screen.answer('pipeline.slice', detail({ events: [{ at: 50, kind: 'step', detail: 'planned' }], more: false }));
  expect(rows().map((row) => row.replace(/(run|started|queued|planned).*$/, '$1'))).toEqual(['REVISION 2stepreview started', 'succeededbuild run', 'REVISION 1stepqueued', 'stepplanned']);
  expect(buttons()).not.toContain('Load older');

  // the newest evidence rules: a later pass, newest first even at the same time, closes the open failure
  const passed = { id: 2, checkId: 'gate-check', kind: 'tests', result: 'passed', text: 'gate.test.ts passed', files: [], by: 'tests', at: 1, current: true } as const;
  await screen.show(detail({
    checks: [{ checkId: 'gate-check', n: 1, status: 'met', reason: null, evidence: [], ruledBy: 'tests', ruledAt: 2 }],
    evidence: [passed, { ...passed, id: 1, result: 'failed', text: 'gate.test.ts failed' }],
  }));
  click('Checks & Evidence 1');
  expect(document.querySelector('[data-check="gate-check"] details')).not.toBeNull();
  expect(document.querySelector('pre[aria-label="Failure output"]')).toBeNull();
});
