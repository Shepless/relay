import { DEFAULT_WORKFLOW_TEMPLATES, isBlockingAlert, type InboxCursor, type ProjectInbox, type RpcHandlerMap } from '@relay-v3/contract';
import { ItemPayloads, type SqlConnection } from '@relay-v3/storage';
import type { SQLInputValue } from 'node:sqlite';
import { afterEach, expect, test, vi, afterAll, beforeAll, describe } from 'vitest';
import { composeTools } from '../../src/tools/actions';
import { approvalTools, executeApproval } from '../../src/tools/approval-tools';
import { HostBridge } from '../../src/tools/preview';
import { rpc, testEngine } from '../_helpers/views';
import { inboxHeadSource, inboxSource, inboxStanding } from '../../src/views/inbox';
import { withinBudget } from '@relay-v3/storage/testing';
import type { Conn } from '../../src/views/inbox-source';

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [LEAD, ASKING, ENDED, REMINDED] = [id(1), id(2), id(3), id(4)];
const engines: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.remove()));
});

/** One of every Inbox source, and beside them what must stay out: replies, finished work, reports and check health. */
function seeded() {
  const engine = testEngine();
  engines.push(engine);
  seed(engine.conn);
  remind(engine.conn);
  return engine;
}

/** A chat whose reminder came due; apart from `seed`, which also fills an older schema. */
function remind(conn: SqlConnection) {
  conn.db.exec(`
    INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at, last_notify_ordinal, last_urgent_ordinal, last_reply_preview)
      VALUES ('${REMINDED}', 'Reviewer', 'claude', 'Reminded chat', 'idle', 1, 5, 1, 1, 'Time to check the deploy');
    INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (100, '${REMINDED}', 1, 'system', 'done', 5);
    INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (100, '${REMINDED}', 100, 'r', 1, 'assistant_message', '{"text":"a"}', 5, 5);
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, wake_turn_id) VALUES ('${REMINDED}', 'reminder', 'b', 5, 100);
  `);
}

