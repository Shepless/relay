// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../../ui/tooltip';
import { STANDARD_EFFORTS, type Provider } from '../ModelPicker';
import { STEP_DRAG_TYPE, WorkflowCanvas } from './WorkflowCanvas';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // jsdom has no layout: React Flow only needs these to exist; every size it draws with comes from the layout.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});

const FEATURE: WorkflowDefinition = {
  ...DEFAULT_WORKFLOW_TEMPLATES.feature,
  steps: DEFAULT_WORKFLOW_TEMPLATES.feature.steps.map((step) =>
    step.step_name === 'build' ? { ...step, models: [{ runner: 'claude', model: 'opus' }, { runner: 'agy', model: 'claude-opus-5-5' }] } : step),
};
const provider = (runner: Provider['runner'], label: string, models: Provider['models']): Provider =>
  ({ runner, label, providerKey: runner, models, reading: false, usedPercent: null, efforts: STANDARD_EFFORTS });
/** Antigravity hosts another family's model: its circle wears that family's logo, not the subscription's. */
const PROVIDERS = [provider('claude', 'Claude Max', [{ id: 'opus', label: 'Opus' }]), provider('agy', 'Antigravity', [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }])];
const triggerOnly = (workflow: WorkflowDefinition): WorkflowDefinition => ({ ...workflow, steps: [] });

const mounted: Root[] = [];
/** Unmount every canvas (cancelling its pending fit) and clear the page. */
function reset() {
  act(() => mounted.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
}

function renderCanvas(workflow: WorkflowDefinition, selectedId: string | null = null) {
  const calls = { select: vi.fn(), remove: vi.fn(), toggle: vi.fn(), insert: vi.fn() };
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'width:1200px;height:700px';
  const root: Root = createRoot(host);
  mounted.push(root);
  const draw = (selected: string | null) =>
    act(() =>
      root.render(
        <TooltipProvider>
          <WorkflowCanvas workflow={workflow} selectedId={selected} onSelect={calls.select} onRemove={calls.remove} onToggleStep={calls.toggle} onInsert={calls.insert} providers={PROVIDERS} />
        </TooltipProvider>,
      ),
    );
  draw(selectedId);
  return { calls, draw };
}

const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));
const count = (selector: string) => all(selector).length;
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) as HTMLButtonElement;
const popups = () => count('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]');

function drop(target: Element, id: string) {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { types: [STEP_DRAG_TYPE], getData: (type: string) => (type === STEP_DRAG_TYPE ? id : '') } });
  act(() => target.dispatchEvent(event));
}

afterEach(reset);

const edgePath = (id: string) => document.querySelector(`[data-id="${id}"] path.react-flow__edge-path`)?.getAttribute('d');
const label = (text: string) => all('.react-flow__edgelabel-renderer span').find((each) => each.textContent === text)?.parentElement?.style.transform;

