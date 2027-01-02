import { type Brief, type Detail, INTEGRATION_CATALOG, type IntegrationModule, integrationsForArea, type Key, type Row, RPC_CATALOG, type SessionId, type SliceId, startSchema, type WorkResult, type WorkSourceAdapter } from '@relay-v3/contract';
import { createLocalItem, ExternalLinksStore, insertWorkLink, linkForOwner, linkForRequest, moveLinkToPlan, openProjectDatabase, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, onTestFinished, test } from 'vitest';
import { idleMergeQueue, workflow } from '../_helpers/pipeline';
import { efficiencyReport } from '../../src/efficiency/report';
import { GithubActions } from '../../src/external/github-actions';
import { resolveBranchContext } from '../../src/git/branch-name';
import { DEPLOYMENT_HANDLERS } from '../../src/integrations/registry';
import { CODE_HOSTING_FACTORIES, WORK_FACTORIES } from '../../src/integrations/sources';
import { type CoordinatorOptions, PipelineCoordinator } from '../../src/pipeline/coordinator';
import { type ReleaseRow, ReleaseStore } from '../../src/release/store';
import { workHandlers } from '../../src/sources/handlers';
import { LocalWorkSource } from '../../src/sources/local-work';
import { startDigest, type StartRequest, WorkStarter } from '../../src/sources/start';
import { WorkService } from '../../src/sources/work';
import type { ToolCaller } from '../../src/tools/server';
import { workTools } from '../../src/tools/work-tools';
import { inboxSource } from '../../src/views/inbox';
import { planSource, quickTasksSource } from '../../src/views/plan';
import type { Snapshots } from '../../src/views/session';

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

test('a diamond plan with an outside edge starts as one milestone, its slices, their deps and one link', () => {
  const { conn, starter, count } = subject();
  const outside = '11111111-1111-4111-8111-111111111111';
  const roadmap = new RoadmapStore(conn);
  roadmap.addMilestone({ id: '22222222-2222-4222-8222-222222222222', title: 'Earlier', position: 1 });
  roadmap.addPlannedSlices('22222222-2222-4222-8222-222222222222', [{ id: outside, title: 'Earlier', plan: PLAN, kind: null, workflow: null }]);
  const { link, repeated } = starter.start(plan([slice('a', [outside]), slice('b', ['a']), slice('c', ['a']), slice('d', ['b', 'c'])]));
  expect(repeated).toBe(false);
  expect(link).toMatchObject({ kind: 'plan', remoteId: 'item-1', sliceId: null, sessionId: null });
  expect(count('slices')).toBe(5);
  expect(count('slice_dependencies')).toBe(5);
  expect(conn.prepare('SELECT count(*) AS n FROM slices WHERE milestone_id = ?').get(link.milestoneId)).toEqual({ n: 4 });
  // the plan view carries the item's key on the started plan only, so its badge leads back to the item
  const shown = planSource(conn).load().milestones;
  expect(shown.map((each) => each.ticket)).toEqual([undefined, KEY]);
});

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

test.each([
  ['a dependency cycle', plan([slice('a', ['b']), slice('b', ['a'])])],
  ['a dependency on a slice that does not exist', plan([slice('a', ['00000000-0000-4000-8000-000000000000'])])],
])('%s writes no milestone, slices or link', (_, request) => {
  const { starter, count } = subject();
  expect(() => starter.start(request)).toThrow();
  expect([count('milestones'), count('slices'), count('work_links')]).toEqual([0, 0, 0]);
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

test('promoting a linked quick task moves its link onto the new milestone, keeping its origin, and the views follow the link', async () => {
  const { conn, pipeline, starter } = subject();
  const [plans, quicks] = [planSource(conn), quickTasksSource(conn)];
  const emptyPlan = plans.load();
  const { link } = starter.start(quick());
  const sliceId = link.sliceId as SliceId;
  const linkChanged = new Map([['work_links', new Set([link.id])]]);
  const listed = quicks.update(quicks.load(), linkChanged);
  expect(listed.tasks.map((task) => task.ticket)).toEqual([KEY]);
  await pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId, unqueue: true });
  const { revision } = conn.prepare('SELECT revision FROM slices WHERE id = ?').get(sliceId) as { revision: number };
  const { milestoneId } = await pipeline.handlers['roadmap.promote']({ sliceId, revision });
  expect(linkForRequest(conn, 'q1')).toMatchObject({ id: link.id, kind: 'plan', sliceId: null, milestoneId, remoteId: 'item-1', requestDigest: link.requestDigest });
  // the link's own change re-reads the plan it now belongs to and the quick list it left
  expect(plans.update(emptyPlan, linkChanged).milestones).toMatchObject([{ milestoneId, ticket: KEY }]);
  expect(quicks.update(listed, linkChanged).tasks).toEqual([]);
});

