// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES, workflowProblems, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../../ui/tooltip';
import { STANDARD_EFFORTS, type Provider } from '../ModelPicker';
import { NewWorkflowDialog, ReplaceModelDialog } from './WorkflowDialogs';
import { WorkflowDrawer } from './WorkflowDrawer';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); // the Switch measures its thumb
const CODEX_EFFORTS = [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }, { id: 'xhigh', label: 'Extra high' }]; // xhigh: no slot stores it
const PROVIDERS: readonly Provider[] = [
  { runner: 'claude', label: 'Claude Max', providerKey: 'claude', models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }], reading: false, usedPercent: null, efforts: STANDARD_EFFORTS, fast: true },
  { runner: 'codex', label: 'ChatGPT Pro', providerKey: 'codex', models: [{ id: 'gpt-5', label: 'GPT-5' }], reading: false, usedPercent: null, efforts: CODEX_EFFORTS },
];
const step = (step_name: string, models: WorkflowStep['models']): WorkflowStep =>
  ({ step_name, step_type: 'agent', role: 'coder', adapter: null, enabled: true, models, max_retries: 1, timeout_ms: 1_800_000, idle_timeout_ms: 600_000 });
const workflow = (slug: string, steps: readonly WorkflowStep[]): WorkflowDefinition =>
  ({ slug, title: slug.charAt(0).toUpperCase() + slug.slice(1), kind: 'delivery', usesWorktree: true, onFailure: 'pause_owner', steps });
const FEATURE = workflow('feature', [step('build', [{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'sonnet' }, { runner: 'codex', model: 'gpt-5' }])]);

let root: Root | null = null;
function reset() {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
}
afterEach(reset);
function mount(node: React.ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root?.render(<TooltipProvider>{node}</TooltipProvider>));
}
type Entity = ComponentProps<typeof WorkflowDrawer>['entity'];

/** The drawer over a draft it keeps, as the screen does: `drafts` is every edit it sent. */
function renderDrawer(entity: Entity, providers: readonly Provider[] = PROVIDERS, start: WorkflowDefinition = FEATURE) {
  const drafts: WorkflowDefinition[] = [];
  const onRemove = vi.fn();
  const onMove = vi.fn();
  const onRenamed = vi.fn();
  function Host() {
    const [draft, setDraft] = useState(start);
    const [open, setOpen] = useState(entity);
    const change = (next: WorkflowDefinition) => (drafts.push(next), setDraft(next));
    return <WorkflowDrawer workflow={draft} entity={open} providers={providers} onChange={change} onRemove={onRemove} onMove={onMove}
      onRenamed={(name) => (onRenamed(name), setOpen({ kind: 'step', step: name, label: name }))} onClose={() => undefined} />;
  }
  mount(<Host />);
  return { drafts, onRemove, onMove, onRenamed, models: () => drafts.at(-1)?.steps[0]?.models };
}
const sheet = () => document.querySelector<HTMLElement>('[data-slot="sheet-content"]');
const byLabel = (name: string) => document.querySelector<HTMLElement>(`[aria-label="${name}"]`);
/** The segmented controls shown, by name (the picker's own Reasoning list is not one). */
const groups = () => Array.from(document.querySelectorAll('[data-slot="toggle-group"]')).map((group) => group.getAttribute('aria-label'));
const choice = (group: string, name: string) =>
  Array.from(document.querySelectorAll(`[data-slot="toggle-group"][aria-label="${group}"] [role="radio"]`)).find((item) => item.textContent === name);
