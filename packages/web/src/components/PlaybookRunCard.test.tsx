// @vitest-environment jsdom
import { chatCardActions } from './chat-card-fixture';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed } from './ChatFeed';
import type { PlaybookActions } from './PlaybookRunCard';

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => {
    const body = '# Build profile\n\nWebpack dominates.';
    return Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/markdown; charset=utf-8', 'content-length': String(body.length) }), text: () => Promise.resolve(body) });
  }));
});
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const actions = chatCardActions();
const RUN = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const STEP_SESSION = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const step = (name: string, status: string, more: Record<string, unknown> = {}) => ({ name, type: 'agent', output: 'report', status, artifacts: [], sessionId: null, startedAt: null, endedAt: null, ...more });

/** The engine's `playbook_run` notice (item 1), as `PlaybookRunner.saveCard` writes it. */
const notice = (state: string, steps: readonly object[], error: string | null = null, initiatedBy = 'owner', objective = 'Why is the build slow?', cause?: string): ChatItem => ({
  kind: 'notice', id: 1, ordinal: 1, turnId: null, at: 1_796_637_600_000, streaming: false, noticeKind: 'playbook_run', state,
  text: JSON.stringify({ runId: RUN, workflowSlug: 'investigate', title: 'Investigate', objective, initiatedBy, state, steps, error, cause }),
});
const settle = () => act(async () => { await Promise.resolve(); });
const card = () => document.querySelector<HTMLElement>('[data-slot="card"]');
const expectBadge = (root: Element | null | undefined, brand: string, raw: string, label: string, effort: string) => {
  expect(root?.querySelector(`[data-provider-logo="${brand}"]`)).not.toBeNull();
  expect(root?.querySelector(`[title="${raw}"]`)?.textContent).toBe(label);
  expect(root?.textContent).toContain(` · ${effort}`);
};
const buttons = () => Array.from(card()?.querySelectorAll<HTMLButtonElement>('button') ?? []);
const button = (text: string) => buttons().find((each) => each.textContent?.includes(text) || each.getAttribute('aria-label')?.includes(text));
function mount(): (items: readonly ChatItem[], playbook?: PlaybookActions | null) => Promise<void> {
  const root = pageRoot();
  const recordUrl = (path: string) => `/api/file/p-a@records/${path}`;
  return async (items, playbook = null) => {
    act(() => root.render(<TooltipProvider><ChatFeed turns={new Map()} items={items} running={false} actions={actions} artifactActions={{ recordUrl }} playbook={playbook} /></TooltipProvider>));
    await settle();
  };
}
test('a running playbook shows its routed model, effort and elapsed time, opens a step transcript, and stops; completed, it opens what each step kept', async () => {
  const stop = vi.fn<PlaybookActions['stop']>(() => Promise.reject(new Error('Run already ended')));
  const openStep = vi.fn<PlaybookActions['openStep']>();
  const render = mount();
  const running = [step('investigate', 'running', { sessionId: STEP_SESSION, startedAt: 5 }), step('draft', 'pending')];
  await render([notice('running', running)], { stop, resolveGate: vi.fn(), openStep });
  const routed = [step('investigate', 'running', { sessionId: STEP_SESSION, startedAt: 5, model: 'gpt-5.4', effort: 'high' }), step('draft', 'pending')];
  await render([notice('running', routed)], { stop, resolveGate: vi.fn(), openStep });
  expectBadge(document.querySelector('[data-slot="card"] summary'), 'codex', 'gpt-5.4', 'GPT-5.4', 'High');
  expect(text('[aria-current="step"]')).toBe('Investigate');
  await act(async () => card()?.querySelector('summary')?.click());
  expect(button('draft')).toBeUndefined();
  await act(async () => button('Open Investigate transcript')?.click());
  expect(openStep).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN, title: 'Investigate' }), expect.objectContaining({ name: 'investigate', sessionId: STEP_SESSION }));
  // Stop asks the engine, and says why when it cannot
  await act(async () => button('Stop')?.click());
  await settle();
  expect(stop).toHaveBeenCalledWith(RUN);
  expect(button('Stop')?.disabled).toBe(false);
  const report = { type: 'report', title: 'Build profile and bundle breakdown report', path: 'reports/build-profile.md' };
  await render([notice('completed', [step('investigate', 'succeeded', { sessionId: STEP_SESSION, artifacts: [report] }), step('draft', 'succeeded', { artifacts: [{ type: 'screenshot', title: 'Home QA', path: 'qa/home.png' }] })])], { stop, resolveGate: vi.fn(), openStep });
  expect(document.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
  expect(card()?.hasAttribute('open')).toBe(false);
  await act(async () => card()?.querySelector('summary')?.click());
  expect(button('Stop')).toBeUndefined();
  expect(card()?.querySelector('[aria-label^="Detach"]')).toBeNull();
  expect(card()?.querySelector('[data-attachment]')).toBeNull();
  const reportRow = button('Build profile and bundle breakdown report');
  expect(reportRow?.textContent).toContain('Report · build-profile.md');
  expect(reportRow?.textContent).toContain('Open');
  const shotRow = button('Home QA');
  expect(shotRow?.textContent).toContain('Visual QA screenshot · home.png');
  expect(shotRow?.textContent).toContain('Preview');
  const shotThumb = shotRow?.querySelector('img[src="/api/file/p-a@records/qa/home.png"]');
  expect(shotThumb).not.toBeNull();
  await act(async () => { shotThumb?.dispatchEvent(new Event('error')); });
  expect(shotRow?.querySelector('img')).toBeNull();
  await act(async () => reportRow?.click());
  await settle();
  expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe('Build profile');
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
  expect(text('[aria-current="step"]')).toBe('Approve, needs your input');
  expect(button('Stop')).toBeDefined();
  // Approve hands the note over and says why when refused; it stays usable
  const note = card()!.querySelector('textarea')!;
  await type(note, 'Skip the cache');
  await act(async () => button('Approve')?.click());
  expect(resolveGate).toHaveBeenLastCalledWith(RUN, true, 'Skip the cache');
  await settle();
  expect(text('[role="alert"]')).toContain('Try again');
  expect(button('Approve')?.disabled).toBe(false);
  // controls are disabled while an answer is out
  let answer: () => void = () => undefined;
  resolveGate.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(undefined); }));
  await act(async () => button('Stop')?.click());
  expect(resolveGate).toHaveBeenLastCalledWith(RUN, false, 'Skip the cache');
  expect([button('Approve')?.disabled, button('Stop')?.disabled, note.disabled]).toEqual([true, true, true]);
  await act(async () => answer());
  await type(note, '  ');
  await act(async () => button('Approve')?.click());
  expect(resolveGate).toHaveBeenLastCalledWith(RUN, true, undefined);
  // settled: the owner's note stays on the gate step, and the controls are gone
  await render([notice('running', [step('investigate', 'succeeded'), step('approve', 'succeeded', { type: 'gate', gateNote: 'Skip the cache' }), step('draft', 'running')])], actions);
  expect(text('textarea')).toBeUndefined();
  // read-only: the state shows, nothing to answer with
  await render([parked], null);
  expect(buttons()).toHaveLength(0);
  expect(text('textarea')).toBeUndefined();
});
test('a gate with a step before it offers to revise that step: it needs a note, sends it as feedback, and is absent when the gate is the first step', async () => {
  const resolveGate = vi.fn<PlaybookActions['resolveGate']>(() => Promise.resolve());
  const actions: PlaybookActions = { stop: vi.fn(), resolveGate, openStep: vi.fn() };
  const render = mount();
  await render([notice('awaiting_gate', [step('investigate', 'succeeded'), step('approve', 'waiting', { type: 'gate' })])], actions);
  await act(async () => button('Request changes')?.click());
  expect(resolveGate).not.toHaveBeenCalled();
  expect(text('[role="alert"]')).toContain('Say what Investigate should change, then redo it.');
  // typing clears the prompt, and the note goes as feedback with revise on
  await type(card()!.querySelector('textarea')!, 'Check the cache too');
  expect(text('[role="alert"]')).toBeUndefined();
  await act(async () => button('Request changes')?.click());
  expect(resolveGate).toHaveBeenCalledExactlyOnceWith(RUN, false, 'Check the cache too', true);
  await render([notice('awaiting_gate', [step('approve', 'waiting', { type: 'gate' })])], actions);
  expect(button('Request changes')).toBeUndefined();
  expect(button('Approve')).toBeDefined();
});
test('a single-step running playbook formats its model and effort via ModelBadge with raw slug tooltip', async () => {
  const render = mount();
  await render([notice('running', [step('investigate', 'running', { sessionId: STEP_SESSION, startedAt: 5, model: 'gemini-helium', effort: 'xhigh' })])]);
  expectBadge(card(), 'agy', 'gemini-helium', 'Gemini Helium', 'XHigh');
});
test.each([[{}], [{ runner: 'claude' }]])('a short Claude alias wears the Claude logo on running cards, saved with %o', async (saved) => {
  const render = mount();
  const running = step('investigate', 'running', { sessionId: STEP_SESSION, startedAt: 5, model: 'opus', effort: 'high', ...saved });
  await render([notice('running', [running])]);
  expectBadge(card(), 'claude', 'opus', 'Opus', 'High');
  await render([notice('running', [running, step('draft', 'pending')])]);
  expectBadge(card()?.querySelector('summary'), 'claude', 'opus', 'Opus', 'High');
});
test('a running card draws the recorded runner when the model names no family', async () => {
  const render = mount();
  const running = step('investigate', 'running', { startedAt: 5, runner: 'claude', model: 'house-model', effort: 'high' });
  await render([notice('running', [running])]);
  expectBadge(card(), 'claude', 'house-model', 'House Model', 'High');
  await render([notice('running', [running, step('draft', 'pending')])]);
  expectBadge(card()?.querySelector('summary'), 'claude', 'house-model', 'House Model', 'High');
});

