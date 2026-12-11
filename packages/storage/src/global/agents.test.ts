import { DEFAULT_WORKFLOW_TEMPLATES, TOOL_REGISTRY } from '@relay-v3/contract';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { openGlobalStore } from '../index';

const BUILT_IN = ['Architect', 'Coder', 'Lead', 'Researcher', 'Reviewer', 'Security', 'UIDesigner', 'Writer'];
/** The engine's own estimate of a prompt's tokens (`knowledge/prompt.ts`). */
const tokens = (text: string): number => Math.ceil(text.length / 4);
/** A snake_case word outside quotes: a tool name (a quoted one is a value, such as a verdict). */
const TOOL_WORD = /(?<!")\b[a-z]+(?:_[a-z]+)+\b(?!")/g;

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('every host opens with the 8 built-in agents, each within budget and naming only Relay tools its role is given', () => {
  const { store } = openGlobalStore(':memory:');

  expect(store.agents.list().map(({ name, custom }) => [name, custom])).toEqual(BUILT_IN.map((name) => [name, false]));
  for (const name of BUILT_IN) {
    const agent = store.agents.read(name)!;
    expect(tokens(agent.instructions), name).toBeLessThan(1_200);
    // Lead talks to the owner; every other built-in is handed tasks as a worker.
    const role = name === 'Lead' ? 'lead' : 'worker';
    for (const tool of new Set(agent.instructions.match(TOOL_WORD))) {
      expect(TOOL_REGISTRY[tool]?.audiences, `${name} names ${tool}`).toContain(role);
    }
  }
  expect(store.agents.read('Lead')!.instructions).toContain('never create or edit `.claude/`');
});

test('every checking or researching built-in ends on how to report, and UIDesigner saves its mock-up as artifact save_design takes it', () => {
  const { store } = openGlobalStore(':memory:');
  const text = (name: string): string => store.agents.read(name)!.instructions;

  for (const name of ['Architect', 'Researcher', 'Reviewer', 'Security', 'UIDesigner', 'Writer']) {
    expect(text(name), name).toMatch(/End the way your task says\.[\s\S]*your reply, or with the\s+artifact its brief asks for, even when you could not do it\.$/);
  }
  expect(text('UIDesigner')).toContain('artifact "save_design" { title, html }');
  expect(text('UIDesigner')).toContain('shadcn/ui');
  expect(text('UIDesigner')).toMatch(/:root[\s\S]*artifact "visual_qa" \{ target \}[\s\S]*preview_read[\s\S]*"browser_unavailable"/);
  // Relay's preview frame gives each mock-up its width and tint, so the page is only the design itself
  expect(text('UIDesigner')).toMatch(/pure responsive HTML[\s\S]*never draw a viewport switcher, a tint bar or a\s+fake phone frame[\s\S]*small CSS-only state toggle/);
  expect(text('Lead')).toContain("anything the owner can do in Relay's screens, you can do with a Relay tool");
});

test('no built-in names a retired coordinator tool: Lead runs research as a playbook and Coder ticks its plan with task_done', () => {
  const { store } = openGlobalStore(':memory:');

  for (const name of BUILT_IN) expect(store.agents.read(name)!.instructions, name).not.toMatch(/\b(?:workers|report_done|ask)\b(?!_)/);
  expect(store.agents.read('Lead')!.instructions).toContain('playbook: workflow "run"');
  expect(store.agents.read('Coder')!.instructions).toMatch(/ask_user[\s\S]*task_done/);
});

test('Lead charts data natively, keeps mermaid for diagrams and themes HTML previews with Relay variables', () => {
  const lead = openGlobalStore(':memory:').store.agents.read('Lead')!.instructions;

  expect(lead).toMatch(/```chart JSON block \(bar, hbar, line, area, stacked-bar, donut, stat\)/);
  expect(lead).toMatch(/```mermaid for diagrams \(flow, sequence, state\)/);
  expect(lead).toMatch(/```html only for a page or mock-up, and never hard-code\s+colours/);
  expect(lead).toContain('var(--foreground), var(--card), var(--series-1)');
});

test('every enabled built-in workflow step finds its worker among the seeded agents by role', () => {
  const { store } = openGlobalStore(':memory:');
  const roles = new Set(store.agents.list().map(({ role }) => role));

  const steps = Object.values(DEFAULT_WORKFLOW_TEMPLATES).flatMap(({ slug, steps }) => steps.map((step) => ({ slug, ...step })));
  for (const { slug, step_name, role, enabled } of steps) {
    if (role && enabled) expect(roles, `${slug}.${step_name}`).toContain(role);
  }
});

test('reopening seeds nothing again and never overwrites an owner-edited built-in', () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-agents-'));
  const path = join(dir, 'global.db');
  const first = openGlobalStore(path);
  first.store.agents.save({ ...first.store.agents.read('Coder')!, instructions: 'My own Coder.' });
  first.conn.db.close();

  const { conn, store } = openGlobalStore(path);
  expect(store.agents.seedDefaults()).toBe(0);
  expect(store.agents.read('Coder')!.instructions).toBe('My own Coder.');
  conn.db.close();
});

test('a built-in agent resets to its shipped definition; a custom agent has none', () => {
  const { store } = openGlobalStore(':memory:');
  const shipped = store.agents.read('Reviewer')!;
  store.agents.save({ ...shipped, instructions: 'Wave it through.', tools: ['verdict'] });
  store.agents.save({ name: 'Scout', role: 'Scout', instructions: 'Look around.', tools: [], custom: true });

  store.agents.save(store.agents.defaultFor('Reviewer')!);

  expect(store.agents.read('Reviewer')).toEqual(shipped);
  expect(store.agents.defaultFor('Scout')).toBeUndefined();
  expect(store.agents.defaultFor('constructor')).toBeUndefined();
});

test('an agent is saved with its name and role trimmed; a blank one, or a new name differing only in case, is refused', () => {
  const { store } = openGlobalStore(':memory:');
  const scout = { name: ' Scout ', role: ' scout\t', instructions: 'Look around.', tools: [], custom: true };

  store.agents.save(scout);
  store.agents.save({ ...scout, name: 'Scout', instructions: 'Look further.' }); // the same agent changes

  expect(store.agents.read('Scout')).toMatchObject({ name: 'Scout', role: 'scout', instructions: 'Look further.' });
  expect(() => store.agents.save({ ...scout, name: '  ' })).toThrow("An agent's name cannot be blank");
  expect(() => store.agents.save({ ...scout, role: '\n' })).toThrow("An agent's role cannot be blank");
  expect(() => store.agents.save({ ...scout, name: 'CODER' })).toThrow('There is already an agent Coder');
  expect(store.agents.all().map(({ name }) => name)).toEqual(store.agents.list().map(({ name }) => name));
});
