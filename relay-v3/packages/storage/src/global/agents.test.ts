import { DEFAULT_WORKFLOW_TEMPLATES, TOOL_REGISTRY } from '@relay-v3/contract';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { GLOBAL_MIGRATIONS, migrate, openGlobalStore } from '../index';
import { migratedGlobalDb, plainConnection } from './fixture';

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
  store.agents.save({ ...shipped, instructions: 'Wave it through.', tools: ['ask'] });
  store.agents.save({ name: 'Scout', role: 'Scout', instructions: 'Look around.', tools: [], knowledgePacks: [], custom: true });

  store.agents.save(store.agents.defaultFor('Reviewer')!);

  expect(store.agents.read('Reviewer')).toEqual(shipped);
  expect(store.agents.defaultFor('Scout')).toBeUndefined();
  expect(store.agents.defaultFor('constructor')).toBeUndefined();
});

test('007 carries a 006 global.db over: agents drops read_only and its CHECK while preserving every row and column', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 6));
  db.exec(`INSERT INTO agents (name, role, instructions, read_only, tools_json, knowledge_packs_json, custom, updated_at) VALUES
    ('Lead', 'lead', 'Coordinate.', 1, '[]', '["v3"]', 0, 10),
    ('Scout', 'scout', 'Explore.', 0, '["ask"]', '[]', 1, 20)`);

  expect(migrate(plainConnection(db), GLOBAL_MIGRATIONS)).toBe(1);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const columns = (db.prepare("SELECT name FROM pragma_table_info('agents')").all() as { name: string }[]).map((c) => c.name);
  expect(columns).not.toContain('read_only');
  expect(db.prepare('SELECT name, role, instructions, tools_json, knowledge_packs_json, custom, updated_at FROM agents ORDER BY name').all()).toEqual([
    { name: 'Lead', role: 'lead', instructions: 'Coordinate.', tools_json: '[]', knowledge_packs_json: '["v3"]', custom: 0, updated_at: 10 },
    { name: 'Scout', role: 'scout', instructions: 'Explore.', tools_json: '["ask"]', knowledge_packs_json: '[]', custom: 1, updated_at: 20 },
  ]);
  db.close();
});
