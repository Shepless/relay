// A project set up by `importV2Setup` from a v2 home works in the engine as the preview runs it: the house rules and when
// they were imported come back through `roadmap.rules`; Lead's own tools, assembled as `main.ts` assembles them, give
// the imported rules (`house_rules`, both scopes) and packs (`knowledge_status`, `knowledge_get`), and a worker's
// prompt is assembled from what they give, in spec order.
import { importV2Setup } from '@relay-v3/storage';
import { writeV2Home, writeV2Packs } from '@relay-v3/storage/testing';
import type { EngineToServer } from '@relay-v3/contract';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { sh, tempRepo } from '../git/fixture';
import { assemblePrompt, loadPacks, matchPacks } from '../index';
import { assembleLeadTools } from '../tools/lead-tools';
import { HostBridge } from '../tools/preview';
import type { ToolCaller, ToolHandler } from '../tools/server';
import { rpc, testEngine } from './fixture';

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
const PROJECT_STATE = `CREATE TABLE project_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL);
INSERT INTO project_state VALUES ('release.recipe:/home/relay/Development/relay', '{"recipe":{"kind":"tag"},"from":"Lead set it","savedAt":1}', 1);`;

/** A v2 home with project `p1`'s rules and two packs, one verified at a commit the repository does not have, imported. */
function imported(): { v3: string; repo: string } {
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
  store.exec(PROJECT_STATE);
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

const lead: ToolCaller = { role: 'lead', readOnly: true, sessionId: 'lead', dispatchId: null };

/** Every Lead tool over the imported project, its host answering `host.appRules` from the v3 home's `rules.md` as the server does. */
function leadToolsOver(v3: string, repo: string, engine: ReturnType<typeof testEngine>): Record<string, ToolHandler> {
  const bridge: HostBridge = new HostBridge((message: EngineToServer) => {
    if (message.type !== 'host.call' || message.call.name !== 'host.appRules') throw new Error(`no host for ${message.type}`);
    const output = { content: readFileSync(join(v3, 'rules.md'), 'utf8') };
    queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: 'host.appRules', output } }));
  });
  return assembleLeadTools({
    conn: engine.conn, blobs: engine.blobs, knowledge: { dir: join(engine.dir, 'knowledge'), repoDir: repo }, recordsDir: join(engine.dir, 'records'),
    post: () => false, snapshots: () => engine.session.snapshots, now: () => 42, bridge, projectId: 'p1',
    procedures: { answer: (name, input) => engine.session.answer(name, input) },
    worktrees: { createBuild: () => Promise.reject(new Error('no copies here')), remove: () => Promise.resolve(), removeForRun: () => Promise.resolve() },
    spawn: () => { throw new Error('no runners here'); }, tools: { get server(): never { throw new Error('no tool server here'); }, url: '', mcpCommand: [] },
    onMail: () => undefined,
  }).handlers;
}

test('Lead\'s tools give the imported rules and packs, and a worker prompt is assembled from them after the imported rules, in spec order', async () => {
  const { v3, repo } = imported();
  const engine = testEngine({}, undefined, undefined, undefined, join(v3, 'projects', 'p1'));
  cleanups.push(engine.remove);
  const tools = leadToolsOver(v3, repo, engine);
  const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => (await tools[name]?.(args, lead)) as T;

  const status = await call<{ topics: { topic: string; standing: string }[]; invalid: unknown[] }>('knowledge_status', {});
  expect(status.invalid).toEqual([]);
  expect(status.topics.map(({ topic, standing }) => [topic, standing])).toEqual([['engine-notes', 'unverified'], ['v3-architecture', 'fresh']]);
  expect((await call<{ text: string }>('knowledge_get', { pack: 'v3-architecture' })).text).toContain('# Relay v3 architecture (locked)');
  const app = await call<{ content: string }>('house_rules', { scope: 'app' });
  const project = await call<{ content: string }>('house_rules', { scope: 'project' });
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
