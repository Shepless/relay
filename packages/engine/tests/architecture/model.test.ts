import { archifyDiagramView } from '@relay-v3/contract';
import { sweepOrphanBlobs } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { mockRunner } from '../_helpers/acp';
import { testEngine } from '../_helpers/views';
import type { SpawnRunner } from '../../src/acp/session';
import { buildCallGraphIndex, formatCallChainSummary } from '../../src/architecture/archify-callgraph';
import {
  ARCHITECTURE_MAX_PROMPT_BYTES, createEngineExplainModel, type EngineExplainModelOptions,
} from '../../src/architecture/archify-model';
import { analyzeConcernFullFiles } from '../../src/architecture/archify-prompts';
import { buildArchifyWorkspace } from '../../src/architecture/archify-pure';
import { PinnedSourceReader } from '../../src/architecture/archify-source';
import { analyzeLanguage, runArchifyStaticScan } from '../../src/architecture/archify-worker';
import { freezeAreas, packets, sourceLines, splitRange } from '../../src/architecture/packet';
import { BACKGROUND_OWNER, ChatReads } from '../../src/views/chat-reads';

describe('archify-model', () => {
const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0)) await entry.remove();
});

type Update = Readonly<Record<string, unknown>>;
const said = (sessionUpdate: string, text: string): Update => ({ sessionUpdate, content: { type: 'text', text } });

/** An Architecture model over a runner in memory that answers its one prompt with `updates`, then ends it with `stopReason`. */
function model(updates: readonly Update[], stopReason = 'end_turn', onRequest: (method: string) => void = () => undefined) {
  const engine = testEngine();
  made.push(engine);
  const spawn: SpawnRunner = () => {
    const runner = mockRunner(7100, {
      notification: () => undefined,
      request: async (method) => {
        onRequest(method);
        if (method === 'session/new') return { sessionId: 'arch-thread', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        for (const update of updates) runner.peer.notify('session/update', { sessionId: 'arch-thread', update });
        return { stopReason, usage: { inputTokens: 9, outputTokens: 4 } };
      },
    });
    return runner.child;
  };
  const snapshots = () => ({
    config: { settings: { architectureModel: { runner: 'claude', model: 'opus' } } }, workflows: null, quota: { subscriptions: null },
  }) as unknown as ReturnType<EngineExplainModelOptions['snapshots']>;
  const call = createEngineExplainModel({ conn: engine.conn, blobs: engine.blobs, projectDir: engine.dir, snapshots, spawn });
  return { call, conn: engine.conn, blobs: engine.blobs };
}

test.each([
  ['streamed chunks around a thought', [said('agent_message_chunk', '{"ok":'), said('agent_thought_chunk', 'hmm'), said('agent_message_chunk', 'true}')]],
  ['a complete message replacing its chunks', [said('agent_message_chunk', '{"ok"'), said('agent_message', '{"ok":true}')]],
  ['a complete assistant message', [said('assistant_message', '{"ok":true}')]],
])('arch-reads-acp-chunks: reads %s, then closes the temporary session', async (_name, updates) => {
  const { call, conn } = model(updates);
  await expect(call('Summarize')).resolves.toEqual({ ok: true, text: '{"ok":true}' });
  expect(conn.prepare("SELECT state, ended_at IS NOT NULL AS ended FROM sessions WHERE agent_name = 'Architecture'").all())
    .toEqual([{ state: 'closed', ended: 1 }]);
  expect(conn.prepare('SELECT count(*) AS n FROM items').get()).toEqual({ n: 0 });
  expect(conn.prepare('SELECT state, input_tokens AS input FROM turns').all()).toEqual([{ state: 'done', input: 9 }]);
});

/** A model whose runner answers its prompt only when told to (or, like some runners, with `end_turn` as it is stopped). */
function slowModel(strictLease: NonNullable<EngineExplainModelOptions['strictLease']>) {
  const engine = testEngine();
  made.push(engine);
  const turn: { say?: (update: Update) => void; finish?: (() => void) | undefined } = {};
  const spawn: SpawnRunner = () => {
    const runner = mockRunner(7101, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'session/new') return { sessionId: 'arch-thread', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        turn.say = (update) => runner.peer.notify('session/update', { sessionId: 'arch-thread', update });
        return new Promise((resolve) => (turn.finish = () => resolve({ stopReason: 'end_turn' })));
      },
    });
    const kill = (): boolean => {
      const { finish } = turn;
      if (!finish) return runner.child.kill();
      turn.finish = undefined;
      finish();
      setImmediate(() => runner.child.kill());
      return true;
    };
    return { ...runner.child, kill };
  };
  const snapshots = () => ({
    config: { settings: { architectureModel: { runner: 'claude', model: 'opus' } } }, workflows: null, quota: { subscriptions: null },
  }) as unknown as ReturnType<EngineExplainModelOptions['snapshots']>;
  const call = createEngineExplainModel({ conn: engine.conn, blobs: engine.blobs, projectDir: engine.dir, snapshots, spawn, strictLease });
  return { call, turn };
}

