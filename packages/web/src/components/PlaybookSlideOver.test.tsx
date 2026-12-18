// @vitest-environment jsdom
import { recordUrlOf, type RunId, type SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { PlaybookSlideOver } from './PlaybookSlideOver';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly callId?: number; readonly subId?: string; readonly view?: { readonly name: string }; readonly call?: { readonly name: string } };

const RUN = '11111111-2222-4333-8444-555555555555' as RunId;
const SESSION = '66666666-6666-4666-8666-666666666666' as SessionId;
const step = (name: string, type: string, status: string, over: object = {}) => ({
  name, type, output: 'report', status, sessionId: null, artifacts: [], startedAt: null, endedAt: null, ...over,
});
const REPORT = { type: 'report', title: 'Launch research', path: 'reports/launch-research.md' };
/** After revision, the waiting gate still carries the previous dispatch's feedback. */
const run = (state: string, over: object = {}) => ({
  runId: RUN, workflowSlug: 'ui_design', title: 'UI Design', objective: 'Find the best launch week. Then plan around it.', state, error: null, createdAt: 0, updatedAt: 0,
  steps: [
    step('research', 'agent', 'succeeded', { sessionId: SESSION, artifacts: [REPORT], startedAt: 1_000, endedAt: 66_000, model: 'opus-5', runner: 'claude', summary: 'Found week 12' }),
    state === 'awaiting_gate'
      ? step('approve plan', 'gate', 'waiting', { summary: 'The owner sent the step before this gate back with this feedback:\nCheck week 12' })
      : step('approve plan', 'gate', 'succeeded', { endedAt: 70_000, summary: 'Approved by the owner.\n\nOwner guidance:\nGo', gateNote: 'Go' }),
  ],
  ...over,
});

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/** The slide-over on a fake wire: `show` pushes the `workRail` view with these playbooks. */
function open(runId: RunId | null = RUN) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const actions = { stop: vi.fn(() => Promise.resolve()), resolveGate: vi.fn(() => Promise.resolve()) };
  let closed = 0;
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <PlaybookSlideOver projectId="p1" runId={runId} actions={actions} onClose={() => void (closed += 1)} />
    </TransportProvider>,
  ));
  let rev = 0;
  const show = (...playbooks: object[]) =>
    act(() => events?.message(JSON.stringify({
      type: 'view.patch', subId: sent.find((message) => message.view?.name === 'workRail')?.subId, rev: (rev += 1),
      view: { name: 'workRail', value: { active: [], queued: [], recent: [], playbooks } },
    })));
  const calls = () => sent.filter((message) => message.type === 'rpc.call');
  /** Answers the latest `pipeline.runs` call with these dispatches, or fails it. */
  const answerRuns = (steps: object[] | Error) =>
    act(async () => {
      const callId = calls().at(-1)?.callId;
      events?.message(JSON.stringify(steps instanceof Error
        ? { type: 'rpc.error', callId, error: { code: 'failed', message: steps.message } }
        : { type: 'rpc.answer', callId, answer: { name: 'pipeline.runs', output: { runs: [{ runId: RUN, sliceId: null, sessionId: null, step: 'research', status: 'succeeded', startedAt: 1, endedAt: 2, steps }], more: false } } }));
      await Promise.resolve();
    });
  return { sent, actions, show, calls, answerRuns, closed: () => closed };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string | RegExp) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((each) => (typeof label === 'string' ? each.textContent?.trim() === label || each.getAttribute('aria-label') === label : label.test(each.textContent ?? '')))!;

// one place reads the open sheet, so each test states only what it expects of it
const text = () => dialog()?.textContent ?? '';
const header = () => dialog()?.querySelector('header')?.textContent ?? '';
const title = () => dialog()?.querySelector('h2')?.textContent;
const sheetClass = () => dialog()?.className ?? '';

test('no run shown means no sheet and no subscription', () => {
  const screen = open(null);
  expect(dialog()).toBeNull();
  expect(screen.calls()).toEqual([]);
  expect(screen.sent.filter((message) => message.type === 'view.sub')).toEqual([]);
});

