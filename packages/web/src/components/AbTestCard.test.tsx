// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import type { AbTestActions } from './AbTestCard';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed, type ChatActions } from './ChatFeed';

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

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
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
const SESSION = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const SLICE_A = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const SLICE_B = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a';

const arm = (more: Record<string, unknown> = {}) => ({ route: null, passed: true, durationMs: 90_000, costUsd: 0.5, costSource: 'reported', ...more });
const trial = (sliceId: string, code: string | null, status: string, more: Record<string, unknown> = {}) => ({
  sliceId, code, title: 'Runner', landedFrom: 'a1', landedTo: 'b2', status, control: null, challenger: null, startedAt: 5, endedAt: null, ...more,
});
const summary = (more: Record<string, unknown> = {}) => ({
  completedTrials: 0, controlPassed: 0, challengerPassed: 0, controlAvgMs: null, challengerAvgMs: null, controlTotalCostUsd: 0, challengerTotalCostUsd: 0,
  controlCostSource: null, challengerCostSource: null, controlAvgRepairs: null, controlAvgFindings: null, challengerAvgFindings: null, ...more,
});

/** The engine's `abtest_run` notice (item 1), as `AbTestRunner.saveCard` writes it. */
const notice = (card: Record<string, unknown>): ChatItem => ({
  kind: 'notice', id: 1, ordinal: 1, turnId: null, at: 1_796_637_600_000, streaming: false, noticeKind: 'abtest_run', state: String(card.state ?? 'running'),
  text: JSON.stringify({
    runId: RUN, workflowSlug: 'standard', workflowTitle: 'Standard delivery', stepName: 'build', challenger: { runner: 'claude', model: 'sonnet', effort: 'high' },
    initiatedBy: 'owner', state: 'running', trials: [], summary: summary(), decision: null, error: null, ...card,
  }),
});

const settle = () => act(async () => { await Promise.resolve(); });
const card = () => document.querySelector<HTMLElement>('[data-slot="card"]');
const buttons = () => Array.from(card()?.querySelectorAll<HTMLButtonElement>('button') ?? []);
const button = (text: string) => buttons().find((each) => each.textContent?.includes(text) || each.getAttribute('aria-label')?.includes(text));
const cells = (row: string) => Array.from(Array.from(card()?.querySelectorAll('tbody tr') ?? []).find((each) => each.querySelector('th')?.textContent === row)?.querySelectorAll('td') ?? []).map((cell) => cell.textContent);
const textOf = (selector: string) => card()?.querySelector(selector)?.textContent;
const badge = () => textOf('[data-slot="card-head"] > span:not(.caption)');
const alertText = () => textOf('[role="alert"]');
const trials = () => textOf('ol');
const settled = () => textOf('summary');
const click = async (text: string) => {
  await act(async () => button(text)?.click());
  await settle();
};

function mount(): (items: readonly ChatItem[], abTest?: AbTestActions | null) => Promise<void> {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  return async (items, abTest = null) => {
    act(() => root.render(<TooltipProvider><ChatFeed turns={new Map()} items={items} running={false} openNeeds={null} actions={actions} abTest={abTest} /></TooltipProvider>));
    await settle();
  };
}

const handlers = () => ({ stop: vi.fn<AbTestActions['stop']>(() => Promise.resolve()), apply: vi.fn<AbTestActions['apply']>(() => Promise.resolve()), openTrial: vi.fn<AbTestActions['openTrial']>() });