const IDLE_MS = 120_000;
const flush = async (): Promise<void> => {
  for (let round = 0; round < 20; round += 1) await new Promise(setImmediate);
};

test.each(['keeps streaming', 'goes silent'])('arch-idle-timeout: the limit starts with the run slot and measures silence, for a turn that %s', async (how) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let grant = (): void => undefined;
    const slot = new Promise<void>((resolve) => (grant = resolve));
    const { call, turn } = slowModel(async (work) => (await slot, work()));
    const answer = call('Summarize');
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2);
    grant();
    await vi.waitFor(() => expect(turn.say).toBeDefined());
    if (how === 'goes silent') {
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      await expect(answer).resolves.toEqual({ ok: false, reason: 'timeout', message: 'Architecture AI request timed out.' });
      return;
    }
    for (const text of ['still ', 'at ', 'work']) {
      await vi.advanceTimersByTimeAsync(IDLE_MS * 0.75);
      turn.say!(said('agent_message_chunk', text));
      await flush();
    }
    turn.finish!();
    await expect(answer).resolves.toEqual({ ok: true, text: 'still at work' });
  } finally {
    vi.useRealTimers();
  }
});

const SESSIONS = "SELECT parent_session_id AS parent, state, ended_at IS NOT NULL AS ended FROM sessions WHERE agent_name = 'Architecture'";

test('arch-cleans-temp-sessions: a background turn is never listed as a chat, while it starts, runs or after', async () => {
  const during: unknown[] = [];
  const { call, conn, blobs } = model([said('agent_message_chunk', 'ok')], 'end_turn', (method) => {
    if (method === 'session/new' || method === 'session/prompt') during.push(conn.prepare(SESSIONS).all(), chats());
  });
  const chats = () => new ChatReads(conn, (hash) => blobs.read(hash)).list({ includeDone: true, archived: 'all' }).chats;
  await expect(call('Summarize')).resolves.toEqual({ ok: true, text: 'ok' });
  const hidden = [[{ parent: BACKGROUND_OWNER, state: 'open', ended: 0 }], []];
  expect(during).toEqual([...hidden, ...hidden]);
  expect(conn.prepare(SESSIONS).all()).toEqual([{ parent: BACKGROUND_OWNER, state: 'closed', ended: 1 }]);
  expect(chats()).toEqual([]);
});

test('arch-cleans-temp-sessions: a reply too long to keep inline is read whole and leaves no blob behind', async () => {
  const text = 'x'.repeat(10_000);
  const { call, conn, blobs } = model([said('agent_message_chunk', text)]);
  const stored = vi.spyOn(blobs, 'put');
  await expect(call('Summarize')).resolves.toEqual({ ok: true, text });
  expect(stored).toHaveBeenCalled();
  expect(blobs.list()).toEqual([]);
  expect(sweepOrphanBlobs(conn, blobs)).toBe(0);
});

test('arch-cleans-temp-sessions: a failed turn still closes its session and drops its transcript', async () => {
  const { call, conn } = model([said('agent_message_chunk', 'partial')], 'refusal');
  await expect(call('Summarize')).resolves.toMatchObject({ ok: false, reason: 'error' });
  expect(conn.prepare(SESSIONS).all()).toEqual([{ parent: BACKGROUND_OWNER, state: 'closed', ended: 1 }]);
  expect(conn.prepare('SELECT count(*) AS n FROM items').get()).toEqual({ n: 0 });
});
});