test('a running multi-model step lists its lanes on the card, says how many models in the summary, and names steps and states in plain words', async () => {
  const openStep = vi.fn<PlaybookActions['openStep']>();
  const lane = (n: number, model: string) => ({ lane: n, state: 'running', sessionId: STEP_SESSION, runner: 'claude', model });
  const lanes = [lane(0, 'opus-5'), lane(1, 'sonnet-5'), lane(2, 'gpt-5.4')];
  await mount()([notice('running', [step('investigate', 'running', { startedAt: 5, lanes }), step('synthesize', 'pending')])], { stop: vi.fn(), resolveGate: vi.fn(), openStep });
  expect(card()?.querySelectorAll('ul[aria-label="Investigate models"] li')).toHaveLength(3);
  expect(card()?.querySelector('summary')?.textContent).toContain('3 models');
  await act(async () => card()?.querySelector('summary')?.click());
  // Open details do not list the running step's lanes a second time
  expect(card()?.querySelectorAll('ul[aria-label="Investigate models"]')).toHaveLength(1);
  expect(card()?.querySelector('details ol')?.textContent).toMatch(/InvestigateRunning.*SynthesizePending/);
  await act(async () => button('Open opus-5 transcript')?.click());
  expect(openStep).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ model: 'opus-5' }));
});