test('a running build test shows the Challenger route, the head-to-head totals with each cost\'s source, and trials whose Challenger transcript opens', async () => {
  const { stop, apply, openTrial } = handlers();
  const render = mount();
  const finished = trial(SLICE_A, 'M37/05', 'completed', { control: arm({ costSource: 'reported' }), challenger: arm({ passed: false, error: 'build never ran', sessionId: SESSION }) });
  await render([notice({
    trials: [finished, trial(SLICE_B, 'M37/06', 'running', { challenger: arm({ sessionId: null }) })],
    summary: summary({ completedTrials: 1, controlPassed: 1, challengerPassed: 0, controlAvgMs: 90_000, challengerAvgMs: 30_000, controlTotalCostUsd: 0.5, challengerTotalCostUsd: 0.1234, controlCostSource: 'reported', challengerCostSource: 'estimated', controlAvgRepairs: 1 }),
  })], { stop, apply, openTrial });

  expect(badge()).toBe('Running');
  expect(card()?.querySelector('.relay-loader')).not.toBeNull();
  expect(card()?.textContent).toContain('Standard delivery · build');
  expect(cells('Model')).toEqual(['—', 'claude/sonnet@high']);
  expect(card()?.textContent).toContain('1/2 trials');
  expect(cells('Passed')).toEqual(['1/1', '0/1']);
  expect(cells('Avg duration')).toEqual(['1.5 min', '30.0 s']);
  expect(cells('Avg repairs')).toEqual(['1.0', '—']);
  expect(cells('Cost')).toEqual(['$0.500Reported', '$0.123Estimated']);
  expect(trials()).toContain('Control Passed');
  expect(trials()).toContain('Challenger Failed');
  expect(trials()).toContain('build never ran');
  // a running card offers Stop, never a settling choice
  expect(button('Apply')).toBeUndefined();

  // only a trial whose Challenger has a session opens its transcript
  expect(buttons().filter((each) => each.getAttribute('aria-label')?.includes('transcript'))).toHaveLength(1);
  await click('Open M37/05 Runner Challenger transcript');
  expect(openTrial).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN }), expect.objectContaining({ sliceId: SLICE_A }));
});

test('only completed, paired arms can win and an absent Control has no score or cost', async () => {
  const render = mount();
  const show = async (count: number) => render([notice({
    state: 'completed',
    trials: [SLICE_A, SLICE_B].map((id, i) => trial(id, null, 'completed', {
      control: i < count ? arm({ passed: false }) : null, challenger: arm(),
    })),
    summary: summary({ completedTrials: 2, challengerPassed: 2 }),
  })]);
  const winner = () => card()?.querySelector('tbody td.text-primary')?.textContent;
  await show(0);
  expect(cells('Passed')).toEqual(['—', '2/2']);
  expect(cells('Cost')[0]).toBe('—');
  expect(winner()).toBeUndefined();
  await show(1);
  expect(cells('Passed')).toEqual(['0/1', '2/2']);
  expect(winner()).toBeUndefined();
  await show(2);
  expect(winner()).toBe('2/2');
});

test('Stop is disabled while asked and says why it failed; at 390 px the frame is bounded, the table keeps its columns and every name truncates', async () => {
  const { stop, apply, openTrial } = handlers();
  const render = mount();
  await render([notice({ trials: [trial(SLICE_A, 'M37/05', 'running', { control: arm() })] })], { stop, apply, openTrial });

  expect(cells('Passed')).toEqual(['—', '—']);
  let fail: (reason: Error) => void = () => undefined;
  stop.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
  await click('Stop');
  expect(stop).toHaveBeenCalledWith(RUN);
  expect(button('Stopping…')?.disabled).toBe(true);
  await act(async () => fail(new Error('Run already ended')));
  expect(alertText()).toBe('Run already ended');
  expect(button('Stop')?.disabled).toBe(false);

  const c = card();
  expect(c?.parentElement?.className).toContain('max-w-full min-w-0');
  expect(c?.querySelector('table')?.className).toContain('table-fixed');
  expect(Array.from(c?.querySelectorAll('ol span[title]') ?? []).every((name) => name.className.includes('truncate'))).toBe(true);
});