test('each kind draws its custom nodes and edges, never connectable, with the + popout on a Trigger-only canvas and selection that shifts nothing', () => {
  const feature = renderCanvas(FEATURE);
  expect(count('.react-flow__background pattern circle')).toBe(1); // the dotted grid
  expect(['Fit', 'Zoom in', 'Zoom out', 'Tidy'].map((each) => button(each)?.closest('.react-flow__panel.bottom.left') !== null)).toEqual([true, true, true, true]);
  // Repair's loop: `fails` and `re-test` run on separate paths with separate labels.
  expect(edgePath('fails')).toBeTruthy();
  expect(edgePath('fails')).not.toBe(edgePath('re-test'));
  expect(label('fails')).not.toBe(label('re-test'));
  expect(count('.react-flow__node-trigger')).toBe(1);
  expect(count('.react-flow__node-agentStep')).toBe(3); // build and review on the spine; repair below it
  expect(count('.react-flow__node-adapterStep')).toBe(3); // test, human gate, merge
  expect(count('.react-flow__node-subNode')).toBe(2 + 2); // build's 2 models; one pick for each other AI step
  expect(count('.react-flow__node-escalation')).toBe(1);
  expect(count('.react-flow__edge-spine')).toBe(5);
  expect(count('.react-flow__edge-sub')).toBe(4);
  expect(all('.react-flow__edge-repair').length).toBe(4);
  expect(document.body.textContent).toContain('changes needed');
  expect(count('.react-flow__handle.connectable, .react-flow__handle.connectionindicator')).toBe(0);
  expect(button('Add a step at the end')).toBeNull(); // Delivery ending in Merge has no trailing stub
  expect(count('button[aria-label="Add a step here"]')).toBe(5);
  // Each circle reads as its subscription advertises it, with its model family's logo.
  const logo = (label: string) => button(label).querySelector('[data-provider-logo]')?.getAttribute('data-provider-logo');
  expect([logo('Model 1: Opus'), logo('Model 2: Claude Opus 5.5')]).toEqual(['claude', 'claude']);
  expect(button('Model 2: Claude Opus 5.5').closest('.react-flow__node')?.textContent).toContain('Claude Opus 5.5');

  const review = button('Step Review');
  const wrapper = review.closest('.react-flow__node') as HTMLElement;
  const placed = [wrapper.style.transform, wrapper.style.width, wrapper.style.height, review.className.includes('border-[1.5px]')];
  feature.draw('step:review');
  expect(review.getAttribute('aria-pressed')).toBe('true');
  expect(review.className).toContain('ring-primary/22');
  expect([wrapper.style.transform, wrapper.style.width, wrapper.style.height, review.className.includes('border-[1.5px]')]).toEqual(placed);

  reset();
  renderCanvas(DEFAULT_WORKFLOW_TEMPLATES.research);
  expect([count('.react-flow__node-agentStep'), count('.react-flow__node-escalation'), count('.react-flow__edge-repair')]).toEqual([1, 0, 0]);
  expect(button('Add a step at the end')).not.toBeNull();
  const anchor = document.querySelector('.react-flow__node-anchor') as HTMLElement; // inert: never over the stub's `+`
  expect([anchor.style.pointerEvents, anchor.hasAttribute('tabindex'), count('.react-flow__node-anchor .react-flow__handle span')]).toEqual(['none', false, 0]);

  reset();
  renderCanvas(DEFAULT_WORKFLOW_TEMPLATES.release);
  expect([count('.react-flow__node-agentStep'), count('.react-flow__node-adapterStep')]).toEqual([1, 3]);
  expect(button('Trigger: Release prepared')).not.toBeNull();

  for (const template of [DEFAULT_WORKFLOW_TEMPLATES.feature, DEFAULT_WORKFLOW_TEMPLATES.research, DEFAULT_WORKFLOW_TEMPLATES.release]) {
    reset();
    const { calls } = renderCanvas(triggerOnly(template));
    expect(count('.react-flow__node-trigger')).toBe(1);
    expect(document.body.textContent).toContain('Click + to add the first step');
    act(() => button('Add first step').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    const agent = all('[role="menuitemradio"]').find((item) => item.textContent === 'AI step') as HTMLElement;
    act(() => agent.click());
    expect(calls.insert).toHaveBeenCalledWith('agent', 0);
  }
});

test('steps and model circles carry a trash, the Trigger and Pick circles never; a click names its entity and opens nothing on the canvas', () => {
  const { calls } = renderCanvas(FEATURE);
  const trash = all('button[aria-label^="Delete "], button[aria-label^="Remove "]').map((each) => each.getAttribute('aria-label'));
  expect(trash).toEqual([
    'Delete Build', 'Remove Opus from build', 'Remove Claude Opus 5.5 from build',
    'Delete Test', 'Delete Review', 'Delete Human gate', 'Delete Merge', 'Delete Repair',
  ]);
  act(() => button('Remove Claude Opus 5.5 from build').click());
  expect(calls.remove).toHaveBeenCalledWith({ id: 'model:build:1', kind: 'model', step: 'build', slot: 1 });

  for (const label of ['Trigger: Slice ready', 'Step Build', 'Model 1: Opus', 'Pick a model for review']) {
    act(() => button(label).click());
  }
  // The escalation pill is only a label: no button, out of the Tab order, and a click on it selects (or closes) nothing.
  const pill = document.querySelector('.react-flow__node-escalation') as HTMLElement;
  expect([pill.textContent, pill.querySelector('button'), pill.hasAttribute('tabindex')]).toEqual(['On failure: Replan with Lead', null, false]);
  act(() => (pill.querySelector('[data-slot="escalation-pill"]') as HTMLElement).click());
  act(() => button('Add a model to build').click());
  expect(calls.select.mock.calls.map(([entity]) => entity)).toEqual([
    { id: 'trigger', kind: 'trigger' },
    { id: 'step:build', kind: 'step', step: 'build' },
    { id: 'model:build:0', kind: 'model', step: 'build', slot: 0 },
    { id: 'pick:review', kind: 'pick', step: 'review' },
    { id: 'pick:build', kind: 'pick', step: 'build' },
  ]);
  expect(popups()).toBe(0);

  reset();
  const off = renderCanvas({ ...FEATURE, steps: FEATURE.steps.map((step) => (step.step_name === 'human_gate' ? { ...step, enabled: false } : step)) });
  act(() => button('Enable Human gate').click());
  expect(off.calls.toggle).toHaveBeenCalledWith('human_gate', true);
});

test('a step dropped on the canvas is inserted where it lands, and a card the workflow cannot take is refused', () => {
  const { calls } = renderCanvas(FEATURE);
  const pane = document.querySelector('.react-flow') as HTMLElement;
  drop(pane, 'agent');
  drop(document.querySelectorAll('button[aria-label="Add a step here"]')[2] as HTMLElement, 'review');
  drop(button('Step Test'), 'agent');
  drop(button('Step Merge'), 'check'); // Merge stays last: a drop on it goes before it
  drop(pane, 'repair'); // Feature already has one
  drop(pane, 'publish'); // not a Delivery card
  const mergeAt = FEATURE.steps.findIndex((step) => step.step_type === 'merge');
  expect(calls.insert.mock.calls).toEqual([['agent', undefined], ['review', 2], ['agent', 2], ['check', mergeAt]]);

  reset();
  const empty = renderCanvas(triggerOnly(DEFAULT_WORKFLOW_TEMPLATES.research));
  drop(document.querySelector('.react-flow') as HTMLElement, 'check');
  expect(empty.calls.insert).toHaveBeenCalledWith('check', 0);
});

test('step cards wear calm outline output pills and a brief cue; only a playbook\'s links hand an output on', () => {
  const [investigate] = DEFAULT_WORKFLOW_TEMPLATES.research.steps as [WorkflowStep];
  // work (code, with a brief) → report (report, none: the built-in step's own brief is dropped)
  const report: { -readonly [K in keyof WorkflowStep]: WorkflowStep[K] } = { ...investigate, step_name: 'report' };
  delete report.brief;
  renderCanvas({
    ...DEFAULT_WORKFLOW_TEMPLATES.research,
    steps: [{ ...investigate, step_name: 'work', output: 'code', brief: 'Prototype the drawer.\nKeep it small.' }, report],
  });
  const card = (title: string) => button(`Step ${title}`);
  const pills = all('[data-output]');
  expect(pills.map((pill) => [pill.dataset.output, pill.textContent])).toEqual([['code', 'Code'], ['report', 'Report']]);
  // Outline and neutral: the theme highlight on the icon only, never a status colour.
  expect(pills.every((pill) => pill.className.includes('rounded-full') && !/success|warning|destructive|info/.test(pill.className))).toBe(true);
  expect([card('Work').querySelector('[aria-label="Has a step brief"]') !== null, card('Report').querySelector('[aria-label="Has a step brief"]')]).toEqual([true, null]);
  expect(card('Work').querySelector('i')?.textContent).toBe('Prototype the drawer.');
  expect(all('[data-handoff]').map((pill) => pill.textContent)).toEqual(['Code →']); // the last step hands nothing on

  reset();
  renderCanvas(FEATURE); // Delivery: a review's verdict shows on its card, but its links keep their own labels
  expect(all('[data-output]').map((pill) => pill.dataset.output)).toEqual(['verdict']);
  expect(count('[data-handoff]')).toBe(0);
});

test('nodes call the screen\'s newest callbacks, though the canvas keeps one stable set of actions', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root: Root = createRoot(host);
  mounted.push(root);
  const draw = (onSelect: () => void) =>
    act(() =>
      root.render(
        <TooltipProvider>
          <WorkflowCanvas workflow={FEATURE} selectedId={null} onSelect={onSelect} onRemove={vi.fn()} onToggleStep={vi.fn()} onInsert={vi.fn()} providers={PROVIDERS} />
        </TooltipProvider>,
      ),
    );
  const first = vi.fn();
  const second = vi.fn();
  draw(first);
  draw(second);
  act(() => button('Step Build').click());
  expect([first.mock.calls.length, second.mock.calls.length]).toEqual([0, 1]);
});

test('a Tidy still waiting for its paint is cancelled when the canvas unmounts, and a second Tidy replaces the first', () => {
  const frames = new Map<number, () => void>();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => (frames.set(++next, callback), next));
  const cancel = vi.fn((id: number) => frames.delete(id));
  vi.stubGlobal('cancelAnimationFrame', cancel);
  try {
    renderCanvas(FEATURE);
    frames.clear(); // the fit a new workflow asks for
    act(() => button('Tidy').click());
    act(() => button('Tidy').click());
    expect(cancel).toHaveBeenCalledTimes(1);
    const [pending] = [...frames.keys()];
    expect(frames.size).toBe(1);
    cancel.mockClear();
    reset();
    expect(cancel).toHaveBeenCalledWith(pending);
    expect(frames.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});