test('a failed step stays visible with logs tucked away and routing recovery when no model is ready', async () => {
  const render = mount();
  const steps = [step('review_changes', 'failed')];
  await render([notice('failed', steps, 'internal log')]);
  const alert = () => document.querySelector('[role="alert"]')?.textContent;
  expect(alert()).toContain('Investigate stopped on Review changes');
  expect(alert()).toContain('Ask Lead to fix');
  expect(alert()).not.toContain('internal log');
  const runAgain = vi.fn<NonNullable<PlaybookActions['runAgain']>>();
  await render([notice('failed', steps, 'Stopped', 'owner', undefined, 'routing')], { stop: vi.fn(), resolveGate: vi.fn(), openStep: vi.fn(), runAgain });
  expect(alert()).toContain('Open Subscriptions');
  await act(async () => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Run again')!.click());
  expect(runAgain).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN }));
});

test('command logs cannot select account recovery, but a rejected model can', async () => {
  const render = mount();
  await render([notice('failed', [step('test', 'failed', { type: 'command' })], '401 Unauthorized')]);
  expect(document.body.textContent).toContain('Ask Lead to fix');
  expect(document.body.textContent).not.toContain('Open Subscriptions');
  await render([notice('failed', [step('review', 'failed')], 'invalid_api_key', 'owner', undefined, 'auth')]);
  expect(document.body.textContent).toContain('Open Subscriptions');
  expect(document.body.textContent).not.toContain('Ask Lead to fix');
});