describe('archify-workspaces', () => {
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'relay-archify-ws-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const manifest = (name: string, rest: object = {}) => JSON.stringify({ name, type: 'module', ...rest });

const WORKSPACE = {
  'package.json': manifest('demo', { private: true, workspaces: ['packages/*'] }),
  'packages/core/package.json': manifest('@demo/core', {
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './subpath': './src/subpath.ts',
      './features/*': './dist/features/*.js',
    },
  }),
  'packages/core/src/index.ts': 'export const core = 1;\n',
  'packages/core/src/subpath.ts': 'export const sub = 2;\n',
  'packages/core/src/features/auth.ts': 'export const auth = 3;\n',
  'packages/core/src/secret.ts': 'export const secret = 4;\n',
  'packages/plain/package.json': manifest('plain', { main: 'lib/main.js' }),
  'packages/plain/lib/main.js': 'export const plain = 1;\n',
  'packages/plain/lib/extra.js': 'export const extra = 1;\n',
  'packages/web/package.json': manifest('@demo/web'),
  'packages/web/src/app.ts': [
    "import { core } from '@demo/core';",
    "import { sub } from '@demo/core/subpath';",
    "import { auth } from '@demo/core/features/auth';",
    "import { plain } from 'plain';",
    "import { extra } from 'plain/lib/extra';",
    "import { secret } from '@demo/core/secret';",
    "import React from 'react';",
    "import { z } from 'zod';",
    'export const app = [core, sub, auth, plain, extra, secret, React, z];',
    '',
  ].join('\n'),
};

test('local package imports resolve without node_modules and everything else stays external', () => {
  const root = makeRepo(WORKSPACE);
  // Building the map validates the linked facts against Archify's strict schemas and throws on any error.
  const { callIndex, graph } = analyzeLanguage(root, 'ts');

  expect(Object.fromEntries(callIndex.imports.map((row) => [row.line, row.to]))).toEqual({
    1: 'packages/core/src/index.ts',
    2: 'packages/core/src/subpath.ts',
    3: 'packages/core/src/features/auth.ts',
    4: 'packages/plain/lib/main.js',
    5: 'packages/plain/lib/extra.js',
  });
  // Lines 6 to 8: a subpath `exports` does not list, and two third-party packages.
  expect(graph).toMatchObject({ unresolved: { external: 3 } });
});

test('a local package that tsconfig paths point at a declaration file still links to its source', () => {
  const root = makeRepo({
    'package.json': manifest('demo', { private: true, workspaces: ['packages/*'] }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', paths: { '@demo/core': ['./types/core.d.ts'] } },
      include: ['packages'],
    }),
    'types/core.d.ts': 'export declare const core: number;\n',
    'packages/core/package.json': manifest('@demo/core', { exports: './src/index.ts' }),
    'packages/core/src/index.ts': 'export const core = 1;\n',
    'packages/web/package.json': manifest('@demo/web'),
    'packages/web/src/app.ts': "import { core } from '@demo/core';\nexport const app = core;\n",
  });
  // Archify counts this import as unknown, not external, and rejects facts whose counts do not add up.
  const { callIndex, graph } = analyzeLanguage(root, 'ts');

  expect(callIndex.imports.map((row) => row.to)).toEqual(['packages/core/src/index.ts']);
  expect(graph).toMatchObject({ unresolved: { external: 0, unknown: 0, outside: 0, opaque: 0 } });
});

test('a scan of a pinned commit draws arrows between packages with their counts', () => {
  const root = makeRepo(WORKSPACE);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');

  const { scan } = runArchifyStaticScan({ repoDir: root, commitSha: git('rev-parse', 'HEAD') });
  const { diagram } = buildArchifyWorkspace({
    scan, owners: [], ownersConfigured: false, decisions: new Map(), scopeId: null, focusId: null, now: 1,
  });

  archifyDiagramView.parse(diagram);
  expect(Object.fromEntries(scan.moduleGraph.modules.map((m) => [m.path, [m.fanIn, m.fanOut]]))).toMatchObject({
    'packages/web/src': [0, 3],
    'packages/core/src': [1, 0],
    'packages/core/src/features': [1, 0],
    'packages/plain': [1, 0],
  });
  expect(diagram.routes.map((route) => route.id).sort()).toEqual(['packages/web->packages/core', 'packages/web->packages/plain']);
});