test('an ended review test is settled by one click: Apply to project, Apply globally or Keep control; the buttons wait while asked, a failure shows, and the settled outcome replaces them', async () => {
  const { stop, apply, openTrial } = handlers();
  const render = mount();
  const ended = {
    state: 'completed', stepName: 'review',
    trials: [trial(SLICE_A, 'M37/05', 'completed', { control: arm({ verdict: 'approve', costSource: 'estimated' }), challenger: arm({ verdict: 'changes_needed', sessionId: SESSION }) })],
    summary: summary({ completedTrials: 1, controlPassed: 1, challengerPassed: 1, controlAvgMs: 1000, challengerAvgMs: 2000, controlTotalCostUsd: 0.2, challengerTotalCostUsd: 0.3, controlCostSource: 'estimated', challengerCostSource: 'mixed', controlAvgFindings: 0, challengerAvgFindings: 2.5 }),
  };
  await render([notice(ended)], { stop, apply, openTrial });

  expect(badge()).toBe('Completed');
  expect(card()?.querySelector('.relay-loader')).toBeNull();
  expect(cells('Verdicts')).toEqual(['1/1', '1/1']);
  expect(cells('Avg findings')).toEqual(['0.0', '2.5']);
  expect(cells('Cost')).toEqual(['$0.200Estimated', '$0.300Mixed']);
  expect(trials()).toContain('Control approve');
  expect(trials()).toContain('Challenger changes needed');
  expect(button('Stop')).toBeUndefined();

  let fail: (reason: Error) => void = () => undefined;
  apply.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
  await click('Apply globally');
  expect(apply).toHaveBeenLastCalledWith(RUN, 'global');
  expect(['Apply to project', 'Apply globally', 'Keep control'].map((text) => button(text)?.disabled)).toEqual([true, true, true]);
  await act(async () => fail(new Error('Wait for the A/B test to finish or stop it before applying')));
  expect(alertText()).toBe('Wait for the A/B test to finish or stop it before applying');
  expect(button('Apply globally')?.disabled).toBe(false);

  await click('Apply to project');
  expect(apply).toHaveBeenLastCalledWith(RUN, 'project');
  expect(settled()).toBe('Applied· Challenger for this project');
  act(() => card()?.querySelector('summary')?.click());
  expect(textOf('[data-slot="settled"]')).toContain('Standard delivery · review model comparison');
  expect(button('Apply')).toBeUndefined();
  expect(button('Keep control')).toBeUndefined();
});

test('the engine rewrites an ended card with its decision, and it reads as settled whatever was clicked here', async () => {
  const { stop, apply, openTrial } = handlers();
  const render = mount();
  const ended = { state: 'completed', trials: [trial(SLICE_A, 'M37/05', 'completed', { control: arm(), challenger: arm() })] };
  await render([notice(ended)], { stop, apply, openTrial });
  await click('Keep control');
  expect(apply).toHaveBeenLastCalledWith(RUN, 'keep');
  expect(settled()).toContain('Control kept');

  // the engine rewrites the card's own decision off the rewritten card
  await render([notice({ ...ended, decision: { target: 'keep', at: 9 } })], { stop, apply, openTrial });
  expect(settled()).toContain('Control kept');
  expect(buttons().filter((each) => each.textContent?.includes('Apply'))).toHaveLength(0);
});

test('a failed or stopped test says why and still offers to settle; without actions the card only shows the run', async () => {
  const render = mount();
  await render([notice({ state: 'failed', error: 'Challenger route is not available', trials: [trial(SLICE_A, null, 'failed')] })]);
  expect(badge()).toBe('Failed');
  expect(card()?.textContent).toContain('Challenger route is not available');
  expect(cells('Cost')).toEqual(['—', '—']);
  expect(buttons()).toHaveLength(0);

  await render([notice({ state: 'stopped', trials: [trial(SLICE_A, 'M37/05', 'stopped')] })], handlers());
  expect(badge()).toBe('Stopped');
  expect(buttons().map((each) => each.textContent)).toEqual(['Apply to project', 'Apply globally', 'Keep control']);
  expect(card()?.querySelector('ol [data-tone]')?.getAttribute('data-tone')).toBe('archived');
});
