// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed, type ChatActions } from './ChatFeed';
import type { PlaybookActions } from './PlaybookRunCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom lays nothing out: a scroller shows 600 px, and a scroll moves it where it was asked to and says so
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
  return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
});
HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
  this.scrollTop = typeof options === 'object' ? (options.top ?? 0) : 0;
  queueMicrotask(() => this.dispatchEvent(new Event('scroll')));
};

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => {
    const body = '# Build profile\n\nWebpack dominates.';
    return Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/markdown; charset=utf-8', 'content-length': String(body.length) }), text: () => Promise.resolve(body) });
  }));
});

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const actions: ChatActions = {
  answer: () => Promise.resolve(),
  loadSlicePlan: () => Promise.resolve(''),
  release: () => Promise.resolve(),
  move: () => Promise.resolve(),
  upload: () => Promise.resolve(''),
  fileUrl: (path) => `/api/file/p-a/${path}`,
  filesExist: () => Promise.resolve([]),
  loadItemBlob: () => Promise.resolve(''),
};

const RUN = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const STEP_SESSION = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const step = (name: string, status: string, more: Record<string, unknown> = {}) => ({ name, type: 'agent', output: 'report', status, artifacts: [], sessionId: null, startedAt: null, endedAt: null, ...more });

/** The engine's `playbook_run` notice (item 1), as `PlaybookRunner.saveCard` writes it. */
const notice = (state: string, steps: readonly object[], error: string | null = null, initiatedBy = 'owner', objective = 'Why is the build slow?'): ChatItem => ({
  kind: 'notice', id: 1, ordinal: 1, turnId: null, at: 1_796_637_600_000, streaming: false, noticeKind: 'playbook_run', state,
  text: JSON.stringify({ runId: RUN, workflowSlug: 'investigate', title: 'Investigate', objective, initiatedBy, state, steps, error }),
});

const settle = () => act(async () => { await Promise.resolve(); });
const card = () => document.querySelector<HTMLElement>('[data-slot="card"]');
const buttons = () => Array.from(card()?.querySelectorAll<HTMLButtonElement>('button') ?? []);
const button = (text: string) => buttons().find((each) => each.textContent?.includes(text) || each.getAttribute('aria-label')?.includes(text));

function mount(): (items: readonly ChatItem[], playbook?: PlaybookActions | null) => Promise<void> {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  const recordUrl = (path: string) => `/api/file/p-a@records/${path}`;
  return async (items, playbook = null) => {
    act(() => root.render(<TooltipProvider><ChatFeed turns={new Map()} items={items} running={false} openNeeds={null} actions={actions} artifactActions={{ recordUrl }} playbook={playbook} /></TooltipProvider>));
    await settle();
  };
}

test('a single running step is one flat row with one spinner: step and route apart, a markdown-free objective, Open agent and Stop', async () => {
  const stop = vi.fn<PlaybookActions['stop']>(() => Promise.resolve());
  const openStep = vi.fn<PlaybookActions['openStep']>();
  const run = notice('running', [step('investigate', 'running', { startedAt: 5, sessionId: STEP_SESSION, model: 'gpt-5.4', effort: 'high' })], null, 'owner', 'Find **why** the `build` is *slow*');
  await mount()([run], { stop, resolveGate: vi.fn(), openStep });

  expect(card()?.querySelector('details')).toBeNull();
  expect(card()?.querySelectorAll('[data-tone="active"]')).toHaveLength(1);
  expect(card()?.textContent?.match(/Investigate/gi)?.length).toBe(2); // the card title and the one step row
  expect(text('.justify-between')).toMatch(/^Investigategpt-5\.4 · high · \d+/);
  expect(card()?.textContent).toContain('Find why the build is slow');
  await act(async () => button('Open agent')?.click());
  expect(openStep).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN }), expect.objectContaining({ sessionId: STEP_SESSION }));
  await act(async () => button('Stop')?.click());
  expect(stop).toHaveBeenCalledWith(RUN);
});

