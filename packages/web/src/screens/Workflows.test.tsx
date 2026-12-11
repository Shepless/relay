// @vitest-environment jsdom
import { DEFAULT_VERSION, DEFAULT_WORKFLOW_TEMPLATES, EMPTY_CAPABILITIES, type StepSlotConfig, type WorkflowDefinition } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Workflows } from './Workflows';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // jsdom has no layout: React Flow only needs these to exist; every size it draws with comes from the layout.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };

const FEATURE = {
  ...DEFAULT_WORKFLOW_TEMPLATES.feature, id: 'wf-feature',
  steps: DEFAULT_WORKFLOW_TEMPLATES.feature.steps.map((step) => (step.step_name === 'build' ? { ...step, models: [{ runner: 'claude', model: 'opus' }] } : step)),
};
const RESEARCH = { ...DEFAULT_WORKFLOW_TEMPLATES.research, id: 'wf-research', steps: DEFAULT_WORKFLOW_TEMPLATES.research.steps.map((step) => ({ ...step, models: [{ runner: 'claude', model: 'opus' }] })) };
const RELEASE = { ...DEFAULT_WORKFLOW_TEMPLATES.release, id: 'wf-release' };
/** A saved custom Thinking workflow: deleted, not reset. */
const SPIKE = { ...RESEARCH, id: 'wf-spike', slug: 'spike', title: 'Spike', builtIn: false };
const row = (workflow: object) => ({ workflow, scope: 'global', overridden: false });
const CLAUDE = {
  id: 'claude', label: 'Claude', providerKey: 'acp', launch: { command: 'npx', args: [], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
  auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] }, capabilities: EMPTY_CAPABILITIES,
  options: [
    { id: 'effort', category: 'thought_level', label: 'Effort', current: 'high', values: ['low', 'medium', 'high', 'xhigh'].map((id) => ({ id, label: id })) },
    { id: 'fast_mode', category: 'other', label: 'Fast mode', current: 'off', values: [{ id: 'on', label: 'on' }, { id: 'off', label: 'off' }] },
  ],
  models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }], version: DEFAULT_VERSION, quotaWindows: [],
};

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

/** The screen on a socket over a fake wire, its views already shown: `calls` reads a call's inputs, `answer` answers the last one. */
function renderWorkflows(workflows: readonly object[], projectId: string | null = null) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'width:1200px;height:700px';
  root = createRoot(host);
  act(() => root?.render(<TransportProvider socket={socket}><TooltipProvider><Workflows projectId={projectId} /></TooltipProvider></TransportProvider>));
  let rev = 0;
  const show = (name: string, value: object) => {
    const subId = sent.findLast((message) => message.view?.name === name)?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: (rev += 1), view: { name, value } })));
  };
  show('subscriptions', { subscriptions: [CLAUDE] });
  show('workflows', { workflows: workflows.map(row) });
  const calls = (name: string) => sent.filter((message) => message.call?.name === name).map((message) => message.call?.input);
  const answer = async (name: string, output: object) => {
    const call = sent.findLast((message) => message.call?.name === name);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name, output } })));
  };
  /** The server's `workflows` view changed: what a save, reset or Replace model sends back. */
  const showWorkflows = (next: readonly object[]) => show('workflows', { workflows: next.map(row) });
  /** The server's `projectWorkflows` view for the project: each row says where the workflow is defined. */
  const showProject = (next: readonly object[]) => show('projectWorkflows', { workflows: next });
  const views = (name: string) => sent.filter((message) => message.type === 'view.sub' && message.view?.name === name).map((message) => message.view);
  return { calls, answer, showWorkflows, showProject, views };
}

const all = (selector: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll<HTMLElement>(selector));
const byLabel = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? (() => { throw new Error(`no ${label}`); })();
const byText = (text: string, scope: ParentNode = document) =>
  all('button, [role="menuitemradio"]', scope).find((each) => each.textContent?.trim() === text) ?? (() => { throw new Error(`no ${text}`); })();
const click = (element: HTMLElement) => act(() => element.click());
const choice = (group: string, name: string) =>
  all(`[data-slot="button-group"][aria-label="${group}"] [role="radio"]`).find((item) => item.textContent === name) ?? (() => { throw new Error(`no ${group} ${name}`); })();
