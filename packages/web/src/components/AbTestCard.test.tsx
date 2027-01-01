// @vitest-environment jsdom
import { chatCardActions } from './chat-card-fixture';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import type { AbTestActions } from './AbTestCard';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed } from './ChatFeed';

afterEach(unmountPages);
const actions = chatCardActions();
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
const trials = () => textOf('ol');
const settled = () => textOf('summary');
const click = async (text: string) => {
  await act(async () => button(text)?.click());
  await settle();
};
function mount(): (items: readonly ChatItem[], abTest?: AbTestActions | null) => Promise<void> {
  const root = pageRoot();
  return async (items, abTest = null) => {
    act(() => root.render(<TooltipProvider><ChatFeed turns={new Map()} items={items} running={false} actions={actions} abTest={abTest} /></TooltipProvider>));
    await settle();
  };
}
const handlers = () => ({ stop: vi.fn<AbTestActions['stop']>(() => Promise.resolve()), apply: vi.fn<AbTestActions['apply']>(() => Promise.resolve()), openTrial: vi.fn<AbTestActions['openTrial']>() });
test('only trials with a session open the challenger transcript', async () => {
  const { stop, apply, openTrial } = handlers();
  const render = mount();
  const finished = trial(SLICE_A, 'M37/05', 'completed', { control: arm({ costSource: 'reported' }), challenger: arm({ passed: false, error: 'build never ran', sessionId: SESSION }) });
  await render([notice({ trials: [finished, trial(SLICE_B, 'M37/06', 'running', { challenger: arm({ sessionId: null }) })] })], { stop, apply, openTrial });
  expect(button('Apply')).toBeUndefined();
  expect(buttons().filter((each) => each.getAttribute('aria-label')?.includes('transcript'))).toHaveLength(1);
  await click('Open M37/05 Runner Challenger transcript');
  expect(openTrial).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN }), expect.objectContaining({ sliceId: SLICE_A }));
});
test('Stop stays disabled until the request fails', async () => {
  const { stop, apply, openTrial } = handlers();
  const render = mount();
  await render([notice({ trials: [trial(SLICE_A, 'M37/05', 'running', { control: arm({ route: { runner: 'claude', model: 'opus', effort: 'medium' } }) })] })], { stop, apply, openTrial });
  expect(cells('Model')).toEqual(['Opus · Medium', 'Sonnet · High']);
  expect(card()?.querySelectorAll('tbody tr:first-child td svg')).toHaveLength(2);
  expect(cells('Passed')).toEqual(['1/1', '—']);
  expect(cells('Avg duration')).toEqual(['1.5 min', '—']);
  expect(cells('Est. API value')).toEqual(['$0.500', '—']);
  expect(textOf('thead')).toContain('Baseline');
  expect(trials()).toContain('Control Passed');
  expect(trials()).not.toContain('Challenger');
  let fail: (reason: Error) => void = () => undefined;
  stop.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
  await click('Stop');
  expect(stop).toHaveBeenCalledWith(RUN);
  expect(button('Stopping…')?.disabled).toBe(true);
  await act(async () => fail(new Error('Run already ended')));
  await click('Technical details');
  expect(textOf('[role="alert"] pre')).toBe('Run already ended');
  expect(button('Stop')?.disabled).toBe(false);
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
  expect(textOf('thead')).not.toContain('Baseline');
  expect(cells('Verdicts')).toEqual(['1/1', '1/1']);
  expect(cells('Avg findings')).toEqual(['0.0', '2.5']);
  expect(cells('Est. API value')).toEqual(['$0.200', '$0.300']);
  expect(trials()).toContain('Control approve');
  expect(trials()).toContain('Challenger changes needed');
  expect(button('Stop')).toBeUndefined();
  let fail: (reason: Error) => void = () => undefined;
  apply.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
  await click('Apply globally');
  expect(apply).toHaveBeenLastCalledWith(RUN, 'global');
  expect(['Apply to project', 'Apply globally', 'Keep control'].map((text) => button(text)?.disabled)).toEqual([true, true, true]);
  await act(async () => fail(new Error('Wait for the A/B test to finish or stop it before applying')));
  await click('Technical details');
  expect(textOf('[role="alert"] pre')).toBe('Wait for the A/B test to finish or stop it before applying');
  expect(button('Apply globally')?.disabled).toBe(false);
  await click('Apply to project');
  expect(apply).toHaveBeenLastCalledWith(RUN, 'project');
  expect(settled()).toBe('Applied· Challenger for this project');
  act(() => card()?.querySelector('summary')?.click());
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
  await render([notice({ ...ended, decision: { target: 'keep', at: 9 } })], { stop, apply, openTrial });
  expect(settled()).toContain('Control kept');
  expect(buttons().filter((each) => each.textContent?.includes('Apply'))).toHaveLength(0);
});

test('a failed comparison offers dismissal only and keeps the current model', async () => {
  const actions = handlers();
  await mount()([notice({ state: 'failed', error: 'model stopped' })], actions);
  const alert = document.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain('A/B test couldn’t finish');
  expect(document.body.textContent).not.toContain('Apply');
  await act(async () => Array.from(alert.querySelectorAll('button')).find(b => b.textContent === 'Dismiss')!.click());
  expect(actions.apply).toHaveBeenCalledWith(RUN, 'keep');
});

test('a mixed comparison keeps the failed challenger’s details beside its trial without a transcript', async () => {
  await mount()([notice({ state: 'completed', trials: [
    trial(SLICE_A, 'M37/05', 'completed', { control: arm(), challenger: arm() }),
    trial(SLICE_B, 'M37/06', 'failed', { control: arm(), challenger: arm({ error: 'Runner disconnected', sessionId: null }) }),
  ] })], handlers());
  const rows = document.querySelectorAll('ol[aria-label="Trials"] li');
  expect(rows[0]?.textContent).not.toContain('Technical details');
  expect(rows[1]?.textContent).not.toContain('Runner disconnected');
  act(() => rows[1]!.querySelector('button')!.click());
  expect(rows[1]?.textContent).toContain('Runner disconnected');
});
