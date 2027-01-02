import ts from 'typescript';
import { type Detail, INTEGRATION_CATALOG, type IntegrationModule, integrationsForArea, type Key, type Row, startSchema, type WorkResult, type WorkSourceAdapter } from '@relay-v3/contract';
import { createLocalItem, insertWorkLink, openProjectDatabase } from '@relay-v3/storage';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { idleMergeQueue, workflow, testProject } from '../_helpers/pipeline';
import { GithubActions } from '../../src/external/github-actions';
import { DEPLOYMENT_HANDLERS, ProjectIntegrationsStore } from '../../src/integrations/registry';
import { CODE_HOSTING_FACTORIES, WORK_FACTORIES, projectSources } from '../../src/integrations/sources';
import { type CoordinatorOptions, PipelineCoordinator } from '../../src/pipeline/coordinator';
import { startDigest, type StartRequest, WorkStarter } from '../../src/sources/start';
import { WorkService } from '../../src/sources/work';
import type { Snapshots } from '../../src/views/session';
import { testWorktrees } from '../_helpers/git';
import { HostBridge } from '../../src/tools/preview';

describe('github-work', () => {
const search = readFileSync(new URL('../../../contract/src/fixtures/github/issue-search.json', import.meta.url), 'utf8');

test('GitHub Work pages use origin keys and refuse foreign items and writes', async ({ onTestFinished }) => {
  const conn = openProjectDatabase(':memory:', () => 1);
  onTestFinished(() => conn.db.close());
  const reply = JSON.parse(search) as { data: { search: { nodes: { id: string; state: string }[] } } };
  const unexpected = (): never => { throw new Error('Browsing must not start work'); };
  const github = new GithubActions({
    conn, repoDir: '', recordsDir: '', projectId: 'p', now: () => 1, mainBranch: () => 'main',
    run: async (command) => ({ ok: true, stdout: command === 'git' ? 'git@github.com:cli/cli.git\n' : JSON.stringify(reply) }),
    starter: { start: unexpected, startPair: unexpected }, chats: { open: unexpected },
    kick: unexpected, fetchBranch: unexpected, pulls: unexpected,
  });
  const service = new WorkService({
    areaBinding: () => ({ integrationKey: 'github', connectionId: null, source: 'saved' }),
  }, { github: () => github.work });
  const key = { source: 'github', namespace: 'cli/cli', remoteId: 'I_kwDODKw3uc60MdXz' };
  expect(await service.list({ cursor: null, limit: 4 })).toMatchObject({
    ok: true, value: { rows: [{ key, open: true, progress: 'not_started' }, {}], next: 'Y3Vyc29yOjQ=' },
  });
  const closed = reply.data.search.nodes[3]!;
  closed.state = 'CLOSED';
  conn.transaction(() => {
    conn.db.exec(`INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES
      ('s1', 'Finished', 1, 'completed', 1, 1), ('s2', 'Running', 2, 'active', 1, 1)`);
    const attach = (remoteId: string, sliceId: string) => insertWorkLink(conn, {
      ...key, remoteId, id: sliceId, kind: 'quick', requestId: sliceId, requestDigest: '', owner: { sliceId },
    }, 1);
    attach(key.remoteId, 's1');
    attach(closed.id, 's2');
  });
  expect(await service.list({ cursor: null, limit: 4 })).toMatchObject({
    ok: true, value: { rows: [{ key, open: true, progress: 'done' }, { open: false, progress: 'in_progress' }] },
  });
  for (const foreign of [{ ...key, namespace: 'other/repo' }, { ...key, source: 'other' }]) {
    expect(await service.read(foreign)).toMatchObject({ ok: false, fault: { code: 'not_found' } });
  }
  expect(await service.edit(key, { title: 'Edit', body: '', rev: '1' })).toMatchObject({ ok: false, fault: { code: 'unsupported' } });
});
});

