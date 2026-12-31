import { importV2Setup } from '@relay-v3/storage';
import { withinBudget, writeV2Home, writeV2Packs } from '@relay-v3/storage/testing';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { plainConnection } from '../pipeline/fixture';
import { ReminderEngine } from '../pipeline/reminders';
import { assembleLeadTools } from '../tools/lead-tools';
import { composeTools } from '../tools/actions';
import { HostBridge } from '../tools/preview';
import type { ToolCaller, ToolHandler } from '../tools/server';
import { testEngine } from './fixture';
import { settingsHandlers } from './settings-handlers';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// The live v3-architecture README's head, here verified at the repository's HEAD.
const v3Architecture = (head: string): string => '---\ntitle: v3-architecture\ndescription: "Relay v3\'s locked architecture."\n'
  + `include: [relay-v3]\neveryone: true\nverified: ${head}\n---\n# v3-architecture\n\n<!-- Contents below are kept up to date by Relay -->\n\n## Contents\n`;
// The live v2 `project_state` schema, with a release recipe row as v2 keeps it.
const PROJECT_STATE = (recipe: string): string => `CREATE TABLE project_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL);
INSERT INTO project_state VALUES ('release.recipe:/home/relay/Development/relay', '{"recipe":${recipe},"from":"Lead set it","savedAt":1}', 1);`;

/**
 * A v2 home with project `p1`'s two packs (one verified at a commit the repository does not have) and release
 * recipe `recipe` (none saved when null), imported.
 */
function imported(recipe: string | null = '{"kind":"tag"}'): { v3: string; repo: string } {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const v2 = writeV2Home(root);
  const records = join(v2, 'projects', 'p1', 'records');
  writeV2Packs(join(records, 'knowledge'), {
    'v3-architecture': { 'README.md': v3Architecture(sh(repo, 'rev-parse', 'HEAD')), 'architecture.md': '# Relay v3 architecture (locked)\n' },
    'engine-notes': { 'README.md': '---\ntitle: Engine notes\ninclude: [relay-v3/packages/engine]\nverified: 0114675\n---\n# Engine notes\n' },
  });
  const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
  if (recipe !== null) store.exec(PROJECT_STATE(recipe));
  store.close();
  const v3 = join(root, 'v3');
  importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', now: () => 5000 });
  return { v3, repo };
}

const lead: ToolCaller = { role: 'lead', sessionId: 'lead', dispatchId: null };

function leadToolsOver(repo: string, engine: ReturnType<typeof testEngine>): Record<string, ToolHandler> {
  const bridge = new HostBridge((message) => { throw new Error(`no host for ${message.type}`); });
  return composeTools(assembleLeadTools({
    reminders: new ReminderEngine({ conn: engine.conn, blobs: engine.blobs, now: () => 42 }),
    architecture: { checkDeep: () => Promise.resolve(null), startAnalyzeAsync: () => { throw new Error('unused'); } },
    conn: engine.conn, blobs: engine.blobs, repoDir: repo, recordsDir: join(engine.dir, 'records'),
    post: () => false, snapshots: () => engine.session.snapshots, now: () => 42, bridge, projectId: 'p1',
    procedures: { answer: (name, input) => engine.session.answer(name, input) },
    worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
  }).handlers);
}

test('imported knowledge areas land as Living Docs', () => {
  const { v3 } = imported();
  const docs = join(v3, 'projects', 'p1', 'records', 'docs');
  expect(readdirSync(docs).sort()).toEqual(['engine-notes.md', 'v3-architecture.md']);
  expect(readFileSync(join(docs, 'v3-architecture.md'), 'utf8')).toContain('alwaysInclude: true');
  expect(readFileSync(join(docs, 'v3-architecture.md'), 'utf8')).toContain('# Relay v3 architecture (locked)');
});

/** The imported project's engine, with no local registry configured unless a test sets one. */
function importedEngine(recipe: string | null): { repo: string; engine: ReturnType<typeof testEngine>; tools: Record<string, ToolHandler> } {
  const { v3, repo } = imported(recipe);
  const engine = testEngine({}, undefined, undefined, undefined, join(v3, 'projects', 'p1'));
  cleanups.push(engine.remove);
  return { repo, engine, tools: leadToolsOver(repo, engine) };
}

/** Lead's `integration` `bind` of the deployment Area. */
const binder = (tools: Record<string, ToolHandler>) => async (args: Record<string, unknown>): Promise<unknown> => {
  const handler = tools['integration'];
  if (!handler) throw new Error('Lead has no integration tool');
  return (await handler({ action: 'bind', area: 'deployment', ...args }, lead)) as unknown;
};