const openMenu = (trigger: HTMLElement) => act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
/** Which of `texts` the open dialog shows. */
const dialogShows = (...texts: string[]) => texts.map((text) => (dialog()?.textContent ?? '').includes(text));
const banner = (role: string) => document.querySelector<HTMLElement>(`section[role="${role}"]`);
/** The editor's left panel: remounted per workflow, so read afresh each time. */
const panel = () => document.querySelector('aside[aria-label="Workflow editor panel"]') as HTMLElement;
/** Picks the workflow `option` (its menu text) from the switcher now titled `current`. */
const switchTo = (current: string, option: string) => {
  openMenu(byLabel(`Workflow: ${current}`));
  click(byText(option));
};
const scoped = (workflow: object, scope: 'global' | 'project', overridden = false) => ({ workflow, scope, overridden });
/** Feature as the host's, Research as this project's override of it, and Hotfix defined by the project alone. */
const OVERRIDE = { ...RESEARCH, id: 'wf-research-p1' };
const HOTFIX = { ...RESEARCH, id: 'wf-hotfix-p1', slug: 'hotfix', title: 'Hotfix', builtIn: false };
const PROJECT_ROWS = [scoped(FEATURE, 'global'), scoped(OVERRIDE, 'project', true), scoped(HOTFIX, 'project')];
const chooseScope = (name: 'Global' | 'This Project') => click(choice('Workflow scope', name));
const unsaved = (workflow: string) => byLabel(`Workflow: ${workflow}`).querySelector('[aria-label="Unsaved changes"]');