/** Reviews one concern over `files`, answering each prompt by its kind, and records every prompt. */
async function reviewConcern(files: Readonly<Record<string, string>>, notes: { extract: string; fold?: string }, boxCatalog = '') {
  const names = Object.keys(files);
  const prompts: string[] = [];
  const outcome = await analyzeConcernFullFiles({
    seed: { id: 'theme:x', label: 'Payments', files: names, ownerPaths: [] },
    reader: new PinnedSourceReader({ repoDir: makeRepo(files), commitSha: null, knownFiles: new Set(names) }),
    scan: { commitSha: null, scannedAt: 1, scanMs: 1, language: 'ts', filesCount: names.length, moduleGraph: { modules: [], edges: [] }, findings: { diagnostics: [] } },
    callIndex: buildCallGraphIndex(undefined),
    boxCatalog,
    callModel: async (prompt) => {
      prompts.push(prompt);
      const note = prompt.startsWith('Condense') ? notes.fold ?? 'short' : notes.extract;
      return { ok: true, text: JSON.stringify({ notes: [note] }) };
    },
    signal: new AbortController().signal,
  });
  for (const prompt of prompts) expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(ARCHITECTURE_MAX_PROMPT_BYTES);
  const kinds = prompts.map((prompt) => prompt.split(' ')[0]);
  return { outcome, prompts, kinds };
}

const MULTIBYTE = { 'src/pay.ts': `// ${'漢'.repeat(100)}\n`.repeat(1_000) };

test('concern-prompts-stay-under-limit: multibyte files are split by bytes and every line is sent', async () => {
  const { outcome, prompts, kinds } = await reviewConcern(MULTIBYTE, { extract: 'ok' });
  expect(outcome.ok).toBe(true);
  expect(kinds.filter((kind) => kind === 'You').length).toBeGreaterThan(3);
  expect(prompts.join('\n')).toContain('\n1000: // 漢');
});

test('concern-prompts-stay-under-limit: oversized notes are folded, even one too big for a single prompt', async () => {
  const { outcome, kinds } = await reviewConcern(MULTIBYTE, { extract: '漢'.repeat(100_000) });
  expect(outcome.ok).toBe(true);
  expect(kinds).toContain('Condense');
  expect(kinds.at(-1)).toBe('Synthesize');
});

test('concern-prompts-stay-under-limit: notes that never shrink stop with an error', async () => {
  const long = 'x'.repeat(250_000);
  const { outcome, kinds } = await reviewConcern(MULTIBYTE, { extract: long, fold: long });
  expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('too long') });
  expect(kinds).not.toContain('Synthesize');
  expect(kinds.length).toBeLessThan(200);
});

test('concern-prompts-stay-under-limit: a one-part review too big to send at once is extracted, then combined', async () => {
  const { outcome, kinds } = await reviewConcern({ 'src/pay.ts': `// ${'a'.repeat(100)}\n`.repeat(600) }, { extract: 'ok' }, 'b'.repeat(150_000));
  expect(outcome.ok).toBe(true);
  expect(kinds).toEqual(['You', 'Synthesize']);
});

test('concern-prompts-stay-under-limit: a long symbol list is cut and says how many were left out', () => {
  const matchedFunctions = Array.from({ length: 5_000 }, (_, i) => ({ file: 'src/pay.ts', name: `pay${i}`, line: i + 1, endLine: i + 1 }));
  const summary = formatCallChainSummary({ seedFiles: [], chainFiles: [], hops: [], unfollowedMatches: [], matchedFunctions });
  expect(summary.split('\n')).toHaveLength(10);
  expect(summary).toContain('(+4992 more matched symbols not listed)');
});
});

