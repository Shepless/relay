// A project set up by `importV2Setup` from a v2 home works in the engine as the preview runs it: the house rules and when
// they were imported come back through `roadmap.rules`; Lead's own tools, assembled as `main.ts` assembles them, give
// the imported rules (`project` `house_rules`, both scopes) and packs (`knowledge_read` `status` and `pack`), and a worker's
// prompt is assembled from what they give, in spec order.
import { importV2Setup } from '@relay-v3/storage';
import { withinBudget, writeV2Home, writeV2Packs } from '@relay-v3/storage/testing';
import type { EngineToServer } from '@relay-v3/contract';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { plainConnection } from '../pipeline/fixture';
import { assemblePrompt, loadPacks, matchPacks } from '../index';
import { assembleLeadTools } from '../tools/lead-tools';
import { composeTools } from '../tools/actions';
import { HostBridge } from '../tools/preview';
import type { ToolCaller, ToolHandler } from '../tools/server';
import { rpc, testEngine } from './fixture';
import { settingsHandlers } from './settings-handlers';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const APP_RULES = '# House rules\n\n- Be plain.\n';
const PROJECT_RULES = '# Rules for relay\n\n- v3 lives only in relay-v3/.\n';
// The live v3-architecture README's head, here verified at the repository's HEAD.
const v3Architecture = (head: string): string => '---\ntitle: v3-architecture\ndescription: "Relay v3\'s locked architecture."\n'
  + `include: [relay-v3]\neveryone: true\nverified: ${head}\n---\n# v3-architecture\n\n<!-- Contents below are kept up to date by Relay -->\n\n## Contents\n`;
// The live v2 `project_state` schema, with a release recipe row as v2 keeps it.
const PROJECT_STATE = (recipe: string): string => `CREATE TABLE project_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL);
INSERT INTO project_state VALUES ('release.recipe:/home/relay/Development/relay', '{"recipe":${recipe},"from":"Lead set it","savedAt":1}', 1);`;

/**
 * A v2 home with project `p1`'s rules, two packs (one verified at a commit the repository does not have) and release
 * recipe `recipe` (none saved when null), imported.
 */
function imported(recipe: string | null = '{"kind":"tag"}'): { v3: string; repo: string } {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const v2 = writeV2Home(root);
  writeFileSync(join(v2, 'rules.md'), APP_RULES);
  const records = join(v2, 'projects', 'p1', 'records');
  writeV2Packs(join(records, 'knowledge'), {
    'v3-architecture': { 'README.md': v3Architecture(sh(repo, 'rev-parse', 'HEAD')), 'architecture.md': '# Relay v3 architecture (locked)\n' },
    'engine-notes': { 'README.md': '---\ntitle: Engine notes\ninclude: [relay-v3/packages/engine]\nverified: 0114675\n---\n# Engine notes\n' },
  });
  writeFileSync(join(records, 'rules.md'), PROJECT_RULES);
  const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
  if (recipe !== null) store.exec(PROJECT_STATE(recipe));
  store.close();
  const v3 = join(root, 'v3');
  importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', repoDir: repo, now: () => 5000 });
  return { v3, repo };
}

test('roadmap.rules gives the imported house rules with when they were imported from v2, in the same answer', async () => {
  const { v3 } = imported();
  const engine = testEngine({}, undefined, undefined, undefined, join(v3, 'projects', 'p1'));
  cleanups.push(engine.remove);
  expect(await rpc(engine, 'roadmap.rules', { op: 'get' })).toEqual({ content: PROJECT_RULES, importedFromV2At: 5000 });
});

const lead: ToolCaller = { role: 'lead', sessionId: 'lead', dispatchId: null };

