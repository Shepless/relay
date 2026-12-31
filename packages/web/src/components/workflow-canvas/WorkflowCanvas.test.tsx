// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES, type WorkflowDefinition } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../../ui/tooltip';
import { STANDARD_EFFORTS, type Provider } from '../ModelPicker';
import { STEP_DRAG_TYPE, WorkflowCanvas } from './WorkflowCanvas';
import { WorkflowDrawer } from './WorkflowDrawer';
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
test('steps and model circles carry a trash, the Trigger and Pick circles never; a click names its entity and opens nothing on the canvas', () => {
  const { calls } = renderCanvas(FEATURE);
  const trash = all('button[aria-label^="Delete "], button[aria-label^="Remove "]').map((each) => each.getAttribute('aria-label'));
  expect(trash).toEqual([ 'Delete Build', 'Remove Opus from build', 'Remove Claude Opus 5.5 from build', 'Delete Review', 'Delete Human gate', 'Delete Merge', 'Delete Repair']);
  act(() => button('Remove Claude Opus 5.5 from build').click());
  expect(calls.remove).toHaveBeenCalledWith({ id: 'model:build:1', kind: 'model', step: 'build', slot: 1 });
  for (const label of ['Trigger: Slice ready', 'Step Build', 'Model 1: Opus', 'Pick a model for review']) { act(() => button(label).click()); }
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
  expect(button('Model 1: Opus').parentElement?.textContent).toContain('Default');
  expect(button('Step Review').textContent).not.toContain('3×');
  reset();
  const off = renderCanvas({ ...FEATURE, steps: FEATURE.steps.map((step) => (step.step_name === 'human_gate' ? { ...step, enabled: false } : step.step_name === 'review' ? { ...step, parallelModels: 3 } : step)) });
  expect(button('Step Review').textContent).toContain('3×');
  act(() => button('Enable Human gate').click());
  expect(off.calls.toggle).toHaveBeenCalledWith('human_gate', true);
});
test('turning off project test commands in the merge drawer updates the canvas and explains that guardrails still run', () => {
  const mergeNode = () => button('Step Merge').parentElement as HTMLElement;
  renderCanvas(FEATURE);
  expect(mergeNode().textContent).toContain('Project tests on');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  mounted.push(root);
  let draft = FEATURE;
  act(() => root.render(
    <TooltipProvider>
      <WorkflowDrawer workflow={FEATURE} entity={{ kind: 'step', step: 'merge', label: 'Merge' }} providers={PROVIDERS}
        onChange={(next) => { draft = next; }} onRemove={vi.fn()} onMove={vi.fn()} onRenamed={vi.fn()} onClose={vi.fn()} />
    </TooltipProvider>,
  ));
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-describedby]')!;
  expect(document.getElementById(toggle.getAttribute('aria-labelledby')!)?.textContent).toContain('Project test commands only');
  expect(document.getElementById(toggle.getAttribute('aria-describedby')!)?.textContent).toContain('Code guardrails always run');
  act(() => toggle.click());
  reset();
  renderCanvas(draft);
  expect(mergeNode().textContent).toContain('Project tests off');
  expect(button('Step Merge').title).toContain('Code guardrails always run');
});
test('a step dropped on the canvas is inserted where it lands, and a card the workflow cannot take is refused', () => {
  const { calls } = renderCanvas(FEATURE);
  const pane = document.querySelector('.react-flow') as HTMLElement;
  drop(pane, 'agent');
  drop(document.querySelectorAll('button[aria-label="Add a step here"]')[2] as HTMLElement, 'review');
  drop(button('Step Review'), 'agent');
  drop(button('Step Merge'), 'gate'); // Merge stays last: a drop on it goes before it
  drop(pane, 'repair'); // Feature already has one
  drop(pane, 'publish'); // not a Delivery card
  const mergeAt = FEATURE.steps.findIndex((step) => step.step_type === 'merge');
  expect(calls.insert.mock.calls).toEqual([['agent', undefined], ['review', 3], ['agent', 2], ['gate', mergeAt]]);
  reset();
  const empty = renderCanvas(triggerOnly(DEFAULT_WORKFLOW_TEMPLATES.research));
  drop(document.querySelector('.react-flow') as HTMLElement, 'check');
  expect(empty.calls.insert).toHaveBeenCalledWith('check', 0);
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
  } finally { vi.unstubAllGlobals(); }
});