test('a run opens as an inspector sheet that follows the workRail view: loading, then its objective, state and steps, then missing once it leaves the rail', () => {
  const screen = open();
  expect(sheetClass()).toContain('md:w-sheet-lg');
  expect(sheetClass()).toContain('max-md:h-[92vh]');
  expect(dialog()?.querySelector('[aria-label="Loading playbook"]')).not.toBeNull();
  expect(screen.sent.filter((message) => message.type === 'view.sub').map((message) => message.view?.name)).toEqual(['workRail']);

  screen.show(run('awaiting_gate'));
  expect(title()).toBe('Find the best launch week.');
  expect(header()).toContain('Waiting for approval');
  const tabs = dialog()!.querySelector('[aria-label="Playbook details"]')!;
  expect(Array.from(tabs.querySelectorAll('button'), (item) => item.textContent)).toEqual(['Overview', 'Artifacts', 'Transcript']);
  expect(tabs.classList.contains('h-7')).toBe(true);
  expect(header()).toContain('UI Design');
  expect(header()).not.toContain('ui_design');
  expect(header()).not.toContain('opus-5');
  expect(text()).toContain('Modelopus-5');
  expect(dialog()?.querySelectorAll('button[aria-label$=" transcript"]')).toHaveLength(0);
  expect(dialog()?.querySelector('section[aria-label="Objective"]')?.textContent).toContain('Then plan around it.');
  expect(text()).toContain('Found week 12');
  expect(text()).not.toContain('agent');
  const steps = Array.from(dialog()!.querySelectorAll('ol[aria-label="Steps"] > li'));
  expect(steps[0]?.textContent).toContain('Research');
  expect(steps[1]?.getAttribute('aria-current')).toBe('step');
  expect(steps[1]?.textContent).toContain('Waiting');
  expect(steps[0]?.textContent).toContain('1m'); // endedAt - startedAt
  expect(text()).not.toContain('Check week 12');
  act(() => button('Transcript').click());
  expect(text()).toContain('Check week 12');
  act(() => button('Overview').click());

  screen.show(run('completed'));
  expect(header()).toContain('Completed');
  expect(text()).toContain('Found week 12');
  expect(dialog()?.querySelector('footer')).toBeNull();
  act(() => button('Transcript').click());
  expect(text()).toContain('Your note: Go');
  expect(dialog()?.querySelector('textarea')).toBeNull();

  screen.show();
  expect(text()).toContain('This run is no longer on the rail.');
  act(() => button('Close').click());
  expect(screen.closed()).toBe(1);
});

test('a kept record opens in the viewer from its row, and a step that ran opens its transcript in a second sheet', async () => {
  const fetched: string[] = [];
  vi.stubGlobal('fetch', (url: string) => (fetched.push(url), Promise.resolve(new Response(null, { status: 404 }))));
  const screen = open();
  const completed = run('completed');
  screen.show({ ...completed, steps: [...completed.steps, step('design', 'agent', 'succeeded', { artifacts: [
    { type: 'design', title: 'Launch layout', path: 'designs/launch.html' },
    { type: 'screenshot', title: 'Mobile preview', path: 'qa/mobile.png' },
    REPORT,
  ] })] });

  expect(text()).not.toContain(REPORT.title);
  act(() => button('Artifacts').click());
  const groups = Array.from(dialog()!.querySelectorAll('section:not([hidden] *)'), (section) => [
    section.querySelector('h3')?.textContent, ...Array.from(section.querySelectorAll('button'), (row) => row.textContent),
  ]);
  expect(groups).toEqual([['Saved files', 'Launch researchReport', 'Launch layoutDesign'], ['QA screenshots', 'Mobile previewVisual QA screenshot']]);
  await act(async () => button(/Launch research/).click());
  expect(fetched).toEqual([recordUrlOf('p1', REPORT.path)]);
  // a record that is gone is said, in the sheet, rather than opening an empty viewer
  expect(text()).toContain('reports/launch-research.md: This file is no longer there.');

  act(() => button('Transcript').click());
  act(() => button('Open research transcript').click());
  const sheets = Array.from(document.querySelectorAll('[role="dialog"] h2'), (each) => each.textContent);
  expect(sheets).toEqual(['Find the best launch week.', 'Find the best launch week. · research']);
});

test('the subject consumes only a fully represented block and leaves safe Markdown', () => {
  const screen = open();
  const heading = '# **Launch**....';
  screen.show(run('completed', { objective: heading + '\n\nUse **Friday** and [skip](javascript:alert).' }));
  expect(title()).toBe('Launch…');
  const body = dialog()?.querySelector('section[aria-label="Objective"]');
  expect(body?.textContent).not.toContain('Launch');
  expect(body?.querySelector('strong')?.textContent).toBe('Friday');
  expect(body?.querySelector('[href^="javascript:"]')).toBeNull();
  screen.show(run('completed', { objective: heading }));
  expect(dialog()?.querySelector('section[aria-label="Objective"]')).toBeNull();
});

test('multiline emphasis stays together when deriving the title and removing a complete paragraph', () => {
  const screen = open();
  const objective = () => dialog()?.querySelector('section[aria-label="Objective"]');
  screen.show(run('completed', { objective: '**Polish the\nrelease page**\n\nKeep *Friday* free.' }));
  expect(title()).toBe('Polish the release page');
  expect(objective()?.textContent).toBe('Keep Friday free.');

  const paragraph = 'Polish the page.\r\nThen ship it.';
  screen.show(run('completed', { objective: '**' + paragraph + '**' }));
  expect(title()).toBe('Polish the page.');
  expect(objective()?.querySelector('strong')?.textContent).toBe(paragraph);
});

