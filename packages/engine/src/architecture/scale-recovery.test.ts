import {
  architectureAuditReadInput,
  architectureAuditReadOutput,
  RPC_CATALOG,
  type ArchitectureAuditReadInput,
  type ArchitectureAuditWriteInput,
  type AuditLayer,
  type AuditModule,
} from '@relay-v3/contract';
import { BlobStore, ItemPayloads, openProjectDatabase } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { SessionRecords } from '../acp/records';
import { sessionRuntimeRoot } from '../acp/runtime-dir';
import { commit } from '../git/fixture';
import { knownWindow } from '../pipeline/assembled.fixture';
import { subscription } from '../routing/fixture';
import { composeTools } from '../tools/actions';
import { approvalTools, executeApproval } from '../tools/approval-tools';
import { settleQuestions } from '../tools/lead-tools';
import { HostBridge } from '../tools/preview';
import type { ToolCaller } from '../tools/server';
import { LEAD_CHAT, seedPrimaryLead } from '../views/fixture';
import { AuditStore } from './audit-store';
import { architectureHandlers, type ArchitectureServiceOptions } from './service';
import { auditBench, careful, owner, reviewing, type Asked } from './service.fixture';

const { cleanups, fixture } = auditBench();

const hex = (n: number) => n.toString(16).padStart(64, '0');
const EMPTY_PAGE = <T>(...items: T[]) => ({ items, total: items.length, nextCursor: null });
const EMPTY_OVERLAY = { issueCount: 0, issueIds: EMPTY_PAGE<string>(), boundaryBreakCount: 0, pureViolationCount: 0 };
const LAYERS: AuditLayer[] = (['interface', 'core', 'data', 'external', 'unknown'] as const).map((id, order) => ({
  id,
  label: ['UI / Interface', 'Logic / Core', 'Storage / Data', 'Infrastructure / External', 'Unclassified'][order]!,
  order,
  moduleCount: order === 1 ? 37 : 0,
}));
const SUMMARY = { layers: LAYERS, moduleCount: 37, edgeCount: 0, concernCount: 0, rootId: null };
const LEAD: ToolCaller = { role: 'lead', sessionId: LEAD_CHAT, dispatchId: null };

const makeModule = (index: number): AuditModule => ({
  id: hex(index),
  order: index,
  parentId: null,
  kind: 'folder',
  label: `Area ${index}`,
  role: 'Owns one area',
  roleSource: 'path',
  layerId: 'core',
  ownerIds: EMPTY_PAGE<string>(),
  paths: EMPTY_PAGE<string>(),
  fileCount: 1,
  childCount: 0,
  uncovered: true,
  overlap: false,
  missingPath: false,
  coverage: { knownSyntax: 1, generic: 0, unread: 0, unresolved: 0 },
  overlay: EMPTY_OVERLAY,
});

/** A published map with 37 areas, for the reads and approvals that need no review. */
function seedMap(store: AuditStore, runId: string) {
  store.begin(runId, 'digest-1');
  for (let i = 1; i <= 37; i++) store.stage(runId, [{ family: 'module', value: makeModule(i) }], i);
  store.publish(runId, 'digest-1', SUMMARY);
}

const two = (n: number) => String(n).padStart(2, '0');
const SHARED = 'vault.keep';
/** Twenty folders that nobody owns. All of them decide one operation, and each neighbouring pair decides another. */
const SCALE_FILES: Record<string, string> = {
  'core/ledger.ts': 'export function total() { return 1; }\n',
  ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`area-${two(i + 1)}/keep.ts`,
    `import { total } from "../core/ledger";\nimport * as vault from "vault";\ntotal();\nvault.keep("area ${i + 1}");\n`])),
  ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i + 1, i + 2].map(area => [`area-${two(area)}/write-${two(i + 1)}.ts`,
    `import * as vault from "vault";\nvault.write${two(i + 1)}("area ${area}");\n`])).flat()),
};
/** One issue for each folder without an owner, and two for each operation they decide differently. */
const ISSUES = 20 + 2 * 17;