test('loads the host workflows into the left panel, opens one drawer per entity and switches to a Thinking palette', () => {
  const screen = renderWorkflows([FEATURE, RESEARCH, RELEASE, SPIKE]);
  expect(screen.calls('global.workflows.list')).toEqual([]); // read from the `workflows` view, never per call
  expect(byLabel('Workflow: Feature')).not.toBeNull();
  expect(all('[aria-label^="Add "]', panel()).map((each) => each.getAttribute('aria-label'))).toEqual(['Add Agent step', 'Add Review', 'Add Test / Check', 'Add Human gate']);
  expect(byLabel('Merge: This workflow already has one').disabled).toBe(true);
  // Below 1024px the closed panel is off-screen and hidden, so its buttons leave the Tab order; from 1024px it always shows.
  expect(['invisible', 'lg:visible'].map((name) => panel().classList.contains(name))).toEqual([true, true]);
  click(byLabel('Open workflow panel'));
  expect(panel().classList.contains('invisible')).toBe(false);
  act(() => void panel().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

  // Entity-scoped drawers: a step shows its limits, a model circle only that slot.
  click(byLabel('Step Build'));
  expect(dialogShows('Limits', 'Remove step')).toEqual([true, true]);
  click(byLabel('Model 1: Opus'));
  expect(dialogShows('Limits', 'Remove model')).toEqual([false, true]);
  expect(document.querySelector('[aria-label^="Agent:"]')).toBeNull(); // model steps hang only their model circles
  expect(screen.views('agents')).toEqual([]); // the screen never reads the agents view
  act(() => void dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

  // Switching to a Thinking workflow: the palette shows only what Thinking may hold.
  openMenu(byLabel('Workflow: Feature'));
  expect(all('[role="menu"] [role="group"][aria-label]').map((each) => each.getAttribute('aria-label'))).toEqual(['Delivery', 'Thinking', 'Release']);
  expect(all('[role="menu"] [role="separator"]')).toHaveLength(2); // between groups only, never above the first
  click(byText('Research1'));
  expect(byLabel('Workflow: Research')).not.toBeNull();
  expect(['Merge: Delivery only', 'Repair: Delivery only'].map((name) => byLabel(name).disabled)).toEqual([true, true]);
  expect(all('[aria-label*="Release gate"], [aria-label*="Publish"]', panel())).toEqual([]);
});

test('adds from the palette, edits a model slot, saves to the server, stays saved on the stored echo and resets a built-in', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH, RELEASE, SPIKE]);
  switchTo('Feature', 'Research1');
  const save = byText('Save') as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  click(byLabel('Add Test / Check'));
  expect(byLabel('Step Test')).not.toBeNull();
  expect(save.disabled).toBe(false);
  expect(byLabel('Workflow: Research').querySelector('[aria-label="Unsaved changes"]')).not.toBeNull();
  // Speed, then Effort: the drawer builds the slot as { runner, model, speed, effort }.
  click(byLabel('Model 1: Opus'));
  for (const [group, name] of [['Speed', 'Fast'], ['Effort', 'High']]) click(choice(group as string, name as string));
  click(byText('Close', dialog() as HTMLElement));
  click(save);
  const saved = screen.calls('global.workflows.change')[0] as { op: string; workflow: WorkflowDefinition & { id?: string } };
  expect([saved.op, saved.workflow.slug, saved.workflow.steps.map((step) => step.step_name), 'id' in saved.workflow, 'projectId' in saved]).toEqual(['save', 'research', ['investigate', 'test'], false, false]);
  await screen.answer('global.workflows.change', { ok: true });
  // Storage sends the slot back as { runner, model, effort, speed }: the same workflow, so still saved: no dot, Save off.
  const stored = (slot: StepSlotConfig) => ({ runner: slot.runner, model: slot.model, effort: slot.effort, speed: slot.speed });
  const research = { ...saved.workflow, id: 'wf-research', builtIn: true, steps: saved.workflow.steps.map((step) => ({ ...step, models: step.models.map(stored) })) };
  expect(research.steps[0]?.models).toEqual([{ runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' }]);
  screen.showWorkflows([FEATURE, research, RELEASE, SPIKE]);
  expect([save.disabled, byLabel('Workflow: Research').querySelector('[aria-label="Unsaved changes"]')]).toEqual([true, null]);

  // Reset puts the built-in back on the server after a confirm.
  click(byText('Reset'));
  click(byText('Reset', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.change')[1]).toEqual({ op: 'reset', slug: 'research' });
  await screen.answer('global.workflows.change', { ok: true });
});

test('On failure offers Repair → Replan and Repair only to a Delivery workflow alone', () => {
  const policies = () => {
    openMenu(byLabel('On failure'));
    return all('[role="option"]').map((option) => [option.textContent, option.hasAttribute('data-disabled')]);
  };
  Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view
  renderWorkflows([FEATURE, RESEARCH, RELEASE]);
  expect(policies()).toEqual([['Repair → Replan', false], ['Repair only', false], ['Pause for owner', false]]);
  act(() => void dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  switchTo('Feature', 'Research1');
  expect(policies()).toEqual([['Repair → Replan', true], ['Repair only', true], ['Pause for owner', false]]);
});

test('a Release palette holds no Merge, and a custom workflow is deleted and created', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH, RELEASE, SPIKE]);
  // A Release workflow's palette holds the Release gate in place of the Human gate, and never a Merge.
  switchTo('Feature', 'Release4');
  expect(all('[aria-label^="Add "]', panel()).map((each) => each.getAttribute('aria-label'))).toEqual(['Add Agent step', 'Add Test / Check', 'Add Release gate']);
  expect(all('[aria-label^="Merge"]', panel())).toEqual([]);

  // Deleting a saved custom workflow removes it on the server, host-wide, and the canvas moves off it only once that ends.
  switchTo('Release', 'Spike' + 'Custom1');
  click(byText('Delete'));
  click(byText('Delete', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.change')[0]).toEqual({ op: 'remove', slug: 'spike' });
  await screen.answer('global.workflows.change', { ok: true });
  screen.showWorkflows([FEATURE, RESEARCH, RELEASE]);
  expect(byLabel('Workflow: Feature')).not.toBeNull();

  // New workflow: a custom draft of its own, shown and unsaved until Save.
  click(byText('New'));
  const name = (dialog() as HTMLElement).querySelector('input') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(name, 'Hotfix');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click(byText('Create'));
  expect(byLabel('Workflow: Hotfix')).not.toBeNull();
  expect(document.body.textContent).toContain('Custom');
  expect(document.body.textContent).toContain('Click + or drag a step from the left panel');
  openMenu(byLabel('Add first step'));
  click(byText('Agent step'));
  expect(byLabel('Step Agent')).not.toBeNull();
});

test('Replace model swaps a used model on the server and in an open draft, so saving the draft never puts the old model back', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH]);
  click(byLabel('Delete Test'));
  click(byText('Replace model'));
  openMenu(document.getElementById(all('label', dialog() as HTMLElement).find((label) => label.textContent === 'To')?.getAttribute('for') ?? '') as HTMLElement);
  click(all('[role="option"]').find((option) => option.textContent?.includes('Sonnet')) as HTMLElement);
  click(byText('Replace', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.replaceModel')).toEqual([{ from: { runner: 'claude', model: 'opus' }, to: { runner: 'claude', model: 'sonnet' } }]);
  await screen.answer('global.workflows.replaceModel', { updatedSlots: 2, affectedWorkflows: ['feature', 'research'] });
  expect([all('button[aria-label="Model 1: Opus"]').length, all('button[aria-label="Model 1: Sonnet"]').length, all('button[aria-label="Step Test"]').length]).toEqual([0, 1, 0]);
  expect(byLabel('Workflow: Feature').querySelector('[aria-label="Unsaved changes"]')).not.toBeNull();
});

test('notices are calm sentences with a count and fixes that clear them, a step needing a model opens it, and a removal can be undone', () => {
  const broken = { ...FEATURE, steps: FEATURE.steps.filter((step) => step.step_type !== 'merge') };
  const screen = renderWorkflows([broken]);
  // A removal undone is no draft: a later server change (Replace model) shows, never a stale copy.
  click(byLabel('Delete Test'));
  click(byText('Undo'));
  expect(byLabel('Workflow: Feature').querySelector('[aria-label="Unsaved changes"]')).toBeNull();
  const sonnet = { ...broken, steps: broken.steps.map((step) => (step.step_name === 'build' ? { ...step, models: [{ runner: 'claude', model: 'sonnet' }] } : step)) };
  screen.showWorkflows([sonnet]);
  expect([all('button[aria-label="Model 1: Opus"]').length, all('button[aria-label="Model 1: Sonnet"]').length]).toEqual([0, 1]);

  const issues = banner('alert') as HTMLElement;
  expect(issues.querySelector('[data-slot="badge"][data-tone="failed"]')?.textContent).toBe(' 1 issue');
  expect(issues.querySelector('li [data-slot="status-dot"]')?.getAttribute('data-tone')).toBe('failed');
  expect(issues.textContent).toContain('Delivery workflows must end with an enabled Merge step.');
  expect(issues.textContent).not.toContain('merge step'); // never the raw problem string
  expect((byText('Save') as HTMLButtonElement).disabled).toBe(true);
  click(byText('+ Add Merge step', issues));
  expect(banner('alert')).toBeNull();
  expect((byText('Save') as HTMLButtonElement).disabled).toBe(false);

  // Review and Repair have no model: one calm status, never a save error, each step a pill that opens it.
  const models = banner('status') as HTMLElement;
  expect(models.querySelector('[data-slot="badge"][data-tone="needs_user"]')?.textContent).toBe('2 steps need a model');
  click(byText('Review', models));
  expect(dialog()?.querySelector('h2')?.textContent).toBe('Review');
  act(() => void dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

  // Each fact is stated once: one Save, one switcher title, one count.
  expect([all('button').filter((each) => each.textContent?.trim() === 'Save').length, all('[aria-label^="Workflow: "]').length]).toEqual([1, 1]);

  click(byLabel('Delete Review'));
  expect(all('button[aria-label="Step Review"]')).toEqual([]);
  const toast = document.querySelector('[role="status"]:not(section)') as HTMLElement;
  expect(toast.textContent).toContain('Removed "Review"');
  click(byText('Undo', toast));
  expect(byLabel('Step Review')).not.toBeNull();
  expect(document.querySelector('[role="status"]:not(section)')).toBeNull();

  click(byLabel('Remove Sonnet from build'));
  expect(all('button[aria-label="Model 1: Sonnet"]')).toEqual([]);
  click(byText('Undo'));
  expect(byLabel('Model 1: Sonnet')).not.toBeNull();
});

test("Lead's workflow changes reach the canvas and selector live, and a removed choice never pulls the canvas back when its slug returns", () => {
  const screen = renderWorkflows([FEATURE, RESEARCH]);
  openMenu(byLabel('Workflow: Feature'));
  click(byText('Research1'));

  // Lead adds Spike: it joins the selector and the canvas stays on what the owner is looking at.
  screen.showWorkflows([FEATURE, RESEARCH, SPIKE]);
  expect(byLabel('Workflow: Research')).not.toBeNull();
  openMenu(byLabel('Workflow: Research'));
  expect(byText('Spike' + 'Custom1')).not.toBeNull();
  act(() => void document.querySelector('[role="menu"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

  // Lead edits Research, which has no draft here: the canvas shows the new model in place, still saved.
  const sonnet = { ...RESEARCH, steps: RESEARCH.steps.map((step) => ({ ...step, models: [{ runner: 'claude', model: 'sonnet' }] })) };
  screen.showWorkflows([FEATURE, sonnet, SPIKE]);
  expect([all('button[aria-label="Model 1: Opus"]').length, all('button[aria-label="Model 1: Sonnet"]').length]).toEqual([0, 1]);
  expect((byText('Save') as HTMLButtonElement).disabled).toBe(true);

  // Lead removes Research: the canvas falls back to the first workflow, and Research coming back later does not take it over.
  screen.showWorkflows([FEATURE, SPIKE]);
  expect(byLabel('Workflow: Feature')).not.toBeNull();
  screen.showWorkflows([FEATURE, sonnet, SPIKE]);
  expect(byLabel('Workflow: Feature')).not.toBeNull();
});

test("Lead's effort change on the workflow in view reaches the open canvas and drawer live, with or without a draft cleared before", () => {
  const withEffort = (effort: string) => ({ ...FEATURE, steps: FEATURE.steps.map((step) => (step.step_name === 'build' ? { ...step, models: [{ runner: 'claude', model: 'opus', effort }] } : step)) });
  const screen = renderWorkflows([withEffort('high')]);
  const caption = () => byLabel('Model 1: Opus').parentElement?.textContent ?? '';
  const effort = () => choice('Effort', 'High').closest('[data-slot="button-group"]')?.querySelector('[aria-checked="true"]')?.textContent;
  // A draft made and undone first: cleared, it must never hide what Lead saves next.
  click(byLabel('Delete Test'));
  click(byText('Undo'));
  click(byLabel('Model 1: Opus'));
  expect([caption(), effort()]).toEqual([expect.stringContaining('high'), 'High']);
  for (const [next, shown] of [['medium', 'Medium'], ['xhigh', 'Xhigh']] as const) {
    screen.showWorkflows([withEffort(next)]);
    expect([caption(), effort()]).toEqual([expect.stringContaining(next), shown]);
  }
});

test('This Project scope subscribes to projectWorkflows, keeps drafts per scope, and an override is reset to global in one click', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH], 'p1');
  expect(screen.views('projectWorkflows')).toEqual([]);
  click(byLabel('Delete Test')); // a Global draft of Feature
  expect(unsaved('Feature')).not.toBeNull();

  chooseScope('This Project');
  expect(screen.views('projectWorkflows')).toEqual([{ name: 'projectWorkflows', projectId: 'p1' }]);
  expect(document.body.textContent).toContain('Loading workflows…'); // never the Global rows meanwhile
  screen.showProject(PROJECT_ROWS);
  // Inherited: the Global draft is not here, and saving is said to override.
  expect([unsaved('Feature'), document.body.textContent?.includes('Inherited from global. Saving creates a project override.'), (byText('Save') as HTMLButtonElement).disabled]).toEqual([null, true, true]);
  expect(all('button').filter((each) => ['Reset', 'Delete'].includes(each.textContent?.trim() ?? ''))).toEqual([]);
  openMenu(byLabel('Workflow: Feature'));
  expect(all('[role="menuitemradio"]').map((each) => each.textContent)).toEqual(['FeatureGlobal6', 'ResearchOverride1', 'HotfixProject only1']);
  click(byText('ResearchOverride1'));

  const banner = document.querySelector<HTMLElement>('section[aria-label="Project override"]') as HTMLElement;
  expect(banner.textContent).toContain('Project override');
  expect(all('button').filter((each) => ['Reset', 'Delete'].includes(each.textContent?.trim() ?? ''))).toEqual([]); // its one reset is the banner's
  click(byText('Reset to global', banner));
  expect(screen.calls('global.workflows.change')).toEqual([{ op: 'reset', projectId: 'p1', slug: 'research' }]);
  await screen.answer('global.workflows.change', { ok: true });
  screen.showProject([scoped(FEATURE, 'global'), scoped(RESEARCH, 'global'), scoped(HOTFIX, 'project')]);
  expect(document.querySelector('section[aria-label="Project override"]')).toBeNull();

  // Back in Global the draft is still there, under global:feature.
  chooseScope('Global');
  screen.showWorkflows([FEATURE, RESEARCH]);
  expect(unsaved('Feature')).not.toBeNull();
});

test('in This Project scope a save, a project-only delete and Replace model all name the project, and never touch Global', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH], 'p1');
  click(byLabel('Delete Test'));
  chooseScope('This Project');
  screen.showProject(PROJECT_ROWS);
  click(byLabel('Delete Test')); // Feature is inherited: this draft is the project's own
  click(byText('Save'));
  const saved = screen.calls('global.workflows.change')[0] as { op: string; projectId: string; workflow: WorkflowDefinition };
  expect([saved.op, saved.projectId, saved.workflow.slug, saved.workflow.steps.some((step) => step.step_name === 'test')]).toEqual(['save', 'p1', 'feature', false]);
  await screen.answer('global.workflows.change', { ok: true });
  screen.showProject([scoped({ ...FEATURE, id: 'wf-feature-p1', steps: saved.workflow.steps }, 'project', true), scoped(OVERRIDE, 'project', true), scoped(HOTFIX, 'project')]);
  expect(document.querySelector('section[aria-label="Project override"]')).not.toBeNull();
  chooseScope('Global');
  screen.showWorkflows([FEATURE, RESEARCH]);
  expect([unsaved('Feature') !== null, all('button[aria-label="Step Test"]').length]).toEqual([true, 0]); // the Global draft is its own

  // Replace model counts only the overrides (Research's and Hotfix's slots, not Feature's Opus), and names the project.
  chooseScope('This Project');
  screen.showProject(PROJECT_ROWS);
  click(byText('Replace model'));
  const models = RESEARCH.steps.filter((step) => step.models.length > 0).length;
  expect(dialog()?.textContent).toContain(`Replaces ${models * 2} slots across 2 workflows`);
  openMenu(document.getElementById(all('label', dialog() as HTMLElement).find((label) => label.textContent === 'To')?.getAttribute('for') ?? '') as HTMLElement);
  click(all('[role="option"]').find((option) => option.textContent?.includes('Sonnet')) as HTMLElement);
  click(byText('Replace', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.replaceModel')).toEqual([{ from: { runner: 'claude', model: 'opus' }, to: { runner: 'claude', model: 'sonnet' }, projectId: 'p1' }]);
  await screen.answer('global.workflows.replaceModel', { updatedSlots: models * 2, affectedWorkflows: ['research', 'hotfix'] });

  // A project-only workflow is deleted from the project, after a confirm.
  switchTo('Feature', 'HotfixProject only1');
  click(byText('Delete'));
  click(byText('Delete', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.change')[1]).toEqual({ op: 'remove', projectId: 'p1', slug: 'hotfix' });
});

test('at 390px the scope switcher and the override banner wrap instead of overflowing, and without a project there is no scope to switch', () => {
  renderWorkflows([FEATURE], null);
  expect(all('[data-slot="button-group"][aria-label="Workflow scope"]')).toEqual([]);
  act(() => root?.unmount());
  document.body.innerHTML = '';
  const screen = renderWorkflows([FEATURE, RESEARCH], 'p1');
  (document.body.firstElementChild as HTMLElement).style.width = '390px';
  chooseScope('This Project');
  screen.showProject(PROJECT_ROWS);
  switchTo('Feature', 'ResearchOverride1');
  const header = document.querySelector('header') as HTMLElement;
  const banner = document.querySelector('section[aria-label="Project override"]') as HTMLElement;
  expect([header, banner].map((each) => each.classList.contains('flex-wrap'))).toEqual([true, true]);
  expect(panel().classList.contains('invisible')).toBe(true); // the panel is off-screen below 1024px until opened
});