test('the work procedures browse, read, edit, start and answer every source refusal as a fault', async () => {
  const { conn, pipeline } = subject();
  const local = new LocalWorkSource(conn, () => 5);
  const readOnly: WorkSourceAdapter = { capabilities: { edit: false }, list: (input) => local.list(input), read: (key) => local.read(key) };
  const bound = (integrationKey: string) => ({ areaBinding: () => ({ integrationKey, connectionId: null, source: 'saved' as const }) });
  const factories = { local: () => local, readOnly: () => readOnly };
  const paired: string[] = [];
  const pairing = { start: async (sessionId: string) => { paired.push(sessionId); return undefined as never; } };
  const starter = new WorkStarter(conn, pipeline, () => null, () => 5, pairing);
  const handlers = (key: string) => workHandlers(new WorkService(bound(key), factories), starter);
  const { 'work.get': get, 'work.act': act } = handlers('local');
  const getOut = async (input: Parameters<typeof get>[0], h = get) => RPC_CATALOG['work.get'].output.parse(await h(input));
  const actOut = async (input: Parameters<typeof act>[0], h = act) => RPC_CATALOG['work.act'].output.parse(await h(input));

  const made = await actOut({ op: 'create', title: 'Second', body: 'Why' });
  if (made.op !== 'saved') throw new Error('not saved');
  const first = await getOut({ op: 'list', limit: 1 });
  expect(first).toMatchObject({ op: 'list', canEdit: true, rows: [{}] });
  if (first.op !== 'list' || first.next === null) throw new Error('no second page');
  expect(await getOut({ op: 'list', cursor: first.next })).toMatchObject({ rows: [{}], next: null });
  expect(await getOut({ op: 'read', key: KEY })).toMatchObject({ op: 'read', detail: { row: { title: 'Item' }, rev: '1' } });
  expect(await actOut({ op: 'edit', key: KEY, title: 'Renamed', body: '', rev: '1' })).toMatchObject({ op: 'saved', detail: { row: { title: 'Renamed' } } });
  expect(await actOut({ op: 'edit', key: KEY, title: 'Stale', body: '', rev: '1' })).toMatchObject({ op: 'fault', fault: { code: 'conflict' } });

  const ro = handlers('readOnly');
  expect(await getOut({ op: 'list' }, ro['work.get'])).toMatchObject({ op: 'list', canEdit: false });
  expect(await actOut({ op: 'create', title: 'x' }, ro['work.act'])).toMatchObject({ op: 'fault', fault: { code: 'unsupported' } });
  expect(await getOut({ op: 'list' }, handlers('unbound')['work.get'])).toMatchObject({ op: 'fault', fault: { code: 'unsupported' } });

  const missing = { ...KEY, remoteId: 'gone' };
  expect(await actOut({ op: 'quick', key: missing, requestId: 'q-missing', intent: 'Fix it' })).toMatchObject({ op: 'fault', fault: { code: 'not_found' } });
  expect(await actOut({ op: 'quick', key: KEY, requestId: 'q1', intent: 'Fix it' })).toMatchObject({ op: 'started', started: { kind: 'quick', repeated: false } });
  expect(await actOut({ op: 'plan', key: made.detail.row.key, requestId: 'p1', milestoneTitle: 'Rework', slices: [slice('a')] }))
    .toMatchObject({ op: 'started', started: { kind: 'plan', sliceId: null, repeated: false } });
  await expect(act({ op: 'quick', key: KEY, requestId: 'q2', intent: 'Fix it', previewDigest: 'stale' })).rejects.toThrow('changed since you previewed');
  await expect(act({ op: 'pair', key: KEY, requestId: 'pair1', sessionId: '33333333-3333-4333-8333-333333333333' as SessionId, previewDigest: 'stale' })).rejects.toThrow('changed since you previewed');
  expect(paired).toEqual([]);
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

function localConn(): SqlConnection {
  const conn = openProjectDatabase(':memory:');
  onTestFinished(() => conn.db.close());
  conn.transaction(() => {
    for (const [n, id] of ['a', 'b', 'c'].entries()) createLocalItem(conn, { id, title: `Item ${id}`, body: 'text' }, n + 1);
  });
  return conn;
}

const writes = (conn: SqlConnection): number => (conn.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

const bound = (integrationKey: string) => ({ areaBinding: () => ({ integrationKey, connectionId: null, source: 'saved' as const }) });
const unsupported = { ok: false, fault: { code: 'unsupported' } };
const brief = { title: 'Renamed', body: 'new', rev: '1' };

test.each([
  { name: 'Relay Local', editable: true, key: { source: 'relay-local', namespace: '', remoteId: 'a' } },
  { name: 'read-only source', editable: false, key: { source: 'fixture', namespace: 'board', remoteId: 'T-1' } },
])('$name: lists in pages, reads, gates edit by capability, and browsing writes nothing', async ({ editable, key }) => {
  const conn = editable ? localConn() : undefined;
  const adapter = conn ? new LocalWorkSource(conn, () => 100) : new ReadOnlySource();
  const service = new WorkService(bound(key.source), { [key.source]: () => adapter });
  const before = conn && writes(conn);

  const first = ok(await service.list({ cursor: null, limit: 2 }));
  expect(first.rows).toHaveLength(2);
  expect(first.next).not.toBeNull();
  const second = ok(await service.list({ cursor: first.next, limit: 2 }));
  expect(second.rows).toHaveLength(1);
  expect(second.next).toBeNull();
  expect(ok(await service.read(key))).toMatchObject({ row: { key }, body: 'text' });
  expect(await service.read({ ...key, remoteId: 'missing' })).toMatchObject({ ok: false, fault: { code: 'not_found' } });
  for (const foreign of [{ ...key, source: 'other' }, { ...key, namespace: 'other' }]) {
    expect(await service.read(foreign)).toMatchObject({ ok: false, fault: { code: 'not_found' } });
  }
  expect(conn && writes(conn)).toBe(before);

  expect(ok(service.capabilities())).toEqual({ edit: editable });
  const edited = await service.edit(key, brief);
  if (editable) expect(ok(edited)).toMatchObject({ row: { title: 'Renamed' }, body: 'new', rev: '2' });
  else expect(edited).toMatchObject(unsupported);
});

test('Local refuses a stale edit and derives progress only from attached work', async () => {
  const conn = localConn();
  const source = new LocalWorkSource(conn, () => 100);
  const key = (remoteId: string): Key => ({ source: 'relay-local', namespace: '', remoteId });
  expect(await source.edit(key('a'), { title: 'x', body: '', rev: '9' })).toMatchObject({ ok: false, fault: { code: 'conflict' } });
  const before = writes(conn);
  for (const foreign of [{ ...key('a'), source: 'fixture' }, { ...key('a'), namespace: 'board' }]) {
    expect(await source.edit(foreign, { title: 'x', body: '', rev: '1' })).toMatchObject({ ok: false, fault: { code: 'not_found' } });
  }
  expect(writes(conn)).toBe(before);

  conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('s1', 'm', 'Q', 1, 'active', 1, 1), ('s2', 'm', 'R', 2, 'released', 1, 1)`);
  const link = (id: string, item: string, sliceId: string) =>
    conn.db.prepare("INSERT INTO work_links (id, kind, source, namespace, remote_id, request_id, request_digest, slice_id, created_at) VALUES (?, 'quick', 'relay-local', '', ?, ?, '', ?, 1)").run(id, item, id, sliceId);
  link('l1', 'a', 's1');
  link('l2', 'b', 's2');
  const rows = ok(await source.list({ cursor: null, limit: 10 })).rows;
  expect(rows.map((r) => r.progress)).toEqual(['in_progress', 'done', 'not_started']);
  expect(ok(await source.read(key('a'))).row.progress).toBe('in_progress');
});

test('a start names the item, how to start it and a request id', () => {
  const key = { source: 'relay-local', namespace: '', remoteId: 'a' };
  expect(startSchema.safeParse({ key, how: 'quick', requestId: 'r1' }).ok).toBe(true);
  expect(startSchema.safeParse({ key, how: 'milestone', requestId: 'r1' }).ok).toBe(false);
});

test('an item created through the service is listed and readable; a read-only backlog refuses to create', async () => {
  const conn = localConn();
  const service = new WorkService(bound('relay-local'), { 'relay-local': () => new LocalWorkSource(conn, () => 50) });
  const made = ok(await service.create({ title: 'New idea', body: 'Why' }));
  expect(made.row).toMatchObject({ title: 'New idea', open: true, progress: 'not_started' });
  expect(ok(await service.read(made.row.key)).body).toBe('Why');
  const readOnly = new WorkService(bound('fixture'), { fixture: () => new ReadOnlySource() });
  expect(await readOnly.create(brief)).toMatchObject(unsupported);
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

test('unavailable sources return wire-safe faults for every operation', async () => {
  const key = { source: 'constructor', namespace: '', remoteId: '1' };
  const service = new WorkService(bound(key.source), {});
  const results = [service.capabilities(), await service.list({ cursor: null, limit: 1 }), await service.read(key),
    await service.edit(key, brief), await service.create(brief)];
  for (const result of results) expect(result).toMatchObject(unsupported);
  const problem = 'The saved source is unavailable.';
  const unavailable = new WorkService({ areaBinding: () => ({ ...bound('fixture').areaBinding(), problem }) }, { fixture: () => new ReadOnlySource() });
  const result = await unavailable.read(key);
  expect(result).toEqual({ ok: false, fault: { code: 'unsupported', message: problem } });
  if (result.ok) throw new Error('expected a fault');
  for (const rpc of ['work.get', 'work.act', 'external.items'] as const) {
    for (const fault of [result.fault, { code: 'rate_limited', message: 'Try later' }]) {
      expect(RPC_CATALOG[rpc].output.parse({ op: 'fault', fault })).toEqual({ op: 'fault', fault });
    }
  }
});
});

describe('work-continuity', () => {
// Work started from a backlog item and work started directly are the same to delivery: a work link adds a badge and
// nothing else, so releases, Efficiency and the Inbox read identically with and without it, under every delivery mode.

/** Per mode, the columns that make a finished slice ready to ship, and those that keep one back (unmerged PR, unlanded branch). */
const MODES = {
  direct: { ready: '', waiting: null },
  pull_request: { ready: "pr_state = 'merged'", waiting: "pr_state = 'open'" },
  milestone_branch: { ready: "landed_branch = 'main', on_own_branch = 0", waiting: "landed_branch = 'feature', on_own_branch = 1" },
} as const;
type Mode = keyof typeof MODES;

const PAIRED = 'pairing-chat';

function database() {
  const dir = mkdtempSync(join(tmpdir(), 'work-continuity-'));
  const conn = openProjectDatabase(join(dir, 'project.db'));
  onTestFinished(() => {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return conn;
}

/**
 * A finished plan (milestone `plan`, slice `p1`), a standalone quick task, a milestone holding a held slice and (where the
 * mode can keep one back) a finished slice not yet ready, and a pairing chat with an unread reply. Every slice has a run
 * and a finished step. `linked` links the plan, the quick task, the held slice and the pairing chat to backlog items.
 */
function project(mode: Mode, linked: boolean): SqlConnection {
  const conn = database();
  const { ready, waiting } = MODES[mode];
  const slices = ['p1', 'quick', 'held', 'waiting'];
  conn.db.exec(`
    UPDATE project_settings SET target_branch = 'main', delivery_mode = '${mode}' WHERE id = 1;
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('plan', 'Plan', 1, 1, 1), ('m', 'M', 2, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES
      ('p1', 'plan', 'Planned', 1, 'completed', 1, 5), ('quick', NULL, 'Quick', 1, 'completed', 1, 5),
      ('held', 'm', 'Held', 1, 'active', 1, 6), ('waiting', 'm', 'Waiting', 2, 'completed', 1, 5);
    ${ready ? `UPDATE slices SET ${ready} WHERE id IN ('p1', 'quick');` : ''}
    ${waiting ? `UPDATE slices SET ${waiting} WHERE id = 'waiting';` : ''}
    UPDATE slices SET hold_code = 'needs_decision', hold_message = 'Pick one', hold_since = 8 WHERE id = 'held';
    INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at, last_notify_ordinal, last_urgent_ordinal, last_reply_preview)
      VALUES ('${PAIRED}', 'Pair', 'claude', 'Fix the sidebar', 'idle', 1, 50, 3, 3, 'Which colour?');
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('${PAIRED}', 1);
    INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('ship', 'Release', '[]', 'active', 1, 1);`);
  slices.forEach((sliceId, n) => {
    conn.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, 'Build', '[]', 'completed', 1, 1)").run(`r-${sliceId}`, sliceId);
    conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, slice_kind, runner_kind, model_id, outcome, required_repair, telemetry_quality, cost_usd, active_ms, wait_ms, held_ms, state, created_at, updated_at, ended_at)
      VALUES (?, ?, 'build', 'agent', 1, 'feature', 'delivery', 'feature', 'claude', 'opus', 'succeeded', 0, 'full', ?, 1000, 10, 0, 'done', 10, 10, 20)`).run(`d-${sliceId}`, `r-${sliceId}`, n + 1);
  });
  if (linked) {
    const owners = [['plan', { milestoneId: 'plan' }], ['quick', { sliceId: 'quick' }], ['quick', { sliceId: 'held' }], ['pair', { sessionId: PAIRED }]] as const;
    conn.transaction(() => owners.forEach(([kind, owner], n) => insertWorkLink(conn, { id: `l${n}`, kind, source: 'relay-local', namespace: '', remoteId: `item-${n}`, requestId: `q${n}`, requestDigest: '', owner }, 1)));
  }
  return conn;
}

/** Cuts a train, reads the Inbox, ships the train, then reads every slice's state and the Efficiency report over it all. */
function outcomes(conn: SqlConnection) {
  const store = new ReleaseStore(conn);
  const releaseId = conn.transaction(() => store.cutTrain('main', 'Train', 30));
  if (releaseId === null) throw new Error('nothing was ready to release');
  const members = conn.prepare('SELECT id FROM slices WHERE release_id = ? ORDER BY id').all(releaseId);
  const inbox = inboxSource(conn, () => 1000).load();
  const finished = conn.transaction(() => store.release(store.load(releaseId) as ReleaseRow, 'ship', 40));
  const states = conn.prepare('SELECT id, state FROM slices ORDER BY id').all();
  const efficiency = efficiencyReport(conn, () => 1000, { since: 0, until: 1000 });
  // The release id is random per cut; everything else must match exactly.
  return JSON.parse(JSON.stringify({ members, inbox, finished, states, efficiency }).replaceAll(releaseId, 'RELEASE')) as unknown;
}

test.each(Object.keys(MODES) as Mode[])('%s delivery: releases, Efficiency and the Inbox are identical with and without work links', (mode) => {
  const unlinked = outcomes(project(mode, false));
  // ready slices ship, the unready one (where the mode can hold one back) waits, and only the plan's milestone is finished
  expect(unlinked).toMatchObject({
    members: [{ id: 'p1' }, { id: 'quick' }, ...(MODES[mode].waiting ? [] : [{ id: 'waiting' }])],
    finished: ['plan'],
    efficiency: { releases: [{ releaseId: 'RELEASE', state: 'released' }] },
  });
  const { inbox, efficiency } = unlinked as { inbox: { items: { entityId: string }[] }; efficiency: { spend: unknown } };
  expect(inbox.items.map((item) => item.entityId)).toEqual(expect.arrayContaining(['held', PAIRED]));
  expect(efficiency.spend).toBeTruthy();
  expect(outcomes(project(mode, true))).toEqual(unlinked);
});

test('promotion moves only live execution to the plan and keeps the snapshot and ticket key on the task', () => {
  const conn = database();
  const now = () => 5;
  const links = new ExternalLinksStore(conn, now);
  const roadmap = new RoadmapStore(conn, now);
  conn.db.exec("INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('q', 'Fix', 1, 'planned', 1, 1)");
  const owner = { sliceId: 'q' };
  const key = { source: 'github', namespace: 'cli/cli', remoteId: 'node-id' };
  conn.transaction(() => {
    for (const id of ['old', 'live']) {
      insertWorkLink(conn, { ...key, id, owner, kind: 'quick', requestId: id, requestDigest: id }, 1);
    }
    conn.prepare("UPDATE work_links SET ended_at = 2 WHERE id = 'old'").run();
  });
  links.insert({
    id: 'snapshot', ...owner, provider: 'github', scopeId: key.namespace, kind: 'issue', remoteId: key.remoteId,
    externalKey: '#42', url: 'https://github.com/cli/cli/issues/42', titleCache: 'Fix', recordPath: 'reports/external_issue.md',
  });
  roadmap.promoteQuickTask('q', 1, { id: 'plan', title: 'Plan', ...roadmap.nextMilestone() }, () => moveLinkToPlan(conn, 'q', 'plan'));
  expect(linkForRequest(conn, 'old')).toMatchObject({ sliceId: 'q', endedAt: 2 });
  expect(linkForOwner(conn, owner)).toBeUndefined();
  expect(linkForOwner(conn, { milestoneId: 'plan' })).toMatchObject({ ...key, requestId: 'live', kind: 'plan' });
  expect(links.byRecordPath('reports/external_issue.md')).toMatchObject({ sliceId: 'q', milestoneId: null });
  expect(resolveBranchContext(conn, owner)).toMatchObject({ ticketKey: 'gh-42', epicKey: 'gh-42' });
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

const KEY: Key = { source: 'fourth', namespace: 'board', remoteId: 'F-1' };

/** A fourth source written only against the contract, keeping its one item in memory. */
class FixtureSource implements WorkSourceAdapter {
  readonly capabilities = { edit: true } as const;
  private detail: Detail = { row: { key: KEY, title: 'First', open: true, progress: 'not_started', updatedAt: null }, body: 'text', rev: '1' };
  async list() {
    return { ok: true, value: { rows: [this.detail.row], next: null } } as const;
  }
  async read(key: Key): Promise<WorkResult<Detail>> {
    return key.remoteId === KEY.remoteId ? { ok: true, value: this.detail } : { ok: false, fault: { code: 'not_found', message: 'gone' } };
  }
  async edit(_key: Key, brief: Brief): Promise<WorkResult<Detail>> {
    this.detail = { row: { ...this.detail.row, title: brief.title }, body: brief.body, rev: String(Number(brief.rev) + 1) };
    return { ok: true, value: this.detail };
  }
}

test('a fourth source works end to end through the unchanged procedures, Lead tool, starter and views once it is registered', async ({ onTestFinished }) => {
  const conn = openProjectDatabase(':memory:', () => 1);
  onTestFinished(() => conn.db.close());
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(), worktrees: { removeForRun: async () => undefined }, settled: async () => undefined,
    snapshots: () => ({ workflows: { workflows: [workflow('quick')], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const fourth = new FixtureSource();
  const binding = { areaBinding: () => ({ integrationKey: 'fourth', connectionId: null, source: 'saved' as const }) };
  const handlers = workHandlers(new WorkService(binding, { fourth: () => fourth }), new WorkStarter(conn, pipeline, () => null, () => 5));
  const lead = workTools(handlers).work as Record<string, (args: Record<string, unknown>, caller: ToolCaller) => unknown>;
  const get = async (args: Record<string, unknown>) => RPC_CATALOG['work.get'].output.parse(await lead[String(args.action)]!(args, undefined as never));
  const act = async (args: Record<string, unknown>) => RPC_CATALOG['work.act'].output.parse(await lead[String(args.action)]!(args, undefined as never));

  expect(await get({ action: 'list' })).toMatchObject({ op: 'list', canEdit: true, rows: [{ key: KEY }], next: null });
  expect(await act({ action: 'edit', ...KEY, title: 'Renamed', body: 'new', rev: '1' })).toMatchObject({ op: 'saved', detail: { rev: '2' } });
  // the one registered instance keeps the edit, so a later read sees it
  expect(await get({ action: 'read', ...KEY })).toMatchObject({ op: 'read', detail: { row: { title: 'Renamed' }, body: 'new', rev: '2' } });

  const plan = '## Outcome\nDone.\nSimpler because: reuses a path.\n## Acceptance\n- [ ] Done (proof: tests | id: done)';
  expect(await act({ action: 'quick', ...KEY, requestId: 'q1', intent: 'Fix it' })).toMatchObject({ op: 'started', started: { kind: 'quick', repeated: false } });
  expect(await act({ action: 'plan', ...KEY, requestId: 'p1', milestoneTitle: 'Rework', slices: [{ key: 'a', title: 'A', plan, deps: [] }] }))
    .toMatchObject({ op: 'started', started: { kind: 'plan', repeated: false } });
  expect(planSource(conn).load().milestones.map((milestone) => milestone.ticket)).toEqual([KEY]);
  expect(quickTasksSource(conn).load().tasks.map((task) => task.ticket)).toEqual([KEY]);

  const unbound = workHandlers(new WorkService(binding, {}), new WorkStarter(conn, pipeline, () => null));
  expect(await unbound['work.get']({ op: 'list' })).toMatchObject({ op: 'fault', fault: { code: 'unsupported' } });
});
});
