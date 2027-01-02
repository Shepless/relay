// @vitest-environment jsdom
import { openWire } from '../transport/fake-wire';
import { DEFAULT_VERSION, DEFAULT_WORKFLOW_TEMPLATES, EMPTY_CAPABILITIES, type StepSlotConfig, type WorkflowDefinition } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { BELOW_MD } from '../ui/use-media-query';
import { Workflows } from './Workflows';
beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined;
  // jsdom has no layout: React Flow only needs these to exist; every size it draws with comes from the layout.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});
type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string; readonly projectId?: string } };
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
afterEach(() => { delete (window as { matchMedia?: unknown }).matchMedia; act(() => root?.unmount()); root = null; document.body.innerHTML = ''; });

/** The screen on a socket over a fake wire, its views already shown: `calls` reads a call's inputs, `answer` answers the last one. */
function renderWorkflows(workflows: readonly object[], projectId: string | null = null) {
  const { sent, events, socket } = openWire<Sent>();
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'width:1200px;height:700px';
  root = createRoot(host);
  act(() => root?.render(<TransportProvider socket={socket}><TooltipProvider><Workflows projectId={projectId} /></TooltipProvider></TransportProvider>));
  let rev = 0;
  const show = (name: string, value: object, projectId?: string) => {
    const subId = sent.findLast((message) => message.view?.name === name && (projectId === undefined || message.view.projectId === projectId))?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: (rev += 1), view: { name, value } })));
  };
  show('projects', { projects: ['Alpha', 'Beta'].map((title, i) => ({
    projectId: 'p' + (i + 1), engine: 'cold', summary: { title, active: 0, queued: 0, releaseReady: 0, updatedAt: 1 },
  })) });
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
  const showProject = (next: readonly object[], projectId?: string) => show('projectWorkflows', { workflows: next }, projectId);
  const failView = (name: string, message: string, projectId?: string) => {
    const subId = sent.findLast((message) => message.view?.name === name && (projectId === undefined || message.view.projectId === projectId))?.subId;
    act(() => events?.message(JSON.stringify({ type: 'sub.error', subId, error: { code: 'failed', message } })));
  };
  const failCall = async (name: string, message: string) => {
    const call = sent.findLast((message) => message.call?.name === name);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId: call?.callId, error: { code: 'failed', message } })));
  };
  const views = (name: string) => sent.filter((message) => message.type === 'view.sub' && message.view?.name === name).map((message) => message.view);
  return { calls, answer, failCall, showWorkflows, showProject, failView, views };
}
const all = (selector: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll<HTMLElement>(selector));
const byLabel = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? (() => { throw new Error(`no ${label}`); })();
const byText = (text: string, scope: ParentNode = document) =>
  all('button, [role="menuitem"], [role="menuitemradio"]', scope).find((each) => each.textContent?.trim() === text) ?? (() => { throw new Error(`no ${text}`); })();
const click = (element: HTMLElement) => act(() => element.click());
const choice = (group: string, name: string) =>
  all(`[data-slot="toggle-group"][aria-label="${group}"] [role="radio"]`).find((item) => item.textContent === name) ?? (() => { throw new Error(`no ${group} ${name}`); })();