test('an opening GFM table stays in the objective and the drawer uses the workflow title', () => {
  const screen = open();
  screen.show(run('completed', { objective: '| Task | Day |\n| --- | --- |\n| Ship | Fri |' }));

  expect(title()).toBe('UI Design');
  const table = dialog()?.querySelector('section[aria-label="Objective"] table');
  expect(Array.from(table?.querySelectorAll('th') ?? [], (cell) => cell.textContent)).toEqual(['Task', 'Day']);
  expect(Array.from(table?.querySelectorAll('td') ?? [], (cell) => cell.textContent)).toEqual(['Ship', 'Fri']);
});

test('a shortened subject keeps the full objective available to expand and collapse', () => {
  const screen = open();
  const objective = 'word '.repeat(100).trim();
  screen.show(run('completed', { objective }));
  expect(dialog()?.querySelector('section[aria-label="Objective"]')?.textContent).toContain(objective);
  act(() => button('Show more').click());
  act(() => button('Show less').click());
  expect(button('Show more').getAttribute('aria-expanded')).toBe('false');
});

test('the human gate keeps a draft across tabs, requires feedback to revise and yields to Stop on a single running step', async () => {
  const screen = open();
  screen.show(run('awaiting_gate'));
  expect(button('Stop')).toBeDefined();
  expect(text()).toContain('Human gate');
  act(() => button('Revise').click());
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('Say what research should change, then redo it.');
  expect(screen.actions.resolveGate).not.toHaveBeenCalled();
  const note = dialog()!.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Try week 14');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => button('Artifacts').click());
  expect(dialog()?.querySelector('textarea')?.closest('[hidden]')).not.toBeNull();
  act(() => button('Overview').click());
  await act(async () => button('Revise').click());
  expect(screen.actions.resolveGate).toHaveBeenLastCalledWith(RUN, false, 'Try week 14', true);

  await act(async () => button('Approve').click());
  expect(screen.actions.resolveGate).toHaveBeenLastCalledWith(RUN, true, 'Try week 14');
  await act(async () => button('Stop').click());
  expect(screen.actions.resolveGate).toHaveBeenLastCalledWith(RUN, false, 'Try week 14');

  screen.show(run('running', { steps: [step('research', 'agent', 'running', { startedAt: 1_000 })] }));
  expect(dialog()?.querySelector('textarea')).toBeNull();
  expect(dialog()?.querySelector('ol[aria-label="Steps"]')).toBeNull();
  expect(button('Approve')).toBeUndefined();
  await act(async () => button('Stop').click());
  expect(screen.actions.stop).toHaveBeenCalledWith(RUN);
  act(() => button('Artifacts').click());
  expect(text()).toContain('No saved files yet.');
});

const DISPATCH = '77777777-7777-4777-8777-777777777777';
const dispatch = (name: string, over: object = {}) => ({ name, type: 'agent', status: 'succeeded', startedAt: 1_000, dispatchId: DISPATCH, ...over });

test('each step shows its latest dispatch\'s tokens and a handoff pill that unfolds, read from pipeline.runs by run id', async () => {
  const screen = open();
  screen.show(run('awaiting_gate'));
  expect(screen.calls().map((message) => message.call)).toEqual([{ name: 'pipeline.runs', input: { scope: 'one', runId: RUN } }]);
  await screen.answerRuns([
    dispatch('research', { dispatchId: '88888888-8888-4888-8888-888888888888', startedAt: 500, inputTokens: 1 }),
    dispatch('research', { effort: 'high', inputTokens: 12_000, outputTokens: 3_100, handoff: { kind: 'plan', tokens: 900, preview: 'Plan first', fromStep: null } }),
  ]);
  expect(text()).toContain('opus-5 · high');
  act(() => button('Transcript').click());
  const first = dialog()!.querySelector('ol[aria-label="Step transcripts"] > li')!;
  expect(first.querySelector('[data-step-tokens]')?.textContent).toBe('12k in · 0% cached · 3.1k out');
  act(() => first.querySelector<HTMLButtonElement>('[data-handoff] button')!.click());
  expect(first.textContent).toContain('Plan first');
  expect(dialog()!.querySelectorAll('[data-step-tokens]')).toHaveLength(1);
});

test('pipeline.runs is read once on open, re-read only when a step transitions, and a failure is a quiet caption', async () => {
  const screen = open();
  screen.show(run('awaiting_gate'));
  screen.show(run('awaiting_gate', { updatedAt: 5 })); // an unrelated rail patch
  expect(screen.calls()).toHaveLength(1);
  act(() => button('Transcript').click());
  await screen.answerRuns(new Error('boom'));
  expect(text()).toContain('Token and handoff details are unavailable right now.');
  expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
  expect(text()).toContain('Found week 12');
  screen.show(run('completed'));
  expect(screen.calls()).toHaveLength(2);
  await screen.answerRuns([dispatch('research', { inputTokens: 10 })]);
  expect(text()).not.toContain('unavailable');
});
