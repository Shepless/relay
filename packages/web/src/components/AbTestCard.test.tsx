// @vitest-environment jsdom
import { chatCardActions } from './chat-card-fixture';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterAll, afterEach, beforeAll, expect, test, vi, describe } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import type { AbTestActions } from './AbTestCard';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed } from './ChatFeed';
import { DEFAULT_WORKFLOW_TEMPLATES, type AbTestCandidate, type SliceId, type Workflow } from '@relay-v3/contract';
import { AbTestPickerCard } from './AbTestPickerCard';
import { STANDARD_EFFORTS, type Provider } from './ModelPicker';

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

describe('AbTestPickerCard', () => {
  const scrollIntoView = Element.prototype.scrollIntoView;
  beforeAll(() => {
    Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); // the picker's popover measures its anchor
  });
  afterAll(() => {
    Element.prototype.scrollIntoView = scrollIntoView;
    vi.unstubAllGlobals();
  });

  afterEach(unmountPages);
  const PROVIDERS: readonly Provider[] = [
    { runner: 'claude', label: 'Claude Max', providerKey: 'claude', models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }], reading: false, usedPercent: null, efforts: STANDARD_EFFORTS },
  ];
  const workflow = (slug: keyof typeof DEFAULT_WORKFLOW_TEMPLATES): Workflow => ({ id: `w-${slug}`, ...DEFAULT_WORKFLOW_TEMPLATES[slug] }) as Workflow;
  // feature and bugfix replay build and review; docs has no review step; research is no delivery workflow
  const WORKFLOWS = [workflow('feature'), workflow('docs'), workflow('research')];
  const ids = ['a', 'b', 'c', 'd'].map((letter, at) => `${at}b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6${letter}` as SliceId);
  const candidate = (at: number, more: Partial<AbTestCandidate> = {}): AbTestCandidate => ({ sliceId: ids[at]!, code: `M48/0${at + 1}`, title: `Slice ${at + 1}`, landedFrom: 'a1', landedTo: 'b2', hasControl: true, ...more });
  const FOUR = [candidate(0), candidate(1), candidate(2), candidate(3, { hasControl: false })];
  type Props = Partial<Parameters<typeof AbTestPickerCard>[0]>;
  function renderCard(props: Props = {}) {
    const loadCandidates = vi.fn<NonNullable<Props['loadCandidates']>>(() => Promise.resolve(FOUR));
    const onStart = vi.fn<NonNullable<Props['onStart']>>(() => Promise.resolve());
    const onDismiss = vi.fn();
    const root = pageRoot();
    act(() =>
      root.render(
        <TooltipProvider>
          <AbTestPickerCard workflows={WORKFLOWS} providers={PROVIDERS} onPickerOpenChange={() => undefined} mentioned={[]} loadCandidates={loadCandidates} onStart={onStart} onDismiss={onDismiss} {...props} />
        </TooltipProvider>,
      ),
    );
    return { loadCandidates, onStart, onDismiss };
  }
  const card = () => document.querySelector<HTMLElement>('section[aria-label="A/B test"]') as HTMLElement;
  const settle = () => act(async () => void (await Promise.resolve()));
  const click = (element: Element | null | undefined) => act(() => void element?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  const press = (element: Element | null | undefined, key: string) => act(() => void element?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
  const boxes = () => Array.from(card().querySelectorAll<HTMLElement>('[role="checkbox"]'));
  const ticked = () => boxes().map((box) => box.getAttribute('aria-checked') === 'true');
  const step = (name: string) => Array.from(card().querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((radio) => radio.textContent === name) as HTMLButtonElement;
  const start = () => Array.from(card().querySelectorAll('button')).find((each) => each.textContent?.includes('Start replay')) as HTMLButtonElement;
  /** Picks Sonnet in the challenger's picker. */
  const pickChallenger = () => {
    click(card().querySelector('button[aria-label="Model and effort"]'));
    click(Array.from(document.querySelectorAll('[aria-label$=" models"] [role="radio"]')).find((row) => row.textContent === 'Sonnet'));
    press(document.activeElement, 'Escape');
  };
  test('it loads the delivery workflows\' replayable slices, ticks the mentioned ones that are listed up to three, and starts the replay on exactly those', async () => {
    const { loadCandidates, onStart } = renderCard({ mentioned: [ids[2]!, '9b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f' as SliceId, ids[0]!] });
    expect(start().disabled).toBe(true);
    await settle();
    expect(loadCandidates).toHaveBeenCalledOnce();
    expect(loadCandidates).toHaveBeenCalledWith('feature', 'build');
    expect(ticked()).toEqual([true, false, true, false]); // the unlisted mention is dropped
    expect(card().textContent).toContain('2 of 3 slices');
    expect(start().disabled).toBe(true); // no challenger chosen yet
    pickChallenger();
    click(boxes()[1]);
    expect(ticked()).toEqual([true, true, true, false]);
    expect(boxes()[3]?.hasAttribute('disabled')).toBe(true); // a fourth cannot be ticked
    click(boxes()[0]);
    expect(boxes()[3]?.hasAttribute('disabled')).toBe(false);
    click(boxes()[0]);
    click(start());
    await settle();
    expect(onStart).toHaveBeenCalledWith({ workflowSlug: 'feature', stepName: 'build', challenger: { runner: 'claude', model: 'sonnet', effort: 'medium' }, sliceIds: [ids[0], ids[1], ids[2]] }); // in the list's order
  });
  test('with nothing ticked the start leaves the slices to the engine; a workflow without a review step disables Review, steps past it and reads its own slices', async () => {
    const { loadCandidates, onStart } = renderCard();
    await settle();
    pickChallenger();
    click(step('Review'));
    await settle();
    expect(loadCandidates).toHaveBeenLastCalledWith('feature', 'review');
    click(start());
    await settle();
    expect(onStart).toHaveBeenCalledWith({ workflowSlug: 'feature', stepName: 'review', challenger: { runner: 'claude', model: 'sonnet', effort: 'medium' } });
    press(card().querySelector('[role="combobox"]'), 'Enter');
    click(Array.from(document.querySelectorAll('[role="option"]')).find((option) => option.textContent === 'Documentation'));
    await settle();
    expect(step('Review').disabled).toBe(true);
    expect(step('Build').getAttribute('aria-checked')).toBe('true'); // the wanted Review gives way to the step it has
    expect(loadCandidates).toHaveBeenLastCalledWith('docs', 'build');
  });
  test('it says when there is nothing to load, replay or start, shows why a start failed and keeps the card, and Escape or Dismiss closes it', async () => {
    renderCard({ workflows: null });
    expect(card().querySelector('[role="combobox"]')).toBeNull();
    unmountPages();
    renderCard({ loadCandidates: () => Promise.resolve([]) });
    await settle();
    expect(card().querySelector('[aria-label="Slices to replay"]')).toBeNull();
    pickChallenger();
    expect(start().disabled).toBe(true);
    unmountPages();
    renderCard({ loadCandidates: () => Promise.reject(new Error('The engine is asleep')) });
    await settle();
    expect(card().querySelector('[role="alert"]')?.textContent).toContain('Couldn’t read finished slices');
    expect(card().textContent).not.toContain('The engine is asleep');
    click(card().querySelector('[data-slot="surface-details"] button'));
    expect(card().querySelector('[data-slot="surface-details"] pre')?.textContent).toBe('The engine is asleep');
    expect(start().disabled).toBe(true);
    unmountPages();
    const refused = vi.fn(() => Promise.reject(new Error('No enabled review step')));
    const { onDismiss } = renderCard({ onStart: refused });
    await settle();
    pickChallenger();
    click(start());
    await settle();
    expect(card().querySelector('[role="alert"]')?.textContent).toContain('Relay couldn’t do that');
    expect(card().textContent).not.toContain('No enabled review step');
    click(card().querySelector('[data-slot="surface-details"] button'));
    expect(card().querySelector('[data-slot="surface-details"] pre')?.textContent).toBe('No enabled review step');
    expect(start().disabled).toBe(false); // try again
    expect(refused).toHaveBeenCalledOnce();
    press(card().querySelector('[role="checkbox"]'), 'Escape');
    expect(onDismiss).toHaveBeenCalledOnce();
    click(card().querySelector('button[aria-label="Dismiss (Esc)"]'));
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});