/** Every Lead tool over the imported project, its host answering `host.appRules` from the v3 home's `rules.md` as the server does. */
function leadToolsOver(v3: string, repo: string, engine: ReturnType<typeof testEngine>): Record<string, ToolHandler> {
  const bridge: HostBridge = new HostBridge((message: EngineToServer) => {
    if (message.type !== 'host.call' || message.call.name !== 'host.appRules') throw new Error(`no host for ${message.type}`);
    const output = { content: readFileSync(join(v3, 'rules.md'), 'utf8') };
    queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: 'host.appRules', output } }));
  });
  return composeTools(assembleLeadTools({
    conn: engine.conn, blobs: engine.blobs, knowledge: { dir: join(engine.dir, 'knowledge'), repoDir: repo }, recordsDir: join(engine.dir, 'records'),
    post: () => false, snapshots: () => engine.session.snapshots, now: () => 42, bridge, projectId: 'p1',
    procedures: { answer: (name, input) => engine.session.answer(name, input) },
    worktrees: { createBuild: () => Promise.reject(new Error('no copies here')), remove: () => Promise.resolve(), removeForRun: () => Promise.resolve() },
    spawn: () => { throw new Error('no runners here'); }, tools: { get server(): never { throw new Error('no tool server here'); }, url: '', mcpCommand: [] },
    onMail: () => undefined,
  }).handlers);
}

test('Lead\'s tools give the imported rules and packs, and a worker prompt is assembled from them after the imported rules, in spec order', async () => {
  const { v3, repo } = imported();
  const engine = testEngine({}, undefined, undefined, undefined, join(v3, 'projects', 'p1'));
  cleanups.push(engine.remove);
  const tools = leadToolsOver(v3, repo, engine);
  const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => (await tools[name]?.(args, lead)) as T;

  const status = await call<{ topics: { topic: string; standing: string }[]; invalid: unknown[] }>('knowledge_read', { action: 'status' });
  expect(status.invalid).toEqual([]);
  expect(status.topics.map(({ topic, standing }) => [topic, standing])).toEqual([['engine-notes', 'unverified'], ['v3-architecture', 'fresh']]);
  expect((await call<{ text: string }>('knowledge_read', { action: 'pack', pack: 'v3-architecture' })).text).toContain('# Relay v3 architecture (locked)');
  const app = await call<{ content: string }>('project', { action: 'house_rules', scope: 'app' });
  const project = await call<{ content: string }>('project', { action: 'house_rules', scope: 'project' });
  expect([app.content, project.content]).toEqual([APP_RULES, PROJECT_RULES]);

  const { packs } = loadPacks(join(engine.dir, 'knowledge'));
  const prompt = assemblePrompt({
    role: 'You are the Coder.', globalRules: app.content, projectRules: project.content, packs,
    matched: matchPacks(packs, { lanes: ['relay-v3/packages/engine/src/**'], role: 'coder' }), task: 'Build the slice.',
  });
  expect(prompt.included).toEqual(['engine-notes', 'v3-architecture']);
  const order = ['You are the Coder.', '- Be plain.', '- v3 lives only in relay-v3/.', '## Knowledge: engine-notes', '## Knowledge: v3-architecture', '# Task']
    .map((part) => prompt.text.indexOf(part));
  expect(order.every((at, index) => at >= 0 && (index === 0 || at > (order[index - 1] ?? -1)))).toBe(true);
});

/** The imported project's engine, with no local registry configured unless a test sets one. */
function importedEngine(recipe: string | null): { v3: string; repo: string; engine: ReturnType<typeof testEngine>; tools: Record<string, ToolHandler> } {
  const { v3, repo } = imported(recipe);
  const engine = testEngine({}, undefined, undefined, undefined, join(v3, 'projects', 'p1'));
  cleanups.push(engine.remove);
  return { v3, repo, engine, tools: leadToolsOver(v3, repo, engine) };
}

/** Lead's `recipe` `release`. */
const saver = (tools: Record<string, ToolHandler>) => async (args: Record<string, unknown>): Promise<unknown> => {
  const handler = tools['recipe'];
  if (!handler) throw new Error('Lead has no recipe tool');
  return (await handler({ action: 'release', ...args }, lead)) as unknown;
};

const storedRecipe = (engine: ReturnType<typeof testEngine>): unknown =>
  (engine.conn.db.prepare('SELECT release_target AS target FROM project_settings').get() as { target: string | null }).target;