function seed(conn: SqlConnection) {
  const chat = (n: string, title: string, extra = 'NULL, 0') => `('${n}', ${n === LEAD ? "'Lead', 1" : "'Reviewer', 0"}, 'claude', '${title}', 'idle', 1, 5, ${extra})`;
  const slice = (n: number, title: string, state: string, updated: number, milestone: string | null = id(900)) =>
    `('${id(n)}', ${milestone === null ? 'NULL' : `'${milestone}'`}, '${title}', ${n}, '${state}', 1, ${updated})`;
  const run = (n: number, state: string, at: number, ended: number | null, trigger: string | null = null) =>
    `('${id(n)}', 'Look into it', '{"title":"Audit","initiatedBy":"${trigger === null ? 'owner' : 'trigger'}"}', '${state}', 'thinking', 1, ${at}, ${ended ?? 'NULL'}, ${trigger === null ? 'NULL' : `'${trigger}'`})`;
  conn.db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('${id(900)}', 'Inbox', 1, 1, 1);
    INSERT INTO sessions (id, agent_name, is_primary_lead, runner_kind, title, state, created_at, updated_at, ended_at, last_notify_ordinal) VALUES
      ${chat(LEAD, 'Unread chat', 'NULL, 4')}, ${chat(ASKING, 'Asking chat', 'NULL, 2')}, ${chat(ENDED, 'Old chat', '9, 0')};
    INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES
      (1, '${ASKING}', 'q1', 1, 'question', '{"title":"**Ship** it?","questionKind":"ask","state":"open"}', 1, 100),
      (2, '${ASKING}', 'q2', 2, 'question', '{"title":"Run it","questionKind":"approval","state":"open"}', 1, 90),
      (3, '${ASKING}', 'q3', 3, 'question', '{"title":"Done","state":"answered"}', 1, 95),
      (4, '${ENDED}', 'q4', 1, 'question', '{"title":"Gone","state":"open"}', 1, 99),
      (5, '${ASKING}', 'a1', 4, 'assistant_message', '{"text":"a"}', 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES
      ${slice(10, 'Held build', 'active', 1)}, ${slice(11, 'Quota build', 'active', 1)}, ${slice(12, 'Built', 'completed', 60)},
      ${slice(13, 'Quick fix', 'completed', 50, null)}, ${slice(14, 'Still planned', 'planned', 70)};
    UPDATE slices SET hold_code = 'needs_decision', hold_message = 'Pick one', hold_since = 80 WHERE id = '${id(10)}';
    UPDATE slices SET hold_code = 'quota', hold_message = 'Out', hold_since = 85 WHERE id = '${id(11)}';
    INSERT INTO workflow_triggers (id, workflow_slug, cron_expr, objective, created_at, updated_at, name) VALUES ('${id(30)}', 'audit', '0 0 * * *', 'o', 1, 1, 'Nightly');
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at, trigger_id) VALUES
      ${run(20, 'awaiting_gate', 70, null)}, ${run(21, 'failed', 40, 40)}, ${run(22, 'completed', 30, 30, id(30))}, ${run(23, 'completed', 20, 20)};
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at, data_json) VALUES
      ('held', NULL, 'k1', 'Train', 'none', 'held', 1, 75, NULL),
      ('gate', '${id(900)}', 'k2', 'Train', 'none', 'awaiting_gate', 1, 65, NULL),
      ('later', NULL, 'k3', 'Train', 'none', 'awaiting_gate', 1, 66, '{"notYet":1}');
    INSERT INTO releases (id, idempotency_key, title, target, state, created_at, updated_at, released_at) VALUES ('shipped', 'k4', 'Shipped', 'none', 'released', 1, 60, 60);
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
      VALUES ('${id(40)}', 'A/B', '{"card":{"runId":"${id(40)}","workflowTitle":"Bugfix","initiatedBy":"owner"}}', 'completed', 'delivery', 1, 45, 45);
    INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('abcdef123456', 'failed', 46);
    INSERT INTO standing_consents (key, label, value, created_at) VALUES ('health:checks', 'Check health alert', '{}', 47);
  `);
}

type Engine = ReturnType<typeof testEngine>;
const load = (engine: Engine, now = 1000, after?: InboxCursor): ProjectInbox => inboxSource(engine.conn, () => now, after).load();
const listed = (inbox: ProjectInbox): string[] => inbox.items.map((item) => `${item.priority} ${item.kind} ${item.title}`);

test('lists only what asks the owner to act, newest first, each saying why it is there and what it allows', () => {
  const inbox = load(seeded());
  expect(listed(inbox)).toEqual([
    'high question Ship it?',
    'high approval Run it',
    'high slice Held build',
    'high release Train',
    'high playbook Audit',
    'high release Train',
    'high release Inbox',
    'high baseline Checks failed on main',
    'high playbook Audit',
    'high chat Reminded chat',
  ]);
  for (const item of inbox.items) {
    expect(item).toMatchObject({ badge: expect.any(String), canSnooze: true, alertKey: expect.any(String) });
    if (item.kind === 'question' || item.kind === 'approval') {
      expect(item.actions).toEqual([{ verb: 'open', label: 'Show in chat' }]);
    } else if (item.kind === 'playbook') {
      expect(item.actions?.[0]).toEqual({ verb: 'open', label: 'Open playbook' });
    } else {
      expect(item.actions?.length).toBeGreaterThanOrEqual(1);
    }
    expect(item.canDismiss).toBe(!isBlockingAlert(item.alertKey!));
  }
  expect(inbox.items.find((item) => item.kind === 'slice')).toMatchObject({ subtitle: 'Needs decision: Pick one' });
  expect(inbox.items.filter((item) => item.kind === 'release').map((item) => item.subtitle))
    .toEqual(['Release is on hold', 'You said not yet', 'Release is waiting for your go-ahead']);
  expect(inbox.items.at(-1)).toMatchObject({ badge: 'Reminder', subtitle: 'Time to check the deploy', actions: [{ verb: 'open', label: 'Open chat' }] });
  expect(inbox.counts).toEqual({ high: 10, normal: 0, low: 0 });
  expect(inbox.more).toEqual([]);
});

test('finds the current occurrence of every listed item, hidden or not, and of nothing it would not list', () => {
  const engine = seeded();
  const current = ({ kind, entityId }: { kind: string; entityId: string }) => inboxStanding(engine.conn, kind, entityId, 1000)?.occurrence ?? null;
  const { items } = load(engine);
  expect(items.map(current)).toEqual(items.map((item) => item.occurrence));
  expect([['question', '3'], ['question', '4'], ['approval', '1'], ['slice', id(11)], ['chat', LEAD], ['trigger', id(30)], ['other', '1']]
    .map(([kind = '', entityId = '']) => current({ kind, entityId }))).toEqual([null, null, null, null, null, null, null]);
});

test('hides done and snoozed items, marks read ones, and forgets all of it once the item changes', () => {
  const engine = seeded();
  const state = engine.conn.db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence, read_at, snoozed_until, archived_at) VALUES (?, ?, ?, ?, ?, ?)');
  state.run('question', '1', '100:1', null, null, 5);
  state.run('approval', '2', '90:1', null, 2000, null);
  state.run('slice', id(10), 'needs_decision:80', 7, 500, null); // a snooze already over
  const titles = () => load(engine).items.map((item) => item.title);
  expect(titles()).not.toContain('Ship it?');
  expect(titles()).not.toContain('Run it');
  expect(load(engine).items.find((item) => item.kind === 'slice')).toMatchObject({ readAt: 7 });
  expect(load(engine, 2000).items.map((item) => item.title)).toContain('Run it');

  engine.conn.db.exec('UPDATE items SET updated_at = 101 WHERE id = 1');
  expect(load(engine).items.find((item) => item.title === 'Ship it?')).toMatchObject({ occurrence: '101:1', readAt: null });
});

/** Puts approval card `payload` up in the asking chat as `approval-tools` posts it, with `n` as its id and time. */
function approvalCard(engine: Engine, n: number, payload: Record<string, unknown>): void {
  engine.conn.db.prepare(`INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES (?1, ?2, 'question:' || ?1, ?1, 'question', ?1, ?1)`).run(n, ASKING);
  new ItemPayloads(engine.conn, engine.blobs, () => n).write(n, JSON.stringify({ questionKind: 'approval', state: 'open', ...payload }));
}
const needing = (inbox: ProjectInbox): string[] => inbox.items.filter((item) => isBlockingAlert(item.alertKey)).map((item) => `${item.kind} ${item.title}`);

test('an approval card stands for the very hold, gate or release it asks about, hidden or not, and for nothing else', async () => {
  const engine = seeded();
  const count = () => needing(load(engine)).length;
  const before = count();
  await Promise.resolve(); // Let startup reconciliation finish before seeding stale cards.
  const hold = { runId: null, code: 'needs_decision', since: 80 };
  const bindings = [{ kind: 'slice', id: id(10) }, { kind: 'slice', id: id(12) }];
  approvalCard(engine, 200, { title: 'Earlier hold', binding: bindings[0], approval: { bindings: bindings.slice(0, 1), gate: { revision: { generation: 1, hold: { ...hold, since: 79 } } } } });
  approvalCard(engine, 201, { title: 'Two builds', approval: { bindings, gate: { revision: { generation: 1, hold } } } });
  approvalCard(engine, 202, { title: 'Earlier gate', binding: { kind: 'playbook', id: id(20) }, approval: { gate: { revision: { generation: 0, playbook: { gateStep: 'sign-off', revision: 1 } } } } });
  approvalCard(engine, 203, { title: 'Earlier release', binding: { kind: 'release', id: 'gate' }, approval: { releaseId: 'gone', gate: { revision: { generation: 0 } } } });
  expect(needing(load(engine))).toEqual(expect.arrayContaining(['slice Held build', 'playbook Audit', 'release Inbox']));
  expect(count()).toBe(before + 4);

  const { conn, blobs, dir } = engine;
  conn.db.prepare('UPDATE runs SET pipeline_json = ? WHERE id = ?').run(JSON.stringify({
    title: 'Audit', steps: [{ step_name: 'sign-off', step_type: 'gate', enabled: true }],
  }), id(20));
  let next = 210;
  const unexpected = vi.fn((): never => { throw new Error('Stale action reached the pipeline'); });
  const places: Parameters<typeof approvalTools>[0] = {
    conn, blobs, projectId: 'p', repoDir: dir, recordsDir: dir, bridge: new HostBridge(unexpected),
    snapshots: () => ({ workflows: null, config: null, quota: null }),
    pipeline: {
      'pipeline.resolve': unexpected, 'pipeline.retry': unexpected, 'release.decide': unexpected, 'chat.end': unexpected,
      'git.workspace': unexpected, 'chat.inbox': unexpected, 'files.delete': unexpected, 'files.cleanup': unexpected,
      'architecture.act': unexpected,
    },
    post: (_, update) => { approvalCard(engine, next++, update); return true; },
  };
  const tools = composeTools(approvalTools(places));
  const caller = { role: 'lead', sessionId: ASKING, dispatchId: null } as const;
  const ask = () => Promise.all([
    tools.slice_run!({ action: 'settle', decision: 'switch', sliceId: id(10), note: 'x'.repeat(9000) }, caller),
    tools.workflow!({ action: 'settle_gate', runId: id(20), approve: true }, caller),
    tools.milestone!({ action: 'release', milestoneId: id(900) }, caller),
  ]);
  const requested = await ask();
  expect(await ask()).toEqual(requested);
  expect(await tools.milestone!({ action: 'release', milestoneId: id(900), decision: 'go' }, caller)).toEqual(requested[2]);
  expect(await tools.release!({ action: 'decide', releaseId: 'gate', decision: 'go' }, caller)).toEqual(requested[2]);
  expect(await tools.workflow!({ action: 'settle_gate', runId: id(20), approve: true, revise: false }, caller)).toEqual(requested[1]);
  expect(next).toBe(213);
  const earlier = ['approval Earlier release', 'approval Earlier gate', 'approval Two builds', 'approval Earlier hold'];
  const inbox = load(engine);
  const cards = inbox.items.filter((item) => item.kind === 'approval');
  expect(cards.map((item) => item.entityId)).toEqual(['212', '211', '210', '203', '202', '201', '200', '2']);
  const others = ['question Ship it?', 'approval Run it', 'release Train', 'release Train', 'baseline Checks failed on main'];
  expect(needing(inbox).slice(3)).toEqual([...earlier, ...others]);
  expect(cards.find((item) => item.entityId === '210')).toMatchObject({ sliceId: id(10), actions: [{ verb: 'open', label: 'Show in chat' }] });
  expect(cards.find((item) => item.entityId === '211')).toMatchObject({ runId: id(20), actions: [{ verb: 'open', label: 'Show in chat' }] });

  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('approval', '210', '210:2', 2000), ('approval', '211', '211:2', 2000)");
  expect(needing(load(engine)).slice(1)).toEqual([...earlier, ...others]);
  approvalCard(engine, next++, { title: 'Ship later', binding: { kind: 'release', id: 'later' }, approval: { releaseId: 'later', gate: { revision: { generation: 0 } } } }); // bound by the release itself
  expect(needing(load(engine)).filter((title) => title === 'release Train')).toHaveLength(1);
  expect(load(engine).items.find((item) => item.title === 'Ship later')).toMatchObject({ releaseId: 'later', actions: [{ verb: 'open', label: 'Open release' }] });
  // Return to the same targets, step and timestamps before reconciliation can run.
  conn.db.exec(`UPDATE slices SET hold_code = NULL, hold_since = NULL, hold_message = NULL WHERE id = '${id(10)}';
    UPDATE slices SET hold_code = 'needs_decision', hold_since = 80, hold_message = 'Pick one' WHERE id = '${id(10)}';
    UPDATE runs SET state = 'active' WHERE id = '${id(20)}';
    UPDATE runs SET state = 'awaiting_gate' WHERE id = '${id(20)}';
    UPDATE releases SET state = 'running' WHERE id = 'gate';
    UPDATE releases SET state = 'awaiting_gate' WHERE id = 'gate'`);
  expect(needing(load(engine))).toEqual(expect.arrayContaining(['slice Held build', 'playbook Audit', 'release Inbox']));
  await tools.slice_run!({ action: 'settle', decision: 'switch', milestoneId: id(900) }, caller);
  expect(needing(load(engine))).toContain('slice Held build');
  await ask();
  expect(next).toBe(218);
  await tools.release!({ action: 'decide', releaseId: 'gate', decision: 'go', imageOverrides: { updater: false } }, caller);
  await tools.slice_run!({ action: 'settle', decision: 'switch', sliceId: id(10), note: 'Other feedback' }, caller);
  await tools.workflow!({ action: 'settle_gate', runId: id(20), approve: false }, caller);
  expect(next).toBe(221);
  const payloads = new ItemPayloads(conn, blobs, () => 300);
  for (const n of [210, 211, 212]) {
    const old = JSON.parse(payloads.read(n)!) as { approval: { approveLabel: string } };
    payloads.write(n, JSON.stringify({ ...old, state: 'answered', answer: old.approval.approveLabel }));
  }
  expect((await executeApproval(places, ASKING)).note.match(/has moved on/g)).toHaveLength(3);
  expect(unexpected).not.toHaveBeenCalled();
});

/** Adds open questions `from`..`to`, each `n` asked at time `n`, and hides those `hidden` says. */
function askMany(engine: Engine, from: number, to: number, hidden: (n: number) => boolean): void {
  const ask = engine.conn.db.prepare(`INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, ?2, 'm' || ?1, ?1, 'question', json_object('title', 'Q' || CAST(?1 AS INTEGER), 'state', 'open'), 1, ?1)`);
  const hide = engine.conn.db.prepare("INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('question', ?1, ?1 || ':1', 5000)");
  engine.conn.transaction(() => {
    for (let n = from; n <= to; n += 1) {
      ask.run(n, ASKING);
      if (hidden(n)) hide.run(String(n));
    }
  });
}

test('passes over pages of hidden items to what is still open, and says where to carry on when it stops', () => {
  const engine = seeded();
  askMany(engine, 1001, 1150, () => true);
  const first = load(engine);
  expect(first).toMatchObject({ counts: { high: 10, normal: 0, low: 0 }, more: [{ source: 'snoozed' }] });
  const second = load(engine, 1000, first.more[0]);
  const third = load(engine, 1000, second.more[0]);
  expect([...first.snoozed, ...second.snoozed, ...third.snoozed].map(({ item }) => item.entityId))
    .toEqual(Array.from({ length: 150 }, (_, i) => String(1001 + i)));
  expect(third.more).toEqual([]);

  askMany(engine, 1151, 1700, () => true);
  const stopped = load(engine);
  expect(stopped.items.some((item) => item.kind === 'question')).toBe(false);
  expect(stopped.more).toContainEqual({ source: 'question', at: 1201, id: '1201' });
  expect(load(engine, 1000, stopped.more[0]).items.map((item) => item.title)).toEqual(['Ship it?', 'Run it']);

  askMany(engine, 2001, 2120, () => false);
  const seen: string[] = [];
  let after: InboxCursor | undefined;
  for (let page = 0; page < 3; page += 1) {
    const inbox = load(engine, 1000, after);
    seen.push(...inbox.items.flatMap((item) => (/^Q2/.test(item.title) ? [item.title] : [])));
    after = inbox.more.find((cursor) => cursor.source === 'question');
  }
  expect(seen).toEqual(Array.from({ length: 120 }, (_, index) => `Q${2120 - index}`));
});

/** `engine`'s connection, noting each statement the Inbox reads and how many rows it answered. */
function watched(engine: Engine) {
  const reads: { sql: string; rows: number }[] = [];
  const conn = {
    prepare: (sql: string) => {
      const statement = engine.conn.db.prepare(sql);
      const all = statement.all.bind(statement);
      vi.spyOn(statement, 'all').mockImplementation((...params: unknown[]) => {
        const rows = all(...params as SQLInputValue[]);
        reads.push({ sql, rows: rows.length });
        return rows;
      });
      const get = statement.get.bind(statement);
      vi.spyOn(statement, 'get').mockImplementation((...params: unknown[]) => {
        reads.push({ sql, rows: 1 });
        return get(...params as SQLInputValue[]);
      });
      return statement;
    },
  };
  return { conn, reads };
}

test('the head counts all that waits behind a deep hidden prefix, by as few statements and rows however deep it is', () => {
  const engine = seeded();
  const { db } = engine.conn;
  // 60 more of each source whose items wait on the owner; the newest 5 are done, and 5 more were, before they changed
  db.exec(`
    CREATE TEMP TABLE n AS WITH RECURSIVE n(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 60) SELECT n FROM n;
    INSERT INTO slices (id, title, position, state, hold_code, hold_message, hold_since, created_at, updated_at) SELECT 's' || n, 'S', 1, 'active', 'needs_decision', 'Pick', 200 + n, 1, 1 FROM n;
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) SELECT 'r' || n, 'o', '{}', 'awaiting_gate', 'thinking', 1, 200 + n FROM n;
    INSERT INTO releases (id, idempotency_key, title, target, state, created_at, updated_at) SELECT 'l' || n, 'l' || n, 'R', 'none', iif(n % 2, 'held', 'awaiting_gate'), 1, 200 + n FROM n;
    INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at)
      SELECT 'slice', 's' || n, 'needs_decision:' || (200 + n - (n <= 55)), 900 FROM n WHERE n > 50
      UNION ALL SELECT 'playbook', 'r' || n, 'Waiting for approval:' || (200 + n - (n <= 55)), 900 FROM n WHERE n > 50
      UNION ALL SELECT 'release', 'l' || n, iif(n % 2, 'held:', 'awaiting_gate:') || (n <= 55), 900 FROM n WHERE n > 50`);
  const { conn, reads } = watched(engine);
  const source = inboxHeadSource(conn, () => 1000);
  const cost = () => {
    const spent = { statements: reads.length, rows: reads.reduce((sum, { rows }) => sum + rows, 0) };
    reads.length = 0;
    return spent;
  };
  /** Marks questions `from`..`to` done, all newer than every open one, and reads the head by `read`. */
  const behind = (from: number, to: number, read: () => ReturnType<typeof source.load>) => {
    askMany(engine, from, to, () => true);
    db.exec("UPDATE inbox_state SET snoozed_until = NULL, archived_at = 900 WHERE kind = 'question'");
    const { counts } = read();
    return { counts, ...cost() };
  };
  const counts = { high: 175 };
  const few = behind(1001, 1600, () => source.load());
  expect(few.counts).toEqual(counts);
  expect(few.statements).toBe(12); // five question pages, six other sources and one statement for four counts
  expect(few.rows).toBeLessThanOrEqual(1000);
  source.load();
  const plans = reads.filter(({ sql }) => sql.includes('count(*) AS high')).flatMap(({ sql }) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(({ detail }) => detail));
  expect(plans.filter((detail) => /^SEARCH .*_recent/.test(detail))).toHaveLength(4);
  expect(plans.filter((detail) => /^SCAN (?!CONSTANT)|TEMP B-TREE|AUTOMATIC/.test(detail))).toEqual([]);

  const head = source.load();
  cost();
  expect(behind(1601, 6000, () => source.update(head, new Map([['inbox_state', new Set(['1601'])]])))).toEqual(few);
  db.exec("UPDATE inbox_state SET archived_at = NULL WHERE entity_id = '1001'"); // past every page read
  expect(source.update(head, new Map([['sessions', new Set([ASKING])]])).counts.high).toBe(counts.high + 1);
  expect(cost().statements).toBeLessThanOrEqual(few.statements);
});

/** A raised Check Health alert, as `evaluateCheckHealth` keeps it. */
const raise = (conn: SqlConnection): void => void conn.db.prepare("INSERT INTO standing_consents (key, label, value, created_at) VALUES ('health:checks', 'Check health alert', ?, 900)")
  .run(JSON.stringify({ raisedAt: 900, health: { waits: [], slowdowns: [], flakes: [{ file: 'a.test.ts', slices: 3, lastSeenAt: 900 }] } }));
const alerts = (engine: Engine) => engine.conn.db.prepare("SELECT key FROM standing_consents WHERE key = 'health:checks'").all();

test('"Fix it" starts one reviewed build held to the safety rules', async () => {
  const build = vi.fn<RpcHandlerMap['pipeline.build']>(() => Promise.resolve({ queued: [] }));
  const engine = testEngine({ 'pipeline.build': build });
  engines.push(engine);
  const bugfix = { id: id(70), ...DEFAULT_WORKFLOW_TEMPLATES.bugfix };
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [bugfix], catalog: [] });
  raise(engine.conn);
  const { sliceId } = await rpc(engine, 'chat.inbox', { op: 'fixChecks' });
  expect(build).toHaveBeenCalledExactlyOnceWith({ target: 'slice', sliceId });
  const slice = engine.conn.db.prepare('SELECT workflow_slug AS workflow, spec_markdown AS spec, milestone_id AS milestone FROM slices WHERE id = ?').get(sliceId!) as { workflow: string; spec: string; milestone: null };
  expect(slice).toMatchObject({ workflow: 'bugfix', milestone: null });
  for (const rule of [/critical guard/, /must not drop silently/, /matched timings/]) expect(slice.spec).toMatch(rule);
  expect(alerts(engine)).toEqual([]);
  await expect(rpc(engine, 'chat.inbox', { op: 'fixChecks' })).rejects.toThrow('no check alert');
});

describe('Inbox at scale', () => {
  let engine: ReturnType<typeof testEngine>;

  /**
   * 12,000 failed Playbook runs, 60 held builds, and 3,000 put away and 200 snoozed runs. The newest 200 runs are put away,
   * so the live list has to read past them.
   */
  beforeAll(() => {
    engine = testEngine();
    engine.conn.db.exec(`
    CREATE TEMP TABLE n AS WITH RECURSIVE n(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 12000) SELECT n FROM n;
    INSERT INTO baselines (commit_id, outcome, created_at)
      SELECT 'commit' || n, iif(n = 12000, 'failed', 'passed'), n FROM n ORDER BY n;
    INSERT INTO slices (id, title, position, state, hold_code, hold_message, hold_since, created_at, updated_at)
      SELECT 'h' || n, 'Held', n, 'active', 'needs_decision', 'Pick', n, 1, 1 FROM n WHERE n <= 60;
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
      SELECT printf('r%05d', n), 'o', '{}', 'failed', 'thinking', 1, n, n FROM n;
    INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at)
      SELECT 'playbook', printf('r%05d', n), 'Failed:' || n, n FROM n WHERE n > 11800 OR n <= 2800;
    INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until)
      SELECT 'playbook', printf('r%05d', n), 'Failed:' || n, 100000 + n FROM n WHERE n BETWEEN 3001 AND 3200`);
  });
  afterAll(async () => {
    await engine.remove();
  });

  /** The scans allowed: the list of ids a lookup is handed, at most a page long. */
  const allowScans = { json_each: 'the at most 50 ids of one set-aside page' };
  function read<T>(maxQueries: number, indexes: string[], work: (db: Conn) => T) {
    return withinBudget(engine.conn.db, { maxQueries, allowScans }, db => {
      const plans: string[] = [];
      const result = work({
        prepare(sql) {
          const plan = engine.conn.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n');
          expect(plan).not.toContain('TEMP B-TREE');
          plans.push(plan);
          return db.prepare(sql);
        },
      });
      for (const index of indexes) expect(plans.join('\n')).toMatch(new RegExp(`SEARCH .* INDEX ${index}\\b`));
      return result;
    });
  }

  const history = ['baselines_accepted_order', 'runs_thinking_recent', 'slices_hold_recent'];

  test('the Project Inbox over 12,000 failed runs reads a bounded page of each list by index', async () => {
    const inbox = await read(13, [...history, 'inbox_state_snooze'], (db) => inboxSource(db, () => 13000).load());
    expect(inbox.items[0]?.kind).toBe('baseline');
    const failed = inbox.items.filter((item) => item.kind === 'playbook');
    expect([failed.length, failed[0]?.entityId]).toEqual([50, 'r11800']);
    expect(inbox.items.filter((item) => item.kind === 'slice')).toHaveLength(50);
    expect(inbox.snoozed).toHaveLength(50);
    expect(inbox.counts.high).toBe(8861 /* 9,000 not put away, less 200 snoozed, plus 60 held builds and one broken baseline */);

    const cursor = (source: InboxCursor['source']) => inbox.more.find((more) => more.source === source)!;
    const older = await read(2, ['runs_thinking_recent'], (db) => inboxSource(db, () => 13000, cursor('failedPlaybook')).load());
    expect(older.items[0]?.entityId).toBe('r11750');
    const later = await read(3, ['inbox_state_snooze'], (db) => inboxSource(db, () => 13000, cursor('snoozed')).load());
    expect(later.snoozed[0]?.item.entityId).toBe('r03051');
  });

});