describe('packet', () => {
const context = { host: [{ do: 'Global', dont: 'Skip' }], project: [{ do: 'Local', dont: 'Hide' }],
  rules: ['Use the store'], target: 'main', task: 'Check calls', windowTokens: 12400, secrets: [] };
const spans = sourceLines({ id: 's', path: 'a', startLine: 4,
  text: Array.from({ length: 129 }, () => '🌿"\\'.repeat(6)).join('\n') });
const question = { id: 'q', responsibilityId: 'job', anchorId: 'save', subject: { type: 'module' as const, id: 'a' }, required: [spans[0]!], contrary: [spans[1]!], operations: [{ id: 'op', spans }] };
const root = { areaId: 'a', rangeId: 'r', questions: [question] };

test('freezes stable alternating parents including empty groups and unmatched obligations', () => {
  const areas = freezeAreas((['prior','doc','module','module','concern','prior'] as const).map((kind,i) =>
    ({ kind, id: i === 5 ? '2' : String(i), candidateIds: i === 4 ? [] : [String(i)] })));
  expect(areas.map(a => a.id)).toEqual(['2','4','3','1','0']);
  expect(areas[0]?.candidateIds).toEqual(['2','5']);
  expect(Object.isFrozen(areas)).toBe(true);
  expect(freezeAreas([
    { kind: 'prior', id: 'old', candidateIds: ['same'] },
    { kind: 'module', id: 'home', candidateIds: ['same'] },
  ])).toEqual([{ id: 'home', candidateIds: ['same'] }]);
});

test('covers every line once with repeated seam context and exact escaped UTF-8 admission', () => {
  const pages = [...packets(root, context)];
  const seen = [];
  for (const page of pages) {
    if (!('prompt' in page)) throw new Error(page.reason);
    expect(page.bytes).toBe(Buffer.byteLength(page.prompt));
    expect(page.bytes).toBeLessThanOrEqual(1108);
    const q = page.range.questions[0]!;
    expect(q.contrary).toEqual(question.contrary);
    expect(q.required).toEqual(question.required);
    expect(page.prompt.indexOf('Global')).toBeLessThan(page.prompt.indexOf('Local'));
    expect(page.prompt).toContain(context.rules[0]);
    expect(q.operations[0]?.context).toEqual(seen.at(-1));
    seen.push(...q.operations[0]!.spans);
  }
  expect(seen).toEqual(spans);
});

test('resume strictly reduces question, operation, then span, and blocks an indivisible comparison', () => {
  const q = { ...question, operations: [...question.operations, { id: 'b', spans }] };
  const [first] = splitRange({ ...root, questions: [q, question] });
  expect(first!.questions).toEqual([q]);
  const [next] = splitRange(first!);
  expect(next!.questions).toEqual([question]);
  expect(splitRange(next!)[0]!.questions[0]!.operations[0]!.spans).toHaveLength(64);
  expect([...packets(root, { ...context, windowTokens: null })][0]?.reason).toBe('context_unknown');
  expect([...packets(root, { ...context, tokens: () => 1, rules: ['x'.repeat(262144)] })][0]?.reason).toBe('context_too_small');
  expect([...packets(root, { ...context, rules: ['password="do-not-send"'] })][0]?.reason).toBe('insufficient_evidence');
});

test('admits an exact byte fit, blocks one byte over, and charges the tokenizer when supplied', () => {
  const atom = { ...root, questions: [{ ...question, operations: [] }] };
  const [page] = packets(atom, context);
  if (!page || !('prompt' in page)) throw new Error('Expected a prompt');
  const windowTokens = Math.ceil((page.bytes + 8192) * 4 / 3);
  const exact = { ...context, windowTokens };
  expect([...packets(atom, exact)]).toEqual([page]);
  const over = { ...exact, task: context.task + '!' };
  expect([...packets(atom, over)][0]?.reason).toBe('context_too_small');
  expect([...packets(atom, { ...over, tokens: () => 1 })][0]?.reason).toBeUndefined();
});

test('admits source declarations but blocks credential literals and known values before escaping', () => {
  function packet(text: string, path = 'a.ts') {
    const required = [{ ...spans[0]!, text, path }];
    return [...packets({ ...root, questions: [{ ...question, required, operations: [] }] },
      { ...context, secrets: ['internal_value'] })][0]!;
  }
  for (const source of ['token: string\nconst password = input', "if (token === '') {", "token == 'end' || token !== 'x'",
    'this.token = options.token', 'send({ token: options.token, password })', "const token = ''", 'token => token.id',
    "const label = token ? token : 'none'", 'const url = `/login?token=${token}`',
    'headers = { authorization: `Bearer ${token}` }', "type={shown ? 'password' : 'text'}", "ask('Pairing code: ', input)",
    '// Basic credentials are optional.']) {
    expect(packet(source), source).toHaveProperty('prompt');
  }
  for (const source of ['const password = "secret"', "token: 'abc'", 'const password = internal_value',
    "this.token = 'abc'", 'const password: string = "secret"', '{"password": "secret"}', 'password := "secret"',
    'password = """secret"""', "password = '\\'secret'", 'password = 12345678', "a ?? b\ntoken = 'abc'", 'token = `abc${suffix}`', "token === '' || (token = 'abc')",
    "fetch('/login?token=abc')", "if (token === 'ghp_" + 'a'.repeat(24) + "')", "auth('Bearer abcdefgh')"]) {
    expect(packet(source).reason, source).toBe('insufficient_evidence');
  }
  for (const path of ['.env.local', 'deploy.yml', 'run.sh']) {
    expect(packet('TOKEN=hunter2', path).reason).toBe('insufficient_evidence');
    expect(packet('TOKEN=$TOKEN', path)).toHaveProperty('prompt');
  }
  for (const [path, source] of [
    ['a.ts', "const password = '$Hunter42'"], ['a.ts', 'const password = "$Hunter42"'], ['a.ts', 'const password = `$Hunter42`'],
    ['a.ts', "const password = '${Hunter42}'"], ['a.ts', "fetch('/login?token=$Hunter42')"], ['a.py', "password = '$Hunter42'"],
    ['a.go', 'password := "$Hunter42"'], ['a.php', "$password = '$Hunter42';"], ['run.sh', "PASSWORD='$Hunter42'"],
    ['run.sh', 'PASSWORD="\\$Hunter42"'], ['run.sh', 'PASSWORD=${PASSWORD:-hunter2}'], ['deploy.yml', "password: '$Hunter42'"],
    ['docker-compose.yml', 'RELAY_UPDATER_TOKEN: ${RELAY_UPDATER_TOKEN:-hunter2}'],
    ['compose.yaml', 'password: hunter2'], ['settings.yaml', 'password: ${PASSWORD:-}'],
    ['settings.yaml', 'password: "$Hunter42!"'], ['settings.yaml', 'password: $Hunter42!'],
    ['Dockerfile', 'ENV DB_PASSWORD=hunter2'], ['Dockerfile', "ENV DB_PASSWORD='$Hunter42'"], ['docker/Dockerfile.web', 'ENV DB_PASSWORD hunter2'],
    ['Dockerfile', 'ARG API_KEY=hunter2'], ['Makefile', 'TOKEN ?= hunter2'], ['.npmrc', '_authToken=hunter2'],
    ['app.properties', 'db.password=$Hunter42'], ['settings.unknown', 'password=hunter2'], ['README.md', 'DB_PASSWORD=hunter2'],
    ['README.md', 'password: hunter2'],
  ] as const) {
    expect(packet(source, path).reason, path + ' ' + source).toBe('insufficient_evidence');
  }
  for (const [path, source] of [
    ['a.ts', 'const body = `{"token":"${token}"}`'], ['a.ts', 'const password = `${user.password}`'], ['a.py', 'connect(password=password)'],
    ['a.kt', 'val token = "$token"'], ['a.php', '$password = "$input";'], ['run.sh', 'PASSWORD="$DB_PASSWORD"'],
    ['run.sh', 'curl "https://x.test/?token=$TOKEN"'], ['run.sh', 'TOKEN=$(cat token.txt)'], ['deploy.yml', "token: '${{ secrets.TOKEN }}'"],
    ['docker-compose.yml', '      RELAY_UPDATER_TOKEN: ${RELAY_UPDATER_TOKEN:-}'],
    ['deploy/compose.yaml', 'password: ${PASSWORD}'],
    ['.github/workflows/release.yml', 'GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}'],
    ['Dockerfile', 'ARG TOKEN\nENV TOKEN=${TOKEN} DB_PASSWORD="$DB_PASSWORD"'], ['Dockerfile', 'ENV DB_PASSWORD $DB_PASSWORD'],
    ['Makefile', 'TOKEN ?= $(shell cat token.txt)'], ['app.properties', 'db.password=${DB_PASSWORD}'], ['query.sql', 'SET token = excluded.token'],
    ['README.md', 'Password: at least 8 characters.'], ['prices.json', '{"cost_per_token": 1.5e-05}'],
  ] as const) {
    expect(packet(source, path), path + ' ' + source).toHaveProperty('prompt');
  }
  for (const field of ['host', 'project']) {
    const settings = { ...context, [field]: [{ do: 'Hide internal_value', dont: 'Publish' }], secrets: ['internal_value'] };
    expect([...packets(root, settings)][0]?.reason).toBe('insufficient_evidence');
  }
});

test('keeps emitting every range after an ordinary token comparison', () => {
  const lines = spans.map((span, i) => i === 3 ? { ...span, text: "if (token === '') return;" } : span);
  const pages = [...packets({ ...root, questions: [{ ...question, operations: [{ id: 'op', spans: lines }] }] }, context)];
  expect(pages.flatMap(page => {
    if (!('prompt' in page)) throw new Error(page.reason);
    return page.range.questions[0]!.operations[0]!.spans;
  })).toEqual(lines);
});
});