/** Approves one job, so every other folder is known to have no owner. */
function approveLedger({ conn, pin }: { conn: ReturnType<typeof openProjectDatabase>; pin: string }) {
  conn.db.exec(`UPDATE project_settings SET owners_configured = 1, owners_rev = 1, owners_base = '${pin}';
    INSERT INTO code_owners (position, id, job, paths_json, protected_json, pure_roots_json)
    VALUES (0, 'ledger', 'Ledger', '["core/"]', '[{"pattern":"ledger.write(","current":0,"ceiling":0}]', '[]')`);
  knownWindow(conn);
}

type Project = Pick<ReturnType<typeof fixture>, 'service'>;
type Drained = { id?: string; label?: string; state?: string };

/** Reads every page of one list. */
async function drain({ service }: Project, input: object, limit: number) {
  const { snapshot } = service.head();
  const items: (Drained | string)[] = [];
  let total = -1;
  for (let cursor: string | null = null; ;) {
    const reply = await service.get({ ...input, snapshot, limit, ...(cursor && { cursor }) } as ArchitectureAuditReadInput);
    const page = reply.data as unknown as { items: Drained[]; total: number; nextCursor: string | null };
    items.push(...page.items);
    total = page.total;
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  expect([items.length, new Set(items.map(item => typeof item === 'string' ? item : item.id)).size]).toEqual([total, total]);
  return items;
}

async function published(project: Project, limit: number) {
  // Cursors inside a row are signed for one snapshot, so only their presence can match.
  const list = async (input: object) => JSON.parse(JSON.stringify(await drain(project, input, limit),
    (key, value: unknown) => key === 'nextCursor' ? value !== null : value)) as Drained[];
  const concerns = await list({ op: 'concerns' });
  const idOf = (label: string) => concerns.find(c => c.label === label)!.id!;
  const shared = { type: 'concern', id: idOf(SHARED) };
  const ledger = { type: 'concern', id: idOf('Ledger') };
  return {
    concerns,
    counts: project.service.head().counts,
    issues: await list({ op: 'issues', status: 'open' }),
    sharedIssues: await list({ op: 'issueIds', ref: shared }),
    sharedModules: await list({ op: 'links', ref: shared, relation: 'moduleIds' }),
    ledgerEdges: await list({ op: 'links', ref: ledger, relation: 'edgeIds' }),
    references: await list({ op: 'facts', group: 'reference' }),
    uncovered: await list({ op: 'facts', group: 'uncovered' }),
    areas: await list({ op: 'areas', runId: project.service.head().mapRunId }),
  };
}

test('37 areas and 54 issues match an uninterrupted review after a pause, a stop inside a split and two restarts, then cost nothing to reuse', async () => {
  // The answer about the operation that every folder shares does not fit in one reply, so Relay divides that request.
  const answer = (prompt: string) => {
    const asked = JSON.parse(prompt) as Asked;
    const reply = JSON.parse(careful(prompt)) as object;
    return JSON.stringify({ ...reply, complete: asked.questions.length === 1 || asked.questions[0]!.label !== SHARED });
  };
  let onAsk: (asked: Asked) => 'hang' | void = () => {};
  const { options, prompts } = reviewing(prompt => onAsk(JSON.parse(prompt) as Asked) === 'hang' ? new Promise<never>(() => {}) : answer(prompt));
  let quotaSpent = false;
  const limited: Partial<ArchitectureServiceOptions> = { ...options, snapshots: () => {
    const sources = options.snapshots!();
    return quotaSpent ? { ...sources, quota: { subscriptions: sources.quota!.subscriptions.map(s => ({ ...s,
      quotaWindows: subscription('claude', 100).quotaWindows.map(w => ({ ...w, resetsAt: 2_000_000 })) })) } } : sources;
  } };
  const f = fixture(limited, SCALE_FILES);
  approveLedger(f);
  const straightReview = reviewing(answer);
  const straight = f.beside('straight', straightReview.options);
  approveLedger({ conn: straight.conn, pin: f.pin });

  const straightRev = await straight.enable();
  straight.service.start();
  await straight.run(straightRev);
  await straight.until('complete');
  expect(straight.progress()).toMatchObject({ commitSha: f.pin, checkedAreas: 37, totalAreas: 37, remainingChunks: 0 });
  expect(straightReview.prompts).toHaveLength(40);

  // Pause while area 19 is being checked. That request finishes first.
  const rev = await f.enable();
  f.service.start();
  let control: Promise<unknown> | undefined;
  const press = (project: Pick<typeof f, 'service' | 'progress'>, op: 'pause' | 'cancel') => {
    control ??= project.service.act({ op, runId: project.progress().runId, expectedRev: project.progress().rev }, owner);
  };
  onAsk = () => { if (f.progress().checkedAreas === 18) press(f, 'pause'); };
  const { runId } = await f.run(rev);
  await f.until('paused');
  await control;
  expect(f.progress()).toMatchObject({ checkedAreas: 19, totalAreas: 37, reason: null, mayHaveSpent: false, message: 'Checked 19 of 37 areas.' });
  const beforePause = prompts.length;

  // A new process has only the database. It continues at area 20, then is stopped in the second half of the divided request.
  const second = await f.reopen(f);
  second.service.recover();
  second.service.start();
  expect([second.progress().state, second.service.nextScheduleAt()]).toEqual(['paused', null]);
  control = undefined;
  onAsk = ({ rangeId }) => {
    if (!rangeId.endsWith('.1')) return;
    press(second, 'cancel');
    return 'hang';
  };
  await second.resume();
  await second.until('paused');
  await control;
  expect(second.progress()).toMatchObject({ runId, reason: 'stopped', mayHaveSpent: true, canResume: true });
  expect(second.progress().checkedAreas).toBeGreaterThan(19);
  const cutOff = prompts.at(-1)!;
  expect(prompts.slice(0, beforePause)).not.toContain(prompts[beforePause]);
  expect(prompts.at(-2)).toContain(`${(JSON.parse(cutOff) as Asked).rangeId.slice(0, -2)}.0`);

  // Another new process never repeats the paid request by itself. The owner's Resume repeats exactly that one.
  const third = await f.reopen(second);
  third.service.recover();
  third.service.start();
  const stoppedAt = prompts.length;
  expect([third.progress().state, third.service.nextScheduleAt()]).toEqual(['paused', null]);
  onAsk = () => {};
  await third.resume();
  await third.until('complete');
  expect(prompts[stoppedAt]).toBe(cutOff);
  expect(prompts.filter((_, i) => i !== stoppedAt)).toEqual(straightReview.prompts);

  // Every list is the same at both page sizes and on both sides.
  const expected = await published(straight, 50);
  for (const [project, limit] of [[straight, 1], [third, 1], [third, 50]] as const) expect(await published(project, limit)).toEqual(expected);
  expect(expected.issues).toHaveLength(ISSUES);
  expect(expected.counts).toMatchObject({ issues: ISSUES, uncoveredFolders: 20 });
  expect([expected.sharedIssues, expected.sharedModules, expected.ledgerEdges, expected.uncovered].map(list => list.length)).toEqual([22, 20, 20, 20]);
  expect(expected.concerns.filter(c => c.state === 'split')).toHaveLength(17);

  // An unrelated commit gets its own run. Another new process answers all of it from the saved answers.
  const paid = prompts.length;
  const fourth = await f.reopen(third);
  fourth.service.recover();
  fourth.service.start();
  commit(f.repo, { 'README.md': 'Unrelated words' });
  const reused = await fourth.run(rev);
  await fourth.until('complete');
  expect(reused).toMatchObject({ joined: false });
  expect(fourth.service.head()).toMatchObject({ mapRunId: reused.runId, needsRecheck: 0, counts: { issues: ISSUES } });
  expect(fourth.progress()).toMatchObject({ checkedAreas: 37, starts: 0 });
  expect(prompts).toHaveLength(paid);

  // Changed code needs a new answer. Without quota it waits before starting one, then asks only about that code.
  quotaSpent = true;
  commit(f.repo, { 'area-05/keep.ts': SCALE_FILES['area-05/keep.ts']!.replace('area 5', 'area five') });
  await fourth.run(rev);
  await fourth.until('paused');
  expect(fourth.progress()).toMatchObject({ reason: 'model_unavailable', model: 'Opus · High effort (Claude)', canResume: true, mayHaveSpent: false, starts: 0 });
  expect(prompts).toHaveLength(paid);
  quotaSpent = false;
  await fourth.resume();
  await fourth.until('complete');
  const asked = prompts.slice(paid).flatMap(prompt => (JSON.parse(prompt) as Asked).questions.map(q => q.label));
  expect(new Set(asked)).toEqual(new Set(['Area 05', SHARED]));
  expect(fourth.service.head().counts.issues).toBe(ISSUES);
  expect(readdirSync(sessionRuntimeRoot(f.dir))).toEqual([]);
}, 60_000);

test.each(['isolation_unavailable', 'model_unavailable'])('a %s pause saves the chosen model before the first request', async reason => {
  const { options } = reviewing();
  const sources = options.snapshots!();
  const quota = reason === 'model_unavailable' ? null : {
    subscriptions: sources.quota!.subscriptions.map(s => ({ ...s, launch: { ...s.launch, args: ['--extra'] } })),
  };
  const f = fixture({ ...options, snapshots: () => ({ ...sources, quota }) });
  approveLedger(f);
  const rev = await f.enable();
  f.service.start();
  await f.run(rev);
  await f.until('paused');
  const reopened = await f.reopen(f);
  expect(reopened.progress()).toMatchObject({ reason, route: null, model: 'Opus · High effort (Claude)', starts: 0 });
});

test('an unknown model size waits before any request, and an ignored issue returns exactly when its date passes', async () => {
  const { options, prompts } = reviewing();
  const f = fixture(options);
  approveLedger(f);
  f.conn.db.exec('DELETE FROM turns');
  const rev = await f.enable();
  f.service.start();
  await f.run(rev);
  await f.until('paused');
  expect(f.progress()).toMatchObject({ reason: 'context_unknown', canResume: true, mayHaveSpent: false, starts: 0 });
  expect(prompts).toEqual([]);
  knownWindow(f.conn);
  await f.resume();
  await f.until('complete');

  const { snapshot, counts } = f.service.head();
  const [issue] = await drain(f, { op: 'issues', status: 'open' }, 50) as { id: string; rev: number }[];
  await f.service.act({ op: 'ignore', id: issue!.id, expected: { rev: issue!.rev, status: 'open', snapshot }, reason: 'Defer briefly', expiresOn: '1970-01-02' }, owner);
  const page = async (status: 'open' | 'ignored', cursor?: string) => {
    const reply = await f.service.get({ op: 'issues', snapshot: f.service.head().snapshot, status, limit: 1, ...(cursor && { cursor }) });
    if (reply.op !== 'issues') throw new Error('unexpected op');
    return reply.data;
  };
  f.advance(86_399_999 - 1_000_000);
  const before = await page('open');
  expect([before.total, (await page('ignored')).total]).toEqual([counts.issues! - 1, 1]);
  expect(before.nextCursor).toBeTruthy();
  f.advance(1);
  expect([(await page('open')).total, (await page('ignored')).total]).toEqual([counts.issues, 0]);
  await expect(page('open', before.nextCursor!)).rejects.toThrow('stale_snapshot');
});

const SENTINEL = 'RAW_REJECTED_SECRET_SENTINEL_9f3b2c';
const forged = (prompt: string) => {
  const reply = JSON.parse(careful(prompt)) as { results: object[] };
  return JSON.stringify({ ...reply, results: reply.results.map(result => ({ ...result, questionId: SENTINEL })) });
};
test.each([
  ['an oversized frame', 'frame_limit', () => SENTINEL + 'x'.repeat(262_144), undefined],
  ['an oversized answer', 'answer_limit', () => SENTINEL + 'é'.repeat(16_385), undefined],
  ['a tool attempt', 'tool_attempt', () => SENTINEL, 'tool_call'],
  ['a forged question', 'invalid_reply', forged, undefined],
] as const)('%s is refused and none of it reaches the disk', async (_name, reason, answer, update) => {
  const { options, prompts } = reviewing(answer, update);
  const f = fixture(options);
  knownWindow(f.conn);
  const rev = await f.enable();
  f.service.start();
  await f.run(rev);
  await f.until('paused');
  expect(f.progress()).toMatchObject({ reason, canResume: true, mayHaveSpent: true, completedChunks: 0 });
  expect(prompts).toHaveLength(1);
  expect(f.service.head().counts.issues).toBe(0);
  await f.close();
  const saved = readdirSync(f.root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  expect(saved).toContain(join(f.root, 'project.db'));
  expect(saved.filter(path => readFileSync(path).includes(SENTINEL))).toEqual([]);
});

test('deep-page seek stays indexed and fast behind 5,000 ignored links', () => {
  const conn = openProjectDatabase(':memory:', () => 1);
  cleanups.push(() => conn.db.close());
  const store = new AuditStore(conn, 'seek-project');
  seedMap(store, 'seek-run');
  const snapshot = store.head(2).snapshot;
  const target = `module:${hex(1)}`;
  conn.transaction(() => {
    conn.db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<5020)
      INSERT INTO architecture_issues(id,kind,responsibility,anchor,rev,material_digest,first_seen,last_seen,last_verified_run,
        verified_sha,proof,decision,reason,expires_at)
      SELECT printf('%064x',n),'No owner','Reports',printf('%064x',n),1,printf('%064x',n),1,1,'seek-run',printf('%040x',1),
        '{"title":"Reports"}',iif(n<=5000,'ignored','open'),iif(n<=5000,'Later',NULL),iif(n<=5000,100,NULL) FROM seq`);
    conn.prepare(`INSERT INTO architecture_run_records SELECT '@links','membership',?,id,available_at,?,'available',1,1,'{}'
      FROM architecture_issues`).run(target, target);
  });

  const input = { op: 'issues' as const, snapshot, ref: { type: 'module' as const, id: hex(1) }, status: 'ignored' as const };
  let cursor = '';
  for (let i = 0; i < 99; i++) {
    cursor = (store.read({ ...input, limit: 50, ...(cursor && { cursor }) }, 2) as { nextCursor: string }).nextCursor;
  }
  const plans: string[] = [];
  const instrumented = new AuditStore({
    db: conn.db,
    transaction: (work) => conn.transaction(work),
    changed: () => {},
    prepare: (sql) => {
      if (/^SELECT (rank,id|0 AS rank,substr|rank,id,body)/.test(sql)) {
        plans.push(...conn.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)));
      }
      return conn.prepare(sql);
    },
  }, 'seek-project');
  const deep = instrumented.read({ ...input, cursor }, 2) as { items: readonly unknown[]; total: number };
  expect(deep.total).toBe(5000);
  expect(deep.items).toHaveLength(10);
  expect(plans.join(' ')).toContain('architecture_target_state');
  expect(plans.join(' ')).not.toMatch(/SCAN|TEMP B-TREE/);

  const start = performance.now();
  for (let i = 0; i < 20; i++) store.read({ ...input, cursor }, 2);
  expect((performance.now() - start) / 20).toBeLessThan(5);
});

test('a clean stop keeps free work queued, and a crash during a paid request waits for the owner without waking the engine', async () => {
  const { options, prompts } = reviewing(() => new Promise<never>(() => {}));
  const f = fixture(options);
  knownWindow(f.conn);
  const rev = await f.enable();
  await f.run(rev);
  const next = await f.reopen(f);
  expect(next.progress()).toMatchObject({ state: 'queued' });
  expect(next.service.railState()).toMatchObject({ state: 'queued' });
  next.service.recover();
  next.service.start();
  await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 5_000 });

  // A copy of the database at this moment is what a crash leaves behind.
  mkdirSync(join(f.root, 'crashed'));
  next.conn.db.prepare('VACUUM INTO ?').run(join(f.root, 'crashed', 'project.db'));
  const crashed = f.beside('crashed');
  crashed.service.recover();
  crashed.service.start();

  await next.service.close();
  const closed = next.create();
  closed.recover();
  closed.start();
  for (const service of [crashed.service, next.service, closed]) {
    expect(service.head().progress).toMatchObject({ state: 'paused', reason: 'interrupted', mayHaveSpent: true, canResume: true });
    expect([service.nextScheduleAt(), service.railState()]).toEqual([null, null]);
  }
  await closed.close();
  expect(prompts).toHaveLength(1);
});

test('crash immediately after claiming an architecture approval reads as unconfirmed and never replays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-arch-claim-'));
  const dbPath = join(dir, 'project.db');
  const open = (seedLead = false) => {
    const conn = openProjectDatabase(dbPath, () => 42);
    const blobs = new BlobStore(join(dir, 'blobs'));
    if (seedLead) seedPrimaryLead(conn, LEAD_CHAT, { state: 'open' });
    const store = new AuditStore(conn, 'p1');
    const act = vi.fn(async (input: ArchitectureAuditWriteInput) => {
      if (input.op === 'ignore') return { op: input.op, head: {} as never, result: { issue: {} as never } };
      return { op: input.op, head: {} as never, result: { configRev: 1 } };
    });
    const service = { act, get: vi.fn() } as unknown as Parameters<typeof architectureHandlers>[0];
    const records = new SessionRecords(conn, blobs, {
      sessionId: LEAD_CHAT, agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
    }, () => 42);
    let turnId = records.startTurn('user');
    let seq = 0;
    const bridge = new HostBridge(() => {});
    const places = {
      conn,
      blobs,
      bridge,
      projectId: 'p1',
      snapshots: () => ({ workflows: null, config: null, quota: { subscriptions: [] } }),
      repoDir: join(dir, 'repo'),
      recordsDir: join(dir, 'records'),
      now: () => 42,
      pipeline: {
        'pipeline.resolve': async () => ({ ok: true as const }),
        'pipeline.retry': async () => ({ ok: true as const }),
        'release.decide': async () => ({ ok: true as const }),
        'chat.end': async () => ({ ok: true as const }),
        'git.workspace': async () => ({ op: 'list' as const, workspaces: [] }),
        'chat.inbox': async () => ({}),
        'files.delete': async (i: { paths: readonly string[] }) => ({ deleted: i.paths, detached: 0, freedBytes: 0 }),
        'files.cleanup': async () => ({ buckets: { unlinkedScreenshots: { count: 0, bytes: 0 }, unlinkedUploads14d: { count: 0, bytes: 0 }, unlinkedReportsDesigns: { count: 0, bytes: 0 }, archivedMilestoneFiles: { count: 0, bytes: 0 } }, retentionDays: 30 }),
        ...architectureHandlers(service),
      },
      post: (_: string, update: Readonly<Record<string, unknown>>) => (records.item(turnId, `question:${turnId}:${++seq}`, 'question', update), true),
    };
    const answer = (answers: Record<string, string>) => {
      turnId = records.startTurn('user');
      records.item(turnId, `u:${turnId}`, 'user_message', { text: 'ok', answers });
      settleQuestions(conn, blobs, LEAD_CHAT, turnId, () => 42);
      turnId = records.startTurn('user');
    };
    const cards = () => (conn.prepare("SELECT payload_json AS p FROM items WHERE kind = 'question' ORDER BY ordinal").all() as { p: string }[])
      .map((r) => JSON.parse(r.p) as { state: string; answer: string | null });
    return { conn, store, act, places, tools: composeTools(approvalTools(places)), answer, cards };
  };

  const first = open(true);
  seedMap(first.store, 'claim-run');
  const snapshot = first.store.head(42).snapshot;
  const { card } = (await first.tools.architecture?.({
    action: 'ignore',
    id: hex(10_001),
    expected: { rev: 1, snapshot, status: 'open' },
    reason: 'Wait for rewrite',
    expiresOn: '2099-01-01',
  }, LEAD)) as { card: string };
  first.answer({ [card]: 'Ignore issue' });

  const write = ItemPayloads.prototype.write;
  const crash = vi.spyOn(ItemPayloads.prototype, 'write').mockImplementationOnce(function (this: ItemPayloads, ...args) {
    write.apply(this, args);
    throw new Error('Crash after claim');
  });
  try {
    await expect(executeApproval(first.places, LEAD_CHAT)).rejects.toThrow('Crash after claim');
  } finally {
    crash.mockRestore();
    first.conn.db.close();
  }

  const restarted = open();
  cleanups.push(() => {
    restarted.conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  expect(await executeApproval(restarted.places, LEAD_CHAT)).toEqual({ note: '', ran: [] });
  expect(restarted.act).not.toHaveBeenCalled();
  expect(restarted.cards()).toMatchObject([{
    state: 'answered',
    answer: 'Action unconfirmed. Check the current state before trying again.',
  }]);
});

test('the served catalog stays at 120 procedures and checks the two System Architecture ones', async () => {
  const names = Object.keys(RPC_CATALOG);
  expect(names).toHaveLength(120);
  const handlers = architectureHandlers(fixture().service);
  const reply = await handlers['architecture.get'](architectureAuditReadInput.parse({ op: 'summary' }));
  expect(architectureAuditReadOutput.parse(reply)).toEqual(reply);
  expect(RPC_CATALOG['architecture.get'].input.safeParse({ op: 'nonexistent' }).ok).toBe(false);
  expect(RPC_CATALOG['architecture.act'].input.safeParse({ op: 'nonexistent' }).ok).toBe(false);
});