test('an explicit none, imported or saved, is kept as {"kind":"none"} and suppresses detection; only NULL detects', async () => {
  const { repo, engine, tools } = importedEngine('{"kind":"none"}');
  // The repository suggests a release command and has a version tag, but the owner said none.
  commit(repo, { 'package.json': JSON.stringify({ name: 'app', scripts: { release: 'ship' } }) });
  sh(repo, 'tag', 'v1.0.0');
  const settings = settingsHandlers(engine.conn, repo, undefined, undefined, {});
  expect(storedRecipe(engine)).toBe('{"kind":"none"}');
  expect(await settings['release.recipe']({ op: 'get' })).toEqual({ recipe: { kind: 'none' }, source: 'saved', problem: null });

  // Nothing saved: the repository's own release script is found, every read, and saving it as `found` keeps it.
  engine.conn.db.exec('UPDATE project_settings SET release_target = NULL');
  expect(await settings['release.recipe']({ op: 'get' })).toEqual({ recipe: { kind: 'command', command: 'npm run release' }, source: 'detected', problem: null });
  expect(storedRecipe(engine)).toBeNull();
  const save = saver(tools);
  expect(await save({ how: 'found' })).toEqual({ recipe: { kind: 'command', command: 'npm run release' }, source: 'saved', problem: null });
  expect(storedRecipe(engine)).toBe('{"kind":"command","command":"npm run release"}');

  expect(await save({ how: 'none' })).toEqual({ recipe: { kind: 'none' }, source: 'saved', problem: null });
  expect(storedRecipe(engine)).toBe('{"kind":"none"}');
  expect(await settings['release.recipe']({ op: 'get' })).toEqual({ recipe: { kind: 'none' }, source: 'saved', problem: null });

  // A v2 project that saved no recipe stays NULL, so it is detected.
  const fresh = importedEngine(null);
  expect(storedRecipe(fresh.engine)).toBeNull();
});

test('recipe release validates a registry recipe\'s registry, image, Dockerfile and build context against the repository', async () => {
  const { repo, engine, tools } = importedEngine('{"kind":"tag"}');
  commit(repo, { 'api/Dockerfile': 'FROM node\n', 'api/index.js': '' });
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, 'ctx'));
  symlinkSync(join(outside, 'ctx'), join(repo, 'linked'));
  const save = saver(tools);
  const registry = { how: 'registry', registry: 'https://10.99.0.1:5000/', image: '/team/api/' };

  expect(await save({ ...registry, dockerfile: 'api/Dockerfile', context: 'api' }))
    .toEqual({ recipe: { kind: 'registry', registry: '10.99.0.1:5000', image: 'team/api', dockerfile: 'api/Dockerfile', context: 'api' }, source: 'saved', problem: null });
  expect(JSON.parse(storedRecipe(engine) as string)).toEqual({ kind: 'registry', registry: '10.99.0.1:5000', image: 'team/api', dockerfile: 'api/Dockerfile', context: 'api' });

  await expect(save({ ...registry, context: 'linked' })).rejects.toThrow('build context linked is not inside the repository');
  await expect(save({ ...registry, context: join(repo, 'api') })).rejects.toThrow('is not inside the repository');
  await expect(save({ ...registry, context: 'api/Dockerfile' })).rejects.toThrow('has no folder api/Dockerfile');
  await expect(save({ ...registry, context: 'missing' })).rejects.toThrow('has no folder missing');
  await expect(save({ ...registry, dockerfile: 'api' })).rejects.toThrow('has no file api');
  await expect(save({ ...registry, registry: 'reg.local/team' })).rejects.toThrow('host[:port]');
  await expect(save({ ...registry, image: 'team/api:latest' })).rejects.toThrow('repository path');
  await expect(save({ how: 'registry', image: 'team/api' })).rejects.toThrow('registry');
  // Nothing refused was written.
  expect(JSON.parse(storedRecipe(engine) as string)).toMatchObject({ context: 'api' });
});

test('reading a saved recipe is one primary-key query and touches neither the repository nor git', async () => {
  const { engine } = importedEngine('{"kind":"tag"}');
  // A repository that does not exist: any fs or git call would fail or find nothing.
  const gone = join(engine.dir, 'no-such-repository');
  const read = (): Promise<unknown> => withinBudget(engine.conn.db, { maxQueries: 1 }, (db) =>
    settingsHandlers(plainConnection(db), gone, undefined, undefined, { RELAY_REGISTRY: '10.99.0.1:5000' })['release.recipe']({ op: 'get' }));
  expect(await read()).toEqual({ recipe: { kind: 'tag' }, source: 'saved', problem: null });
  engine.conn.db.exec(`UPDATE project_settings SET release_target = '{"kind":"none"}'`);
  expect(await read()).toEqual({ recipe: { kind: 'none' }, source: 'saved', problem: null });
});