const storedRecipe = (engine: ReturnType<typeof testEngine>): unknown =>
  (engine.conn.db.prepare('SELECT release_target AS target FROM project_settings').get() as { target: string | null }).target;
const NONE = { integrationKey: 'relay', mode: 'none' } as const;

test('an explicit none, imported or saved, reads as Relay\'s none and suppresses detection; only NULL detects', async () => {
  const { repo, engine, tools } = importedEngine('{"kind":"none"}');
  // The repository suggests a release command and has a version tag, but the owner said none.
  commit(repo, { 'package.json': JSON.stringify({ name: 'app', scripts: { release: 'ship' } }) });
  sh(repo, 'tag', 'v1.0.0');
  const deployment = async (): Promise<unknown> => (await settingsHandlers(engine.conn, repo, undefined, undefined, {})['integrations.bindings']({ op: 'get' })).deployment;
  expect(storedRecipe(engine)).toBe('{"kind":"none"}');
  expect(await deployment()).toEqual({ target: NONE, source: 'saved', problem: null });

  // Nothing saved: the repository's own release script is found, every read, until Lead binds the deployment.
  engine.conn.db.exec('UPDATE project_settings SET release_target = NULL');
  expect(await deployment()).toEqual({ target: { integrationKey: 'relay', mode: 'command', command: 'npm run release' }, source: 'detected', problem: null });
  expect(storedRecipe(engine)).toBeNull();
  await binder(tools)({ integrationKey: 'relay', mode: 'none' });
  expect(await deployment()).toEqual({ target: NONE, source: 'saved', problem: null });

  // A v2 project that saved no recipe stays NULL, so it is detected.
  const fresh = importedEngine(null);
  expect(storedRecipe(fresh.engine)).toBeNull();
});

test('integration bind validates a registry deployment\'s registry, image, Dockerfile and build context against the repository', async () => {
  const { repo, engine, tools } = importedEngine('{"kind":"tag"}');
  commit(repo, { 'api/Dockerfile': 'FROM node\n', 'api/index.js': '' });
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, 'ctx'));
  symlinkSync(join(outside, 'ctx'), join(repo, 'linked'));
  const bind = binder(tools);
  const registry = { integrationKey: 'local-docker', registry: 'https://localhost:5000/', image: '/team/api/' };
  const stored = (): unknown => JSON.parse((engine.conn.db.prepare("SELECT config_json AS config FROM project_integrations WHERE area = 'deployment'").get() as { config: string }).config);

  expect(await bind({ ...registry, dockerfile: 'api/Dockerfile', context: 'api' })).toMatchObject({
    deployment: { target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'team/api', dockerfile: 'api/Dockerfile', context: 'api' }, source: 'saved', problem: null },
  });
  expect(stored()).toEqual({ registry: 'localhost:5000', image: 'team/api', dockerfile: 'api/Dockerfile', context: 'api' });

  await expect(bind({ ...registry, context: 'linked' })).rejects.toThrow('build context linked is not inside the repository');
  await expect(bind({ ...registry, context: join(repo, 'api') })).rejects.toThrow('is not inside the repository');
  await expect(bind({ ...registry, context: 'api/Dockerfile' })).rejects.toThrow('has no folder api/Dockerfile');
  await expect(bind({ ...registry, context: 'missing' })).rejects.toThrow('has no folder missing');
  await expect(bind({ ...registry, dockerfile: 'api' })).rejects.toThrow('has no file api');
  await expect(bind({ ...registry, registry: 'reg.local/team' })).rejects.toThrow('host[:port]');
  await expect(bind({ ...registry, image: 'team/api:latest' })).rejects.toThrow('repository path');
  await expect(bind({ integrationKey: 'local-docker', image: 'team/api' })).rejects.toThrow('registry');
  // Nothing refused was written.
  expect(stored()).toMatchObject({ context: 'api' });
});

test('reading an imported recipe\'s bindings is a fixed few primary-key queries and touches neither the repository nor git', async () => {
  const { engine } = importedEngine('{"kind":"tag"}');
  // A repository that does not exist: any fs or git call would fail or find nothing.
  const gone = join(engine.dir, 'no-such-repository');
  const read = async (): Promise<unknown> => (await withinBudget(engine.conn.db, { maxQueries: 5 }, (db) =>
    settingsHandlers(plainConnection(db), gone, undefined, undefined, { RELAY_REGISTRY: 'localhost:5000' })['integrations.bindings']({ op: 'get' }))).deployment;
  expect(await read()).toEqual({ target: { integrationKey: 'relay', mode: 'tag' }, source: 'saved', problem: null });
  engine.conn.db.exec(`UPDATE project_settings SET release_target = '{"kind":"none"}'`);
  expect(await read()).toEqual({ target: NONE, source: 'saved', problem: null });
});