test('a running playbook shows its routed model, effort and elapsed time, opens a step transcript, and stops; completed, it opens what each step kept', async () => {
  const stop = vi.fn<PlaybookActions['stop']>(() => Promise.reject(new Error('Run already ended')));
  const openStep = vi.fn<PlaybookActions['openStep']>();
  const render = mount();
  const running = [step('investigate', 'running', { sessionId: STEP_SESSION, startedAt: 5 }), step('draft', 'pending')];
  await render([notice('running', running)], { stop, resolveGate: vi.fn(), openStep });
  expect(text('summary')).toMatch(/investigate · \d+/); // Older notices omit the route.

  const routed = [step('investigate', 'running', { sessionId: STEP_SESSION, startedAt: 5, model: 'gpt-5.4', effort: 'high' }), step('draft', 'pending')];
  await render([notice('running', routed)], { stop, resolveGate: vi.fn(), openStep });

  expect(text('[data-slot="card-head"]')).toBe('InvestigateRunning');
  expect(text('[aria-current="step"]')).toBe('Investigate');
  expect(text('summary')).toMatch(/^gpt-5\.4 · high · \d+/);
  await act(async () => card()?.querySelector('summary')?.click());
  expect(card()?.textContent).toContain('Why is the build slow?');
  // the track owns the one spinner; the open step row says Running in words
  expect(card()?.querySelectorAll('[data-tone="active"]')).toHaveLength(1);
  expect(text('details li')).toContain('Running');

  // only a step with a session opens its transcript
  expect(button('draft')).toBeUndefined();
  await act(async () => button('Open investigate transcript')?.click());
  expect(openStep).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN, title: 'Investigate' }), expect.objectContaining({ name: 'investigate', sessionId: STEP_SESSION }));

  // Stop asks the engine, and says why when it cannot
  await act(async () => button('Stop')?.click());
  await settle();
  expect(stop).toHaveBeenCalledWith(RUN);
  expect(card()?.textContent).toContain('Run already ended');
  expect(button('Stop')?.disabled).toBe(false);

  // the engine rewrites the one card: completed, no Stop, and a kept report opens in the viewer
  const report = { type: 'report', title: 'Build profile', path: 'reports/build-profile.md' };
  await render([notice('completed', [step('investigate', 'succeeded', { sessionId: STEP_SESSION, artifacts: [report] }), step('draft', 'succeeded', { artifacts: [{ type: 'screenshot', title: 'Home QA', path: 'qa/home.png' }] })])], { stop, resolveGate: vi.fn(), openStep });
  expect(document.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
  expect(text('summary')).toBe('Completed· Investigate · 2 attachments');
  expect(card()?.hasAttribute('open')).toBe(false);
  await act(async () => card()?.querySelector('summary')?.click());
  expect(document.body.textContent).toContain('Home QAVisual QA screenshot');
  expect(button('Stop')).toBeUndefined();
  await act(async () => button('Build profile')?.click());
  await settle();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Webpack dominates.');
});

test('a failed or stopped run says why without Stop; without actions nothing opens; a notice it cannot read stays a plain notice', async () => {
  const render = mount();
  await render([notice('failed', [step('investigate', 'succeeded'), step('draft', 'failed', { sessionId: STEP_SESSION })], 'Step draft failed: runner crashed')]);
  expect(text('summary strong')).toBe('Failed');
  expect(card()?.textContent).toContain('Step draft failed: runner crashed');
  expect(buttons()).toHaveLength(0);

  await render([notice('stopped', [step('investigate', 'stopped'), step('draft', 'pending')], 'Stopped by the owner')], { stop: vi.fn(), resolveGate: vi.fn(), openStep: vi.fn() });
  expect(text('summary strong')).toBe('Stopped');
  expect(card()?.textContent).toContain('Stopped by the owner');
  expect(button('Stop')).toBeUndefined();

  await render([{ kind: 'notice', id: 1, ordinal: 1, turnId: null, at: 0, streaming: false, noticeKind: 'playbook_run', state: 'running', text: 'not json' }]);
  expect(card()).toBeNull();
  expect(document.body.textContent).toContain('not json');
});

test('a run a trigger started says so beside its state; one the owner started does not', async () => {
  const render = mount();
  await render([notice('running', [], null, 'trigger')]);
  expect(text('[data-slot="card-head"]')).toContain('Trigger');
  await render([notice('running', [], null, 'owner')]);
  expect(text('[data-slot="card-head"]')).not.toContain('Trigger');
});