const effortTrigger = () => byLabel('Effort');
/** Opens the drawer's Effort Select and picks `name`. */
function chooseEffort(name: string) {
  openMenu(effortTrigger());
  click(all('[role="option"]').find((option) => option.textContent === name) as HTMLElement);
}
const openMenu = (trigger: HTMLElement) => act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const banner = (role: string) => document.querySelector<HTMLElement>(`section[role="${role}"]`);
/** The palette rail: remounted per workflow, so read afresh each time. */
const rail = () => document.querySelector('aside') as HTMLElement;
/** A workflow's row in the rail, by the start of its text (its title, then its tag). */
const railItem = (title: string) => all('[role="button"]', rail()).find((each) => each.textContent?.startsWith(title)) ?? (() => { throw new Error(`no rail row ${title}`); })();
/** The workflow on the canvas: the rail's chosen row. */
const shown = () => rail().querySelector('[aria-current]')?.textContent;
const scoped = (workflow: object, scope: 'global' | 'project', overridden = false) => ({ workflow, scope, overridden });
/** Feature as the host's, Research as this project's override of it, and Hotfix defined by the project alone. */
const OVERRIDE = { ...RESEARCH, id: 'wf-research-p1' };
const HOTFIX = { ...RESEARCH, id: 'wf-hotfix-p1', slug: 'hotfix', title: 'Hotfix', builtIn: false };
const PROJECT_ROWS = [scoped(FEATURE, 'global'), scoped(OVERRIDE, 'project', true), scoped(HOTFIX, 'project')];
function chooseScope(name: string) {
  openMenu(byLabel('Workflow scope'));
  click(all('[role="option"]').find((option) => option.textContent === name) as HTMLElement);
}
const unsaved = (workflow: string) => railItem(workflow).querySelector('[aria-label="Unsaved changes"]');
test('adds from the palette, edits a model slot, saves to the server, stays saved on the stored echo and resets a built-in', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH, RELEASE, SPIKE]);
  click(railItem('Research'));
  const save = byText('Save') as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  click(byLabel('Add Checks'));
  expect(byLabel('Step Checks')).not.toBeNull();
  expect(save.disabled).toBe(false);
  expect(unsaved('Research')).not.toBeNull();
  // Speed, then Effort: the drawer builds the slot as { runner, model, speed, effort }.
  click(byLabel('Model 1: Opus'));
  click(choice('Speed', 'Fast'));
  chooseEffort('High');
  click(dialog()?.querySelector('button[aria-label="Close"]') as HTMLElement);
  click(save);
  const saved = screen.calls('global.workflows.change')[0] as { op: string; workflow: WorkflowDefinition & { id?: string } };
  expect([saved.op, saved.workflow.slug, saved.workflow.steps.map((step) => step.step_name), 'id' in saved.workflow, 'projectId' in saved]).toEqual(['save', 'research', ['investigate', 'checks'], false, false]);
  await screen.answer('global.workflows.change', { ok: true });
  // Storage sends the slot back as { runner, model, effort, speed }: the same workflow, so still saved: no dot, Save off.
  const stored = (slot: StepSlotConfig) => ({ runner: slot.runner, model: slot.model, effort: slot.effort, speed: slot.speed });
  const research = { ...saved.workflow, id: 'wf-research', builtIn: true, steps: saved.workflow.steps.map((step) => ({ ...step, models: step.models.map(stored) })) };
  expect(research.steps[0]?.models).toEqual([{ runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' }]);
  screen.showWorkflows([FEATURE, research, RELEASE, SPIKE]);
  expect([save.disabled, unsaved('Research')]).toEqual([true, null]);
  // Reset puts the built-in back on the server after a confirm.
  click(byText('Reset'));
  expect(dialog()?.querySelector('[role="alertdialog"]')).not.toBeNull();
  click(byText('Reset', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.change')[1]).toEqual({ op: 'reset', slug: 'research' });
  await screen.answer('global.workflows.change', { ok: true });
});
test('On failure offers Repair → Replan and Repair only to a Delivery workflow alone', () => {
  const policies = () => {
    openMenu(byLabel('On failure'));
    return all('[role="option"]').map((option) => [option.textContent, option.hasAttribute('data-disabled')]);
  };
  renderWorkflows([FEATURE, RESEARCH, RELEASE]);
  expect(policies()).toEqual([['Repair → Replan', false], ['Repair only', false], ['Pause for owner', false]]);
  act(() => void dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  click(railItem('Research'));
  expect(policies()).toEqual([['Repair → Replan', true], ['Repair only', true], ['Pause for owner', false]]);
});

/** New in the header, named in its dialog, created. */
function createWorkflow(title: string) {
  click(byText('New'));
  const name = (dialog() as HTMLElement).querySelector('input') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(name, title);
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click(byText('Create'));
}
test('with no workflow at all, the empty state still offers New, which opens the new draft on the canvas', () => {
  renderWorkflows([]);
  expect(rail().contains(byLabel('Workflow scope'))).toBe(true);
  createWorkflow('Hotfix');
  expect(shown()).toBe('HotfixCustom');
});
test('a delivery palette offers Checks, a Release palette holds no Merge, and a custom workflow is deleted and created', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH, RELEASE, SPIKE]);
  expect(all('[aria-label="Add Checks"]', rail())).toHaveLength(1);
  click(railItem('Release'));
  expect(all('[aria-label^="Add "]', rail()).map((each) => each.getAttribute('aria-label'))).toEqual(['Add AI step', 'Add Checks', 'Add Release gate']);
  expect(all('[aria-label^="Merge"]', rail())).toEqual([]);
  // Deleting a saved custom workflow removes it on the server, host-wide, and the canvas moves off it only once that ends.
  click(railItem('Spike'));
  click(byText('Delete'));
  click(byText('Delete', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.change')[0]).toEqual({ op: 'remove', slug: 'spike' });
  await screen.answer('global.workflows.change', { ok: true });
  screen.showWorkflows([FEATURE, RESEARCH, RELEASE]);
  expect(shown()).toContain('Feature');
  // New workflow: a custom draft of its own, shown and unsaved until Save.
  createWorkflow('Hotfix');
  expect(shown()).toBe('HotfixCustom');
  openMenu(byLabel('Add first step'));
  click(byText('AI step'));
  expect(byLabel('Step Agent')).not.toBeNull();
});
test('Replace model swaps a used model on the server and in an open draft, so saving the draft never puts the old model back', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH]);
  click(byLabel('Delete Review'));
  click(byText('Replace model'));
  openMenu(document.getElementById(all('label', dialog() as HTMLElement).find((label) => label.textContent === 'To')?.getAttribute('for') ?? '') as HTMLElement);
  click(all('[role="option"]').find((option) => option.textContent?.includes('Sonnet')) as HTMLElement);
  click(byText('Replace', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.replaceModel')).toEqual([{ from: { runner: 'claude', model: 'opus' }, to: { runner: 'claude', model: 'sonnet' } }]);
  await screen.answer('global.workflows.replaceModel', { updatedSlots: 2, affectedWorkflows: ['feature', 'research'] });
  expect([all('button[aria-label="Model 1: Opus"]').length, all('button[aria-label="Model 1: Sonnet"]').length, all('button[aria-label="Step Review"]').length]).toEqual([0, 1, 0]);
  expect(unsaved('Feature')).not.toBeNull();
});
test('notices are calm sentences with a count and fixes that clear them, a step needing a model opens it, and a removal can be undone', () => {
  const broken = { ...FEATURE, steps: FEATURE.steps.filter((step) => step.step_type !== 'merge') };
  const screen = renderWorkflows([broken]);
  click(byLabel('Delete Review'));
  click(byText('Undo'));
  expect(unsaved('Feature')).toBeNull();
  const sonnet = { ...broken, steps: broken.steps.map((step) => (step.step_name === 'build' ? { ...step, models: [{ runner: 'claude', model: 'sonnet' }] } : step)) };
  screen.showWorkflows([sonnet]);
  expect([all('button[aria-label="Model 1: Opus"]').length, all('button[aria-label="Model 1: Sonnet"]').length]).toEqual([0, 1]);
  const issues = banner('alert') as HTMLElement;
  expect((byText('Save') as HTMLButtonElement).disabled).toBe(true);
  click(byText('+ Add Merge step', issues));
  expect(banner('alert')).toBeNull();
  expect((byText('Save') as HTMLButtonElement).disabled).toBe(false);
  // Review and Repair have no model: one calm status, never a save error, each step a pill that opens it.
  const models = banner('status') as HTMLElement;
  click(byText('Review', models));
  act(() => void dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect([all('button').filter((each) => each.textContent?.trim() === 'Save').length, all('[aria-current]', rail()).length, document.body.textContent?.split('Unsaved').length]).toEqual([1, 1, 2]);
  click(byLabel('Delete Review'));
  expect(all('button[aria-label="Step Review"]')).toEqual([]);
  const toast = document.querySelector('[role="status"]:not(section)') as HTMLElement;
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
  click(railItem('Research'));
  // Lead adds Spike: it joins the rail and the canvas stays on what the owner is looking at.
  screen.showWorkflows([FEATURE, RESEARCH, SPIKE]);
  expect(shown()).toContain('Research');
  // Lead edits Research, which has no draft here: the canvas shows the new model in place, still saved.
  const sonnet = { ...RESEARCH, steps: RESEARCH.steps.map((step) => ({ ...step, models: [{ runner: 'claude', model: 'sonnet' }] })) };
  screen.showWorkflows([FEATURE, sonnet, SPIKE]);
  expect([all('button[aria-label="Model 1: Opus"]').length, all('button[aria-label="Model 1: Sonnet"]').length]).toEqual([0, 1]);
  expect((byText('Save') as HTMLButtonElement).disabled).toBe(true);
  // Lead removes Research: the canvas falls back to the first workflow, and Research coming back later does not take it over.
  screen.showWorkflows([FEATURE, SPIKE]);
  expect(shown()).toContain('Feature');
  screen.showWorkflows([FEATURE, sonnet, SPIKE]);
  expect(shown()).toContain('Feature');
});
test("Lead's effort change on the workflow in view reaches the open canvas and drawer live, with or without a draft cleared before", () => {
  const withEffort = (effort: string) => ({ ...FEATURE, steps: FEATURE.steps.map((step) => (step.step_name === 'build' ? { ...step, models: [{ runner: 'claude', model: 'opus', effort }] } : step)) });
  const screen = renderWorkflows([withEffort('high')]);
  const caption = () => byLabel('Model 1: Opus').parentElement?.textContent ?? '';
  const effort = () => effortTrigger().textContent;
  click(byLabel('Delete Review'));
  click(byText('Undo'));
  click(byLabel('Model 1: Opus'));
  expect([caption(), effort()]).toEqual([expect.stringContaining('High'), 'High']);
  for (const [next, shown] of [['medium', 'Medium'], ['xhigh', 'XHigh']] as const) {
    screen.showWorkflows([withEffort(next)]);
    expect([caption(), effort()]).toEqual([expect.stringContaining(shown), shown]);
  }
});
test('This Project scope subscribes to projectWorkflows, keeps drafts per scope, and an override is reset to global in one click', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH], 'p1');
  expect(rail().contains(byLabel('Workflow scope'))).toBe(true);
  const chrome = document.querySelector<HTMLElement>('[data-slot="settings-chrome-fallback"]') as HTMLElement;
  expect(chrome.contains(byText('Replace model'))).toBe(true);
  expect(screen.views('projectWorkflows')).toEqual([]);
  click(byLabel('Delete Review')); // a Global draft of Feature
  expect(unsaved('Feature')).not.toBeNull();
  chooseScope('Alpha');
  expect(screen.views('projectWorkflows')).toEqual([{ name: 'projectWorkflows', projectId: 'p1' }]);
  expect(all('[aria-label="Loading workflows"]')).toHaveLength(1); // never the Global rows meanwhile
  expect(rail().contains(byLabel('Workflow scope'))).toBe(true); // Scope remains in the rail header while loading
  screen.showProject(PROJECT_ROWS);
  // Inherited: the Global draft is not here, and saving is said to override.
  expect([unsaved('Feature'), document.body.textContent?.includes('Inherited from global. Saving creates a project override.'), (byText('Save') as HTMLButtonElement).disabled]).toEqual([null, true, true]);
  expect(all('button').filter((each) => ['Reset', 'Delete'].includes(each.textContent?.trim() ?? ''))).toEqual([]);
  click(railItem('Research'));
  const banner = document.querySelector<HTMLElement>('section[aria-label="Project override"]') as HTMLElement;
  expect(all('button').filter((each) => ['Reset', 'Delete'].includes(each.textContent?.trim() ?? ''))).toEqual([]); // its one reset is the strip's
  click(byText('Reset to global', banner));
  expect(screen.calls('global.workflows.change')).toEqual([{ op: 'reset', projectId: 'p1', slug: 'research' }]);
  await screen.answer('global.workflows.change', { ok: true });
  screen.showProject([scoped(FEATURE, 'global'), scoped(RESEARCH, 'global'), scoped(HOTFIX, 'project')]);
  expect(document.querySelector('section[aria-label="Project override"]')).toBeNull();
  // Back in Global the draft is still there, under global:feature.
  chooseScope('Global (all projects)');
  screen.showWorkflows([FEATURE, RESEARCH]);
  expect(unsaved('Feature')).not.toBeNull();
});
test('in This Project scope a save, a project-only delete and Replace model all name the project, and never touch Global', async () => {
  const screen = renderWorkflows([FEATURE, RESEARCH], 'p1');
  click(byLabel('Delete Review'));
  chooseScope('Alpha');
  screen.showProject(PROJECT_ROWS);
  click(byLabel('Delete Review')); // Feature is inherited: this draft is the project's own
  click(byText('Save'));
  const saved = screen.calls('global.workflows.change')[0] as { op: string; projectId: string; workflow: WorkflowDefinition };
  expect([saved.op, saved.projectId, saved.workflow.slug, saved.workflow.steps.some((step) => step.step_name === 'review')]).toEqual(['save', 'p1', 'feature', false]);
  await screen.answer('global.workflows.change', { ok: true });
  screen.showProject([scoped({ ...FEATURE, id: 'wf-feature-p1', steps: saved.workflow.steps }, 'project', true), scoped(OVERRIDE, 'project', true), scoped(HOTFIX, 'project')]);
  expect(document.querySelector('section[aria-label="Project override"]')).not.toBeNull();
  chooseScope('Global (all projects)');
  screen.showWorkflows([FEATURE, RESEARCH]);
  expect([unsaved('Feature') !== null, all('button[aria-label="Step Review"]').length]).toEqual([true, 0]); // the Global draft is its own
  chooseScope('Beta');
  screen.showProject([scoped(OVERRIDE, 'project', true)]);
  click(byLabel('Add Checks'));
  // Replace model counts only the overrides (Research's and Hotfix's slots, not Feature's Opus), and names the project.
  chooseScope('Alpha');
  screen.showProject(PROJECT_ROWS, 'p1'); // Alpha's view lingered: no new subscription, so not the latest sent (Beta's)
  click(byText('Replace model'));
  const models = RESEARCH.steps.filter((step) => step.models.length > 0).length;
  expect(dialog()?.textContent).toContain(`Replaces ${models * 2} slots across 2 workflows`);
  openMenu(document.getElementById(all('label', dialog() as HTMLElement).find((label) => label.textContent === 'To')?.getAttribute('for') ?? '') as HTMLElement);
  click(all('[role="option"]').find((option) => option.textContent?.includes('Sonnet')) as HTMLElement);
  click(byText('Replace', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.replaceModel')).toEqual([{ from: { runner: 'claude', model: 'opus' }, to: { runner: 'claude', model: 'sonnet' }, projectId: 'p1' }]);
  await screen.answer('global.workflows.replaceModel', { updatedSlots: models * 2, affectedWorkflows: ['research', 'hotfix'] });
  chooseScope('Beta');
  screen.showProject([scoped(OVERRIDE, 'project', true)]);
  expect(all('button[aria-label="Model 1: Opus"]')).toHaveLength(models);
  expect(unsaved('Research')).not.toBeNull();
  chooseScope('Alpha');
  screen.showProject(PROJECT_ROWS);
  click(railItem('Hotfix'));
  click(byText('Delete'));
  click(byText('Delete', dialog() as HTMLElement));
  expect(screen.calls('global.workflows.change')[1]).toEqual({ op: 'remove', projectId: 'p1', slug: 'hotfix' });
});
test('Home offers all projects and preserves independent drafts of the same workflow', () => {
  const screen = renderWorkflows([FEATURE]);
  chooseScope('Alpha');
  screen.showProject(PROJECT_ROWS);
  click(byLabel('Delete Review'));
  chooseScope('Beta');
  expect(screen.views('projectWorkflows').at(-1)).toEqual({ name: 'projectWorkflows', projectId: 'p2' });
  screen.showProject(PROJECT_ROWS);
  expect(unsaved('Feature')).toBeNull();
  click(byLabel('Delete Build'));
  chooseScope('Alpha');
  screen.showProject(PROJECT_ROWS);
  expect(all('button[aria-label="Step Review"]')).toHaveLength(0);
  expect(byLabel('Step Build')).toBeDefined();
});
test('on a phone the rail is a workflow sheet with scope and an add-step sheet, and the toolbar shows scope, title and unsaved dot', () => {
  window.matchMedia = ((query: string) => ({ matches: query === BELOW_MD, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  const screen = renderWorkflows([FEATURE, RESEARCH, RELEASE], 'p1');
  expect(document.querySelector('aside')).toBeNull();
  // Its own row: the picker pill shows scope and workflow title, and the unsaved dot once edited.
  const picker = byLabel('Workflow: Feature');
  expect(picker.textContent).toContain('Global');
  expect(picker.textContent).toContain('Feature');
  expect(picker.querySelector('[aria-label="Unsaved changes"]')).toBeNull();
  click(picker);
  expect(dialog()?.contains(byLabel('Workflow scope'))).toBe(true);
  expect(all('[role="dialog"] [role="group"][aria-label]').map((each) => each.getAttribute('aria-label'))).toEqual(['Delivery', 'Thinking', 'Release']);
  click(byText('Research', dialog() as HTMLElement));
  expect(byLabel('Workflow: Research')).not.toBeNull();
  click(byLabel('Add step'));
  click(byLabel('Add Checks'));
  expect(byLabel('Step Checks')).not.toBeNull();
  expect(byLabel('Workflow: Research').querySelector('[aria-label="Unsaved changes"]')).not.toBeNull();
  openMenu(byLabel('Workflow actions'));
  click(byText('Pause for owner'));
  click(byLabel('Workflow: Research'));
  chooseScope('Alpha');
  expect(screen.views('projectWorkflows')).toEqual([{ name: 'projectWorkflows', projectId: 'p1' }]);
});
test('initial read failure shows a retryable error EmptyState with Scope still reachable, and a failed save surfaces a floating alert toast', async () => {
  const screen = renderWorkflows([FEATURE], 'p1');
  chooseScope('Alpha');
  screen.failView('projectWorkflows', 'Engine timed out', 'p1');
  expect(rail().contains(byLabel('Workflow scope'))).toBe(true);
  expect(document.body.textContent).toContain('Couldn’t load workflows');
  expect(document.body.textContent).toContain('Something went wrong on Relay’s side.');
  const before = screen.views('projectWorkflows').length;
  click(byText('Try again'));
  expect(screen.views('projectWorkflows').length).toBe(before + 1);
  // Switch back to Global and trigger a save error toast.
  chooseScope('Global (all projects)');
  screen.showWorkflows([FEATURE]);
  click(byLabel('Delete Review'));
  click(byText('Save'));
  await screen.failCall('global.workflows.change', 'slug is locked');
  const toast = document.querySelector<HTMLElement>('div[role="alert"]');
  expect(toast?.textContent).toContain('Something went wrong on Relay’s side.');
});
test('a step renamed in the drawer keeps the drawer open on it, and Move later is undone from inside the drawer', () => {
  renderWorkflows([FEATURE]);
  const spine = () => all('button[aria-label^="Step "]').map((each) => each.getAttribute('aria-label'));
  const before = spine();
  click(byLabel('Step Build'));
  const name = document.getElementById(all('label', dialog() as HTMLElement).find((label) => label.textContent === 'Step name')?.getAttribute('for') ?? '') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(name, 'Compile');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => void name.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  expect(spine()).toEqual(before.map((each) => (each === 'Step Build' ? 'Step Compile' : each)));
  const renamed = spine();
  click(byText('Move later', dialog() as HTMLElement));
  expect(spine()).not.toEqual(renamed);
  click(byText('Undo', dialog() as HTMLElement)); // above the modal sheet, not behind it
  expect(spine()).toEqual(renamed);
  expect(dialog()).not.toBeNull();
});

const CHECKS = { checks: [{ cwd: '.', command: 'npm run lint', name: 'static' }, { cwd: '.', command: 'npm test' }], command: null, standing: 'unknown', parallel: { enabled: false, collisions: 0 } };
test('in a project, a Checks step picks from that project’s named checks and saves the picked names', async () => {
  const screen = renderWorkflows([FEATURE], 'p1');
  chooseScope('Alpha');
  screen.showProject(PROJECT_ROWS);
  click(byLabel('Add Checks'));
  click(byLabel('Step Checks'));
  click(choice('Checks to run', 'Pick checks'));
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }]);
  await screen.answer('pipeline.tests', CHECKS);
  expect(dialog()?.textContent).toContain('npm run lint');
  click(dialog()?.querySelector('[role="checkbox"]') as HTMLElement);
  // Reopened with a pick, unchecking the last one keeps the list up, without asking for the checks again.
  click(dialog()?.querySelector('button[aria-label="Close"]') as HTMLElement);
  click(byLabel('Step Checks'));
  await screen.answer('pipeline.tests', CHECKS);
  const reads = screen.calls('pipeline.tests').length;
  click(dialog()?.querySelector('[role="checkbox"]') as HTMLElement);
  expect(dialog()?.textContent).toContain('Nothing picked yet, so all checks run.');
  expect(dialog()?.textContent).toContain('npm run lint');
  click(dialog()?.querySelector('[role="checkbox"]') as HTMLElement);
  expect(screen.calls('pipeline.tests')).toHaveLength(reads);
  click(dialog()?.querySelector('button[aria-label="Close"]') as HTMLElement);
  click(byText('Save'));
  const saved = screen.calls('global.workflows.change')[0] as { workflow: WorkflowDefinition };
  expect(saved.workflow.steps.find((step) => step.step_name === 'checks')?.checkNames).toEqual(['static']);
});