describe('start', () => {
const PLAN = '## Outcome\nDone.\nSimpler because: reuses a path.\n## Acceptance\n- [ ] Done (proof: tests | id: done)';
const KEY = { source: 'relay-local', namespace: '', remoteId: 'item-1' };
const slice = (key: string, deps: string[] = []) => ({ key, title: `Slice ${key}`, plan: PLAN, deps });

function subject() {
  const conn = openProjectDatabase(':memory:', () => 1);
  onTestFinished(() => conn.db.close());
  conn.transaction(() => createLocalItem(conn, { id: 'item-1', title: 'Item', body: '' }, 1));
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(), worktrees: { removeForRun: async () => undefined }, settled: async () => undefined,
    snapshots: () => ({ workflows: { workflows: [workflow('quick')], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const starter = new WorkStarter(conn, pipeline, () => null, () => 5);
  const count = (table: string): number => (conn.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { conn, pipeline, starter, count };
}

const plan = (slices: unknown[], requestId = 'r1'): StartRequest => ({ key: KEY, requestId, how: 'plan', milestoneTitle: 'Rework', slices });
const quick = (intent = 'Fix the header', requestId = 'q1'): StartRequest => ({ key: KEY, requestId, how: 'quick', intent });

test('a second press answers the same work and writes nothing', () => {
  const { starter, count } = subject();
  const first = starter.start(plan([slice('a')]));
  const writes = [count('slices'), count('milestones'), count('work_links')];
  const again = starter.start(plan([slice('a')]));
  expect(again).toEqual({ link: first.link, repeated: true });
  expect([count('slices'), count('milestones'), count('work_links')]).toEqual(writes);
  const q = starter.start(quick());
  expect(starter.start(quick()).link.id).toBe(q.link.id);
  expect(count('work_links')).toBe(2);
});

test('changed text is refused, under one request id and against what was previewed', () => {
  const { starter, count } = subject();
  const { link } = starter.start(quick());
  expect(() => starter.start({ ...quick(), previewDigest: 'stale' })).toThrow('changed since you previewed');
  expect(() => starter.start({ ...quick(), importDigest: link.requestDigest, key: { ...KEY, namespace: 'other' } })).toThrow('already used for different work');
  expect(() => starter.start(quick('Something else'))).toThrow('already used for different work');
  const shown = plan([slice('a')]);
  expect(() => starter.start({ ...shown, previewDigest: startDigest(plan([slice('b')])) })).toThrow('changed since you previewed');
  expect(() => starter.start({ ...shown, alsoInTx: () => { throw new Error('reservation failed'); } })).toThrow('reservation failed');
  expect([count('milestones'), count('work_links')]).toEqual([0, 1]);
});
});

describe('work', () => {
const ok = <T>(result: WorkResult<T>): T => {
  if (!result.ok) throw new Error(result.fault.message);
  return result.value;
};

/** A source that only lists and reads, like a tracker the owner may not edit here. */
class ReadOnlySource implements WorkSourceAdapter {
  readonly capabilities = { edit: false } as const;
  private readonly rows: Row[] = [1, 2, 3].map((n) => ({ key: { source: 'fixture', namespace: 'board', remoteId: `T-${n}` }, title: `Ticket ${n}`, open: true, progress: 'not_started', updatedAt: null }));
  async list({ cursor, limit }: { cursor: string | null; limit: number }) {
    const from = cursor === null ? 0 : Number(cursor);
    const rows = this.rows.slice(from, from + limit);
    return { ok: true, value: { rows, next: from + limit < this.rows.length ? String(from + limit) : null } } as const;
  }
  async read(key: Key): Promise<WorkResult<Detail>> {
    const row = this.rows.find((r) => r.key.remoteId === key.remoteId);
    return row ? { ok: true, value: { row, body: 'text', rev: '1' } } : { ok: false, fault: { code: 'not_found', message: 'gone' } };
  }
}

const bound = (integrationKey: string) => ({ areaBinding: () => ({ integrationKey, connectionId: null, source: 'saved' as const }) });
const unsupported = { ok: false, fault: { code: 'unsupported' } };
const brief = { title: 'Renamed', body: 'new', rev: '1' };

test('a start names the item, how to start it and a request id', () => {
  const key = { source: 'relay-local', namespace: '', remoteId: 'a' };
  expect(startSchema.safeParse({ key, how: 'quick', requestId: 'r1' }).ok).toBe(true);
  expect(startSchema.safeParse({ key, how: 'milestone', requestId: 'r1' }).ok).toBe(false);
});

test('shared-work-contract: repository scope and declared permissions guard even implemented writes', async () => {
  const key = { source: 'fixture', namespace: 'owner/repo', remoteId: '1' };
  const denied = async (): Promise<never> => { throw new Error('unexpected adapter call'); };
  const adapter = { namespace: key.namespace, list: denied, read: denied, edit: denied, create: denied };
  const service = (edit: boolean) => new WorkService(bound(key.source), { fixture: () => ({ ...adapter, capabilities: { edit } }) });
  expect(await service(false).edit(key, brief)).toMatchObject(unsupported);
  expect(await service(false).create(brief)).toMatchObject(unsupported);
  const writable = service(true);
  for (const foreign of [{ ...key, source: 'other' }, { ...key, namespace: 'owner/other' }]) {
    expect(await writable.read(foreign)).toMatchObject({ fault: { code: 'not_found' } });
    expect(await writable.edit(foreign, brief)).toMatchObject({ fault: { code: 'not_found' } });
  }
  const board = new ReadOnlySource();
  const lookup = { list: denied, read: board.read.bind(board), capabilities: { edit: true } };
  const dynamic = new WorkService(bound(key.source), { fixture: () => ({ ...lookup, edit: denied }) });
  expect(await dynamic.edit({ ...key, remoteId: 'T-1' }, brief)).toMatchObject({ fault: { code: 'not_found' } });

  const incomplete = new WorkService(bound(key.source), { fixture: () => lookup });
  expect(ok(incomplete.capabilities()).edit).toBe(false);
  expect(await incomplete.edit(key, brief)).toMatchObject(unsupported);
  expect(await incomplete.create(brief)).toMatchObject(unsupported);
});
});

describe('work-boundary', () => {
// The central policy test for the Work Source split: provider knowledge lives only in the catalog, the composition root,
// storage and the adapters, and a brand-new source plugs in by registering a factory, with no change to the core.

const PACKAGES = join(__dirname, '..', '..', '..');
const ADAPTER_IMPORTS = {
  'engine/src/sources/local-work.ts': 'engine/src/integrations/sources.ts',
  'engine/src/external/github-actions.ts': 'engine/src/integrations/sources.ts',
  'engine/src/external/github-pull-list.ts': 'engine/src/integrations/sources.ts',
  'engine/src/sources/github-work.ts': 'engine/src/external/github-actions.ts',
  'storage/src/project/local-items.ts': 'storage/src/index.ts',
};
const adapters = Object.keys(ADAPTER_IMPORTS);
const adapterNames = adapters.map((path) => basename(path, '.ts'));
const ALLOWED = new Set([
  'contract/src/integrations.ts', 'contract/src/tool-schemas.ts', 'engine/src/integrations/registry.ts',
  ...adapters, ...Object.values(ADAPTER_IMPORTS),
]);
const packagePath = (file: string) => relative(PACKAGES, file).replaceAll('\\', '/');

// Shared service names are legitimate outside Work. Guard their adapter imports instead.
const workOnly = integrationsForArea('work').filter(({ modules }) => modules.every(({ area }) => area === 'work'));

function adapterImports(file: string, code: string): string[] {
  if (!adapterNames.some((name) => code.includes(name))) return [];
  return ts.preProcessFile(code, true, true).importedFiles.flatMap(({ fileName }) => {
    const target = ts.resolveModuleName(fileName, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
    const path = target && packagePath(target.resolvedFileName);
    return path && adapters.includes(path) ? [path] : [];
  });
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'dist' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test('Work adapters stay behind the registry and engine factories cover the declared capabilities', () => {
  const imports: string[][] = [];
  const leaks: string[] = [];
  for (const file of sources(PACKAGES)) {
    const path = packagePath(file);
    if (path.startsWith('storage/src/migrations/')) continue;
    const code = readFileSync(file, 'utf8');
    for (const adapter of adapterImports(file, code)) imports.push([adapter, path]);
    if (!ALLOWED.has(path) && (/LocalWorkSource|local_items|LocalItems?\b/.test(code) || workOnly.some(({ key }) => code.includes(key)))) leaks.push(path);
  }
  expect(imports.sort()).toEqual(Object.entries(ADAPTER_IMPORTS).sort());
  expect(leaks).toEqual([]);

  const providers = (capability: IntegrationModule['direct'][number]) => INTEGRATION_CATALOG
    .filter(({ modules }) => modules.some(({ home, direct }) => home === 'engine' && direct.includes(capability)))
    .map(({ key }) => key);
  expect(providers('deploy.publish')).toEqual(Object.keys(DEPLOYMENT_HANDLERS));
  for (const capability of ['work.list', 'work.read', 'work.start'] as const) {
    expect(providers(capability)).toEqual(Object.keys(WORK_FACTORIES));
  }
  for (const capability of ['pulls.list', 'pulls.own', 'pulls.react'] as const) {
    expect(providers(capability)).toEqual(Object.keys(CODE_HOSTING_FACTORIES));
  }
  for (const capability of ['work.create', 'work.edit'] as const) {
    expect(providers(capability)).toEqual(['relay-local']);
  }
});

});

describe('pull-requests', () => {
const pullPage = readFileSync(new URL('../../../contract/src/fixtures/github/repo-pulls.json', import.meta.url), 'utf8');

test('pull requests stay connected when Work changes from local to GitHub or becomes unavailable', async ({ onTestFinished }) => {
  const conn = testProject();
  onTestFinished(() => conn.db.close());
  const store = new ProjectIntegrationsStore(conn);
  const unexpected = (): never => { throw new Error('Listing pull requests must not start work'); };
  const bridge = new HostBridge((message) => {
    if (message.type !== 'host.call' || message.call.name !== 'host.github.pulls' || message.call.input.op !== 'observe') {
      throw new Error('Expected a pull request observation');
    }
    bridge.receive({ type: 'host.answer', callId: message.callId, answer: {
      name: message.call.name, output: { op: 'observed', watching: true, owners: [] },
    } });
  });
  const { work, external } = projectSources(conn, store, {
    bridge, worktrees: testWorktrees(conn, '', ''), repoDir: '', recordsDir: '', projectId: 'p', mainBranch: () => 'trunk',
    now: () => 1, starter: { start: unexpected, startPair: unexpected }, chats: { open: unexpected }, kick: unexpected,
    run: async (command) => ({ ok: true, stdout: command === 'git' ? 'git@github.com:cli/cli.git\n' : pullPage }),
  });
  const pulls = () => external['external.items']({ op: 'pulls' });
  expect(await work.create({ title: 'Local', body: '' })).toMatchObject({
    ok: true, value: { row: { key: { source: store.areaBinding('work').integrationKey } } },
  });
  const page = await pulls();
  expect(page).toMatchObject({ op: 'pulls', total: 75 });
  conn.transaction(() => store.saveBinding({ area: 'work', integrationKey: 'github' }, 1));
  expect(work.capabilities()).toEqual({ ok: true, value: { edit: false } });
  expect(await pulls()).toEqual(page);
  conn.db.exec("UPDATE project_integrations SET integration_key = 'jira' WHERE area = 'work'");
  expect(work.capabilities()).toMatchObject({ ok: false, fault: { code: 'unsupported' } });
  expect(await pulls()).toEqual(page);
});
});
