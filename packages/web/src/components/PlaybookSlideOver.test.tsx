// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { recordUrlOf, type RunId, type SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { PlaybookSlideOver } from './PlaybookSlideOver';
type Sent = { readonly type: string; readonly callId?: number; readonly subId?: string; readonly view?: { readonly name: string; readonly runId?: string }; readonly call?: { readonly name: string } };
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
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });

/** The slide-over on a fake wire: `show` pushes the `workRail` view with these playbooks. */
function open(runId: RunId | null = RUN) {
  const { sent, events, socket } = openWire<Sent>();
  const actions = { stop: vi.fn(() => Promise.resolve()), resolveGate: vi.fn(() => Promise.resolve()) };
  let closed = 0;
  const root = pageRoot();
  act(() => root.render(
    <TransportProvider socket={socket}>
      <PlaybookSlideOver projectId="p1" runId={runId} actions={actions} onClose={() => void (closed += 1)} />
    </TransportProvider>,
  ));
  let rev = 0;
  const show = (...playbooks: object[]) =>
    act(() => events?.message(JSON.stringify({
      type: 'view.patch', subId: sent.find((message) => message.view?.name === 'workRail')?.subId, rev: (rev += 1),
      view: { name: 'workRail', value: { active: [], queued: [], gates: [], playbooks } },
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
  /** Answers the by-id `workRail` subscription with this run (null when there is none). */
  const showNamed = (named: object | null) =>
    act(() => events?.message(JSON.stringify({
      type: 'view.patch', subId: sent.find((message) => message.view?.name === 'workRail' && message.view.runId === RUN)?.subId, rev: (rev += 1),
      view: { name: 'workRail', value: { run: named, active: [], queued: [], gates: [], playbooks: [] } },
    })));
  return { sent, actions, show, showNamed, calls, answerRuns, closed: () => closed };
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string | RegExp) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((each) => (typeof label === 'string' ? each.textContent?.trim() === label || each.getAttribute('aria-label') === label : label.test(each.textContent ?? '')))!;

// one place reads the open sheet, so each test states only what it expects of it
const text = () => dialog()?.textContent ?? '';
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
  // each row reads title, then `Kind · filename`, then its Open/Preview cue
  expect(groups).toEqual([
    ['Saved files', 'Launch researchReport · launch-research.mdOpen', 'Launch layoutDesign · launch.htmlPreview'],
    ['QA screenshots', 'Mobile previewVisual QA screenshot · mobile.pngPreview'],
  ]);
  await act(async () => button(/Launch research/).click());
  expect(fetched).toEqual([recordUrlOf('p1', REPORT.path)]);
  act(() => button('Transcript').click());
  act(() => button('Open Research transcript').click());
  const sheets = Array.from(document.querySelectorAll('[role="dialog"] h2'), (each) => each.textContent);
  expect(sheets).toEqual(['Find the best launch week.', 'Find the best launch week. · Research']);
});
test('the approval form keeps a draft across tabs, requires feedback to revise and yields to Stop on a single running step', async () => {
  const screen = open();
  screen.show(run('awaiting_gate'));
  expect(button('Stop')).toBeDefined();
  act(() => button('Request changes').click());
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('Say what Research should change, then redo it.');
  expect(screen.actions.resolveGate).not.toHaveBeenCalled();
  const note = dialog()!.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Try week 14');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => button('Artifacts').click());
  expect(dialog()?.querySelector('textarea')?.closest('[hidden]')).not.toBeNull();
  act(() => button('Overview').click());
  await act(async () => button('Request changes').click());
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
});
test('a step that ran several models lists each lane and opens that lane\'s own transcript', () => {
  const screen = open();
  const OTHER = '99999999-9999-4999-8999-999999999999' as SessionId;
  const lane = (n: number, sessionId: SessionId, model: string) => ({ lane: n, state: 'succeeded', sessionId, runner: 'claude', model, artifacts: [] });
  const done = run('completed');
  screen.show({ ...done, steps: [{ ...done.steps[0]!, lanes: [lane(0, SESSION, 'opus-5'), lane(1, OTHER, 'sonnet-5')] }] });
  const overview = () => dialog()!.querySelector('dl')!;
  expect(overview().textContent).toContain('ModelsOpus 5SucceededTranscriptSonnet 5SucceededTranscript');
  act(() => button('Transcript').click());
  expect(button('Open Research transcript')).toBeUndefined(); // the step row defers to its lanes
  act(() => button('Overview').click());
  const rows = Array.from(overview().querySelectorAll('ul[aria-label="Research models"] li'), (each) => each.textContent);
  expect(rows).toEqual(['Opus 5SucceededTranscript', 'Sonnet 5SucceededTranscript']);
  const before = screen.sent.length;
  act(() => button('Open sonnet-5 transcript for Research').click());
  const opened = JSON.stringify(screen.sent.slice(before));
  expect(opened).toContain(OTHER);
  expect(opened).not.toContain(SESSION);
});
test('a Prototype run links to its Prototype from Overview and closes the sheet', () => {
  const screen = open();
  screen.show(run('completed', { prototype: { sessionId: '44444444-3333-4444-8555-666666666666', title: 'Dark mode', branch: 'pair/dark-mode' } }));
  const anchor = Array.from(dialog()!.querySelectorAll('a')).find((each) => each.textContent === 'Dark mode')!;
  act(() => anchor.click());
  expect(window.location.hash).toBe('#/p/p1/work?view=worktrees&worktree=44444444-3333-4444-8555-666666666666');
  expect(screen.closed()).toBe(1);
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
  const facts = dialog()!.querySelector('dl')!;
  expect(facts.querySelector('[title="opus-5"]')?.textContent).toBe('Opus 5');
  expect(facts.textContent).toContain('Opus 5 · High');
  act(() => button('Transcript').click());
  const first = dialog()!.querySelector('ol[aria-label="Step transcripts"] > li')!;
  expect(first.querySelector('[title="opus-5"]')?.textContent).toBe('Opus 5');
  act(() => first.querySelector<HTMLButtonElement>('[data-handoff] button')!.click());
  expect(dialog()!.querySelectorAll('[data-step-tokens]')).toHaveLength(1);
});
test('a run the rail no longer lists is asked for by its id, and only then', async () => {
  const screen = open();
  screen.show();
  expect(dialog()?.querySelector('[aria-label="Loading playbook"]')).not.toBeNull();
  screen.showNamed(run('completed'));
  expect(text()).toContain('Find the best launch week.');
  expect(screen.calls().map((message) => message.call)).toEqual([{ name: 'pipeline.runs', input: { scope: 'one', runId: RUN } }]);
  screen.showNamed(null);
  expect(text()).toContain('This run could not be found.');
});
test('pipeline.runs is read once on open, re-read only when a step transitions, and a failure is a quiet caption', async () => {
  const screen = open();
  screen.show(run('awaiting_gate'));
  screen.show(run('awaiting_gate', { updatedAt: 5 })); // an unrelated rail patch
  expect(screen.calls()).toHaveLength(1);
  act(() => button('Transcript').click());
  await screen.answerRuns(new Error('boom'));
  expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
  screen.show(run('completed'));
  expect(screen.calls()).toHaveLength(2);
  await screen.answerRuns([dispatch('research', { inputTokens: 10 })]);
});