const efforts = () => Array.from(document.querySelectorAll<HTMLElement>('[role="combobox"][aria-label="Effort"]'));
/** Opens the `at`th Effort Select and returns its options. */
function effortOptions(at = 0) {
  Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view
  act(() => void efforts()[at]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
}
const chooseEffort = (name: string) => click(effortOptions().find((option) => option.textContent === name));
const pickModel = (name: string) => click(Array.from(document.querySelectorAll('[aria-label$=" models"] [role="radio"]')).find((item) => item.textContent?.includes(name)));
const labels = () => Array.from(sheet()?.querySelectorAll('label') ?? []).map((label) => label.textContent);
const buttonNamed = (text: string) => Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.trim() === text);
/** Types `text` into `input` as a person would, so React sees the change. */
const type = (input: HTMLInputElement | HTMLTextAreaElement | null | undefined, text: string) => act(() => {
  if (input == null) return;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const click = (element: Element | null | undefined) => act(() => void element?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

/** The fold trigger whose text starts with `title`. */
const fold = (title: string) => Array.from(sheet()?.querySelectorAll('[data-slot="collapsible-trigger"]') ?? []).find((each) => each.textContent?.startsWith(title));
const nameInput = () => sheet()?.querySelector('label')?.control as HTMLInputElement | null | undefined;
const blur = (input: HTMLElement | null | undefined) => act(() => void input?.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
test('Step name checks as it is typed, renames to its slug on blur and tells the screen, and refuses blank, duplicate and reserved names', () => {
  const two = workflow('feature', [step('build', []), step('polish', [])]);
  const drawer = renderDrawer({ kind: 'step', step: 'build', label: 'Build' }, PROVIDERS, two);
  type(nameInput(), 'Final Build');
  expect(drawer.drafts).toHaveLength(0); // nothing is saved while typing
  blur(nameInput());
  expect(drawer.drafts.at(-1)?.steps.map((each) => each.step_name)).toEqual(['final_build', 'polish']);
  expect(drawer.onRenamed).toHaveBeenCalledWith('final_build');
  for (const [text, message] of [['  ', 'Give this step a name'], ['---', 'Use at least one letter or digit'], ['Polish', 'Another step is already named “polish”'], ['replan', '“replan” is reserved for Relay’s own recovery steps']] as const) {
    type(nameInput(), text);
    expect(sheet()?.querySelector('[role="alert"]')?.textContent).toBe(message);
    blur(nameInput());
    expect(nameInput()?.value).toBe('final_build'); // refused: the saved name comes back
  }
  expect([drawer.drafts.length, drawer.onRenamed.mock.calls.length]).toEqual([1, 1]);
});
test('Move earlier and Move later report to the screen, each disabled where the spine ends', () => {
  const three = workflow('feature', [step('one', []), step('two', []), step('three', [])]);
  const middle = renderDrawer({ kind: 'step', step: 'two', label: 'Two' }, PROVIDERS, three);
  click(buttonNamed('Move earlier'));
  click(buttonNamed('Move later'));
  expect(middle.onMove.mock.calls).toEqual([['two', 'earlier'], ['two', 'later']]);
  reset();
  renderDrawer({ kind: 'step', step: 'one', label: 'One' }, PROVIDERS, three);
  expect([buttonNamed('Move earlier')?.disabled, buttonNamed('Move later')?.disabled]).toEqual([true, false]);
});
test('Check before merge shows on a merge step only, saves off and back on, and the time-limit note follows it', () => {
  const merge: WorkflowStep = { step_name: 'merge', step_type: 'merge', adapter: 'merge-queue', enabled: true, models: [], max_retries: 3, timeout_ms: 600_000, idle_timeout_ms: null };
  const drawer = renderDrawer({ kind: 'step', step: 'merge', label: 'Merge' }, PROVIDERS, workflow('feature', [step('build', []), merge]));
  const row = Array.from(sheet()?.querySelectorAll('label') ?? []).find((label) => label.textContent === 'Check before merge')?.control as HTMLElement;
  expect(row.getAttribute('aria-checked')).toBe('true');
  click(row);
  expect(drawer.drafts.at(-1)?.steps[1]?.checkBeforeMerge).toBe(false);
  click(row);
  expect(drawer.drafts.at(-1)?.steps[1]?.checkBeforeMerge).toBe(true);
  click(fold('Limits'));
  expect(sheet()?.textContent).toContain('If it runs out of time, the slice pauses for you instead of retrying.');
  reset();
  renderDrawer({ kind: 'step', step: 'build', label: 'Build' });
  expect(labels()).not.toContain('Check before merge');
});
test('a step limit saves each valid number as it changes, and blur puts back one it refuses', () => {
  const drawer = renderDrawer({ kind: 'step', step: 'build', label: 'Build' });
  click(fold('Limits'));
  const timeLimit = Array.from(sheet()?.querySelectorAll<HTMLInputElement>('input[type="number"]') ?? [])[1];
  type(timeLimit, '45'); // as typed, or stepped by the arrows
  expect(drawer.drafts.at(-1)?.steps[0]?.timeout_ms).toBe(2_700_000);
  type(timeLimit, '0');
  expect(drawer.drafts).toHaveLength(1);
  act(() => void timeLimit?.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  expect(timeLimit?.value).toBe('45');
  type(timeLimit, '');
  expect(drawer.drafts.at(-1)?.steps[0]).toMatchObject({ timeout_ms: null, idle_timeout_ms: 600_000 });
});
test('a step brief folds behind a peek, counts to 4,000, commits blank as none, and one too long blocks Save until cut back', () => {
  const drawer = renderDrawer({ kind: 'step', step: 'build', label: 'Build' });
  const brief = () => drawer.drafts.at(-1)?.steps[0]?.brief;
  click(fold('Step brief'));
  const area = () => sheet()?.querySelector('textarea');
  type(area(), 'Focus on the drawer.\nThen the canvas.');
  expect(brief()).toBe('Focus on the drawer.\nThen the canvas.');
  expect(sheet()?.textContent).toContain('37 / 4,000');
  type(area(), '   ');
  expect(Object.keys(drawer.drafts.at(-1)?.steps[0] ?? {})).not.toContain('brief'); // a blank brief is none, never saved blank
  type(area(), 'x'.repeat(4001));
  expect([area()?.getAttribute('aria-invalid'), sheet()?.querySelector('[role="alert"]') !== null]).toEqual(['true', true]);
  expect(sheet()?.textContent).toContain('4,001 / 4,000');
  const tooLong = () => workflowProblems(drawer.drafts.at(-1)!).some((problem) => problem.includes('brief'));
  expect(tooLong()).toBe(true); // what disables Save
  type(area(), 'Keep it short.');
  expect([area()?.getAttribute('aria-invalid'), tooLong()]).toEqual(['false', false]);
  click(fold('Step brief'));
});
test('Output saves what a model step leaves; a review is locked to its verdict, no other step is offered one, and an adapter step has neither output nor brief', () => {
  Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view
  const drawer = renderDrawer({ kind: 'step', step: 'build', label: 'Build' });
  click(openSelect('Output').find((option) => option.textContent === 'Report (Markdown)'));
  expect(drawer.drafts.at(-1)?.steps[0]?.output).toBe('report');
  reset();
  const review: WorkflowDefinition = { ...FEATURE, steps: [{ ...step('review', []), step_type: 'review', role: 'reviewer' }, DEFAULT_WORKFLOW_TEMPLATES.release.steps.find((each) => each.step_type === 'command')!] };
  renderDrawer({ kind: 'step', step: 'review', label: 'Review' }, PROVIDERS, review);
  const trigger = sheet()?.querySelector<HTMLButtonElement>('[role="combobox"]');
  expect([trigger?.disabled, trigger?.textContent]).toEqual([true, 'Verdict (Review)']);
  reset();
  const check = review.steps[1]!;
  renderDrawer({ kind: 'step', step: check.step_name, label: 'Test' }, PROVIDERS, review);
  expect([labels(), fold('Step brief'), fold('Limits') !== undefined]).toEqual([['Step name', 'Enabled'], undefined, true]);
});
test('Parallel models offers 1 / 2 / 3 on a review step (1 left out of the save), and not on a build step', () => {
  const review: WorkflowDefinition = { ...FEATURE, steps: [{ ...step('review', [{ runner: 'claude', model: 'opus' }, { runner: 'codex', model: 'gpt-5' }]), step_type: 'review', role: 'reviewer' }] };
  const drawer = renderDrawer({ kind: 'step', step: 'review', label: 'Review' }, PROVIDERS, review);
  click(choice('Parallel models', '3'));
  expect(drawer.drafts.at(-1)?.steps[0]?.parallelModels).toBe(3);
  expect(sheet()?.textContent).toContain('billed separately');
  click(choice('Parallel models', '1'));
  expect(drawer.drafts.at(-1)?.steps[0]).not.toHaveProperty('parallelModels');
  reset();
  renderDrawer({ kind: 'step', step: 'build', label: 'Build' });
  expect(groups()).not.toContain('Parallel models');
});
test('switching a 3-model thinking step to code output clears its parallel models', () => {
  const thinking: WorkflowDefinition = { ...FEATURE, kind: 'thinking', usesWorktree: true, steps: [{ ...step('investigate', [{ runner: 'claude', model: 'opus' }]), parallelModels: 3 }] };
  const drawer = renderDrawer({ kind: 'step', step: 'investigate', label: 'Investigate' }, PROVIDERS, thinking);
  Element.prototype.scrollIntoView = () => undefined;
  click(openSelect('Output').find((option) => option.textContent?.startsWith('Code')));
  expect(drawer.drafts.at(-1)?.steps[0]).toMatchObject({ output: 'code' });
  expect(drawer.drafts.at(-1)?.steps[0]).not.toHaveProperty('parallelModels');
});
test('Speed is a segmented control and Effort a Select, each showing and storing the slot\'s choice', () => {
  const drawer = renderDrawer({ kind: 'model', step: 'build', slot: 0 });
  expect(choice('Speed', 'Standard')?.getAttribute('aria-checked')).toBe('true');
  click(choice('Speed', 'Fast'));
  click(effortOptions().find((option) => option.textContent === 'High'));
  expect(drawer.models()?.[0]).toEqual({ runner: 'claude', model: 'opus', speed: 'fast', effort: 'high' });
  chooseEffort('Default');
  expect(drawer.models()?.[0]).toEqual({ runner: 'claude', model: 'opus', speed: 'fast' });
});

/** Puts each model row at 40px pitch, so a pointer's y picks where it drops. */
function layRows() {
  byLabel('Models')?.querySelectorAll('li').forEach((row, index) => {
    row.getBoundingClientRect = () => ({ top: index * 40, height: 40, bottom: index * 40 + 40, left: 0, right: 300, width: 300, x: 0, y: index * 40, toJSON: () => ({}) });
  });
}
const pointer = (target: EventTarget, type: string, clientY: number) =>
  act(() => void target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: 10, clientY })));
test('a model slot drags by its grip, with a ghost and a drop line, and lands where it is dropped; there are no arrow buttons', () => {
  const drawer = renderDrawer({ kind: 'step', step: 'build', label: 'Build' });
  layRows();
  expect(document.querySelectorAll('button[aria-label*="up" i], button[aria-label*="down" i]')).toHaveLength(0);
  const grip = byLabel('Drag Opus to reorder');
  pointer(grip as HTMLElement, 'pointerdown', 20);
  pointer(window, 'pointermove', 100);
  pointer(window, 'pointercancel', 100);
  expect(drawer.drafts).toHaveLength(0); // a cancelled drag moves nothing
  expect(document.querySelector('[data-slot="drag-ghost"]')).toBeNull();
  pointer(grip as HTMLElement, 'pointerdown', 20);
  pointer(window, 'pointermove', 100);
  expect(document.querySelectorAll('[data-slot="drop-indicator"]')).toHaveLength(1);
  expect(byLabel('Models')?.querySelectorAll('li')[2]?.querySelector('[data-slot="drop-indicator"]')).not.toBeNull();
  pointer(window, 'pointerup', 100);
  expect(drawer.models()?.map((slot) => slot.model)).toEqual(['sonnet', 'opus', 'gpt-5']);
  expect(document.querySelector('[data-slot="drag-ghost"]')).toBeNull();
});
test('+ Add model and Change pick inline in the drawer, and a pick closes the picker and gives + Add model back', () => {
  const drawer = renderDrawer({ kind: 'step', step: 'build', label: 'Build' });
  click(buttonNamed('Add model'));
  click(byLabel('ChatGPT Pro'));
  pickModel('GPT-5');
  expect(drawer.models()?.at(-1)).toEqual({ runner: 'codex', model: 'gpt-5' });
  click(Array.from(document.querySelectorAll('button')).filter((button) => button.textContent === 'Change')[0]);
  pickModel('Sonnet');
  expect(drawer.models()?.[0]).toEqual({ runner: 'claude', model: 'sonnet' });
});
test('changing a slot to another subscription drops the effort and speed it does not offer', () => {
  const drawer = renderDrawer({ kind: 'model', step: 'build', slot: 0 });
  click(choice('Speed', 'Fast'));
  chooseEffort('Medium');
  click(byLabel('ChatGPT Pro'));
  pickModel('GPT-5');
  expect(drawer.models()?.[0]).toEqual({ runner: 'codex', model: 'gpt-5' }); // no fast mode, no Medium
});

/** Opens the Select labelled `label` and returns its options. */
function openSelect(label: string) {
  const trigger = document.getElementById(Array.from(document.querySelectorAll('label')).find((each) => each.textContent === label)?.htmlFor ?? '');
  act(() => void trigger?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  return Array.from(document.querySelectorAll('[role="option"]'));
}
/** Opens the Select labelled `label` and picks the option whose text contains `name`. */
const choose = (label: string, name: string) => click(openSelect(label).find((option) => option.textContent?.includes(name)));
const modalSize = () => document.querySelector('[data-slot="modal"]')?.getAttribute('data-size');
test('Replace model is a centred From → To swap that counts the slots it touches, offers Speed only where fast exists and waits while busy', () => {
  Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view
  const docs = workflow('docs', [step('write', [{ runner: 'claude', model: 'sonnet' }]), step('check', [{ runner: 'claude', model: 'opus', effort: 'high' }])]);
  const lint = workflow('lint', [step('lint', [{ runner: 'gemini', model: 'pro' }])]); // a runner no subscription has
  const onReplace = vi.fn();
  const dialog = (busy: boolean) => <TooltipProvider><ReplaceModelDialog open onOpenChange={() => undefined} workflows={[lint, FEATURE, docs]} providers={PROVIDERS} projectScoped={false} busy={busy} onReplace={onReplace} /></TooltipProvider>;
  mount(dialog(false));
  expect(modalSize()).toBe('dialog');
  expect(buttonNamed('Replace')?.disabled).toBe(true);
  // Options run in subscription order, the unknown runner last, each its logo and model only.
  act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  choose('From', 'GPT-5');
  choose('From', 'Opus');
  choose('To', 'Sonnet');
  click(choice('Speed', 'Fast'));
  choose('To', 'GPT-5');
  expect(groups()).toEqual([]); // ChatGPT Pro has no fast mode: no Speed, and the Fast picked before is not sent
  click(buttonNamed('Replace'));
  expect(onReplace).toHaveBeenCalledWith({ from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5' } });
  act(() => root?.render(dialog(true)));
  expect(buttonNamed('Replace')?.disabled).toBe(true);
});
test('New workflow slugs the name, keeps a typed slug as typed, chooses its kind and refuses a taken or bad slug', () => {
  const onCreate = vi.fn();
  mount(<NewWorkflowDialog open onOpenChange={() => undefined} workflows={[FEATURE]} onCreate={onCreate} />);
  expect(modalSize()).toBe('dialog');
  const [name, slug] = Array.from(document.querySelectorAll('input'));
  type(name, 'Feature');
  expect(slug?.value).toBe('feature');
  expect(buttonNamed('Create')?.disabled).toBe(true);
  type(slug, '');
  expect(slug?.value).toBe('');
  type(slug, 'Deep Dive');
  expect(buttonNamed('Create')?.disabled).toBe(true);
  type(slug, 'deep_');
  expect(slug?.value).toBe('deep_');
  type(name, '');
  expect(buttonNamed('Create')?.disabled).toBe(true);
  type(name, 'Deep Dive');
  type(slug, 'deep_dive');
  click(choice('Kind', 'Thinking'));
  click(buttonNamed('Create'));
  expect(onCreate).toHaveBeenCalledWith({ slug: 'deep_dive', title: 'Deep Dive', kind: 'thinking', usesWorktree: false, onFailure: 'pause_owner', steps: [] });
});

test('in Global scope a Merge step takes typed check names, drops them for All checks, and hides the picker with tests off', () => {
  const start = workflow('feature', [{ step_name: 'merge', step_type: 'merge', adapter: 'merge-queue', enabled: true, models: [], max_retries: 3, timeout_ms: null, idle_timeout_ms: null }]);
  const { drafts } = renderDrawer({ kind: 'step', step: 'merge', label: 'Merge' }, PROVIDERS, start);
  const names = () => drafts.at(-1)?.steps[0]?.checkNames;
  click(choice('Checks to run', 'Pick checks'));
  expect(sheet()?.textContent).toContain('Nothing picked yet, so all checks run.');
  const input = byLabel('Add to Check names') as HTMLInputElement;
  type(input, 'Static');
  act(() => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(names()).toEqual(['static']);
  click(choice('Checks to run', 'All checks'));
  expect(drafts.at(-1)?.steps[0]).not.toHaveProperty('checkNames');
  click(byLabel('Check before merge') ?? sheet()?.querySelector('[role="switch"]'));
  expect(choice('Checks to run', 'All checks')).toBeUndefined();
});

test('removing a step’s last saved check name stays on Pick checks and keeps the name field in focus, also after All checks is undone', () => {
  const merge: WorkflowStep = { step_name: 'merge', step_type: 'merge', adapter: 'merge-queue', enabled: true, models: [], max_retries: 3, timeout_ms: null, idle_timeout_ms: null, checkNames: ['static'] };
  const saved = workflow('feature', [merge]);
  let restore = () => undefined as void;
  function Host() {
    const [draft, setDraft] = useState(saved);
    restore = () => setDraft(saved);
    return <WorkflowDrawer workflow={draft} entity={{ kind: 'step', step: 'merge', label: 'Merge' }} providers={PROVIDERS} onChange={setDraft}
      onRemove={() => undefined} onMove={() => undefined} onRenamed={() => undefined} onClose={() => undefined} />;
  }
  mount(<Host />);
  const removeLast = () => {
    const input = byLabel('Add to Check names');
    act(() => input?.focus());
    act(() => void input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true })));
    expect(byLabel('Remove static')).toBeNull();
    expect(choice('Checks to run', 'Pick checks')?.getAttribute('aria-checked')).toBe('true');
    expect(sheet()?.textContent).toContain('Nothing picked yet, so all checks run.');
    expect(document.activeElement).toBe(input);
  };
  removeLast();
  click(choice('Checks to run', 'All checks'));
  expect(byLabel('Add to Check names')).toBeNull();
  act(() => restore());
  removeLast();
});