const text = (selector: string) => card()?.querySelector(selector)?.textContent;
/** Types into a controlled textarea the way React hears it. */
const type = (field: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

test('a run parked at its gate asks the owner: approve or stop with an optional note, busy while asked, why it failed; settled, it shows the note; read-only it shows no controls', async () => {
  const resolveGate = vi.fn<PlaybookActions['resolveGate']>(() => Promise.reject(new Error('Run is not waiting at a gate')));
  const actions: PlaybookActions = { stop: vi.fn(), resolveGate, openStep: vi.fn() };
  const render = mount();
  const parked = notice('awaiting_gate', [step('investigate', 'succeeded'), step('approve', 'waiting', { type: 'gate' })]);
  await render([parked], actions);

  expect(text('[data-slot="card-head"]')).toContain('Needs approval');
  expect(text('[aria-current="step"]')).toBe('Approve, needs your input');
  expect(button('Stop')).toBeDefined();

  // Approve hands the note over and says why when refused; it stays usable
  const note = card()!.querySelector('textarea')!;
  await type(note, 'Skip the cache');
  await act(async () => button('Approve')?.click());
  expect(resolveGate).toHaveBeenLastCalledWith(RUN, true, 'Skip the cache');
  await settle();
  expect(text('[role="alert"]')).toBe('Run is not waiting at a gate');
  expect(button('Approve')?.disabled).toBe(false);

  // controls are disabled while an answer is out
  let answer: () => void = () => undefined;
  resolveGate.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(undefined); }));
  await act(async () => button('Stop')?.click());
  expect(resolveGate).toHaveBeenLastCalledWith(RUN, false, 'Skip the cache');
  expect([button('Approve')?.disabled, button('Stop')?.disabled, note.disabled]).toEqual([true, true, true]);
  await act(async () => answer());

  // a blank note is no note
  await type(note, '  ');
  await act(async () => button('Approve')?.click());
  expect(resolveGate).toHaveBeenLastCalledWith(RUN, true, undefined);

  // settled: the owner's note stays on the gate step, and the controls are gone
  await render([notice('running', [step('investigate', 'succeeded'), step('approve', 'succeeded', { type: 'gate', gateNote: 'Skip the cache' }), step('draft', 'running')])], actions);
  expect(card()?.textContent).toContain('Your note: Skip the cache');
  expect(text('textarea')).toBeUndefined();

  // read-only: the state shows, nothing to answer with
  await render([parked], null);
  expect(text('[data-slot="card-head"]')).toContain('Needs approval');
  expect(buttons()).toHaveLength(0);
  expect(text('textarea')).toBeUndefined();
});

test('a gate with a step before it offers to revise that step: it needs a note, sends it as feedback, and is absent when the gate is the first step', async () => {
  const resolveGate = vi.fn<PlaybookActions['resolveGate']>(() => Promise.resolve());
  const actions: PlaybookActions = { stop: vi.fn(), resolveGate, openStep: vi.fn() };
  const render = mount();
  await render([notice('awaiting_gate', [step('investigate', 'succeeded'), step('approve', 'waiting', { type: 'gate' })])], actions);
  expect(button('Revise')?.textContent).toBe('Revise');

  // no note: it says what is missing and sends nothing
  await act(async () => button('Revise')?.click());
  expect(resolveGate).not.toHaveBeenCalled();
  expect(text('[role="alert"]')).toBe('Say what investigate should change, then redo it.');

  // typing clears the prompt, and the note goes as feedback with revise on
  await type(card()!.querySelector('textarea')!, 'Check the cache too');
  expect(text('[role="alert"]')).toBeUndefined();
  await act(async () => button('Revise')?.click());
  expect(resolveGate).toHaveBeenCalledExactlyOnceWith(RUN, false, 'Check the cache too', true);

  await render([notice('awaiting_gate', [step('approve', 'waiting', { type: 'gate' })])], actions);
  expect(button('Revise')).toBeUndefined();
  expect(button('Approve')).toBeDefined();
});

test('a single-step run waiting at its gate still shows its objective', async () => {
  await mount()([notice('awaiting_gate', [step('approve', 'waiting', { type: 'gate' })], null, 'owner', 'Why is the build **slow**?')]);
  expect(card()?.textContent).toContain('Why is the build slow?');
});

test('an open running tooltip counts from the step start independently of total run time', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  await mount()([notice('running', [
    step('plan', 'succeeded', { startedAt: Date.now() - 100_000, endedAt: Date.now() - 59_000 }),
    step('draft', 'running', { startedAt: Date.now() - 59_000 }),
  ])]);
  await act(async () => card()?.querySelector<HTMLElement>('[aria-current="step"] [data-slot="tooltip-trigger"]')?.focus());
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Draft · Running (59s)');
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Draft · Running (1m 0s)');
  expect(text('summary')).toContain('1:41');
});
