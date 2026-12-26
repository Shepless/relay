import type { ProjectInbox, ViewPatch } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { testEngine } from './fixture';
import { inboxSource } from './inbox';

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [LEAD, ASKING, ENDED] = [id(1), id(2), id(3)];
const engines: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.remove()));
});

/** One of every Inbox source, and beside each a row that must stay out. */
function seeded() {
  const engine = testEngine();
  engines.push(engine);
  const chat = (n: string, title: string, extra = 'NULL, 0') => `('${n}', 'Lead', 'claude', '${title}', 'idle', 1, 5, ${extra})`;
  const slice = (n: number, title: string, state: string, updated: number, milestone: string | null = id(900)) =>
    `('${id(n)}', ${milestone === null ? 'NULL' : `'${milestone}'`}, '${title}', ${n}, '${state}', 1, ${updated})`;
  const run = (n: number, state: string, at: number, ended: number | null, trigger: string | null = null) =>
    `('${id(n)}', 'Look into it', '{"title":"Audit"}', '${state}', 'thinking', 1, ${at}, ${ended ?? 'NULL'}, ${trigger === null ? 'NULL' : `'${trigger}'`})`;
  engine.conn.db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('${id(900)}', 'Inbox', 1, 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at, ended_at, last_notify_ordinal) VALUES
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
  `);
  return engine;
}

const load = (engine: ReturnType<typeof testEngine>, now = 1000): ProjectInbox => inboxSource(engine.conn, () => now).load();
const listed = (inbox: ProjectInbox): string[] => inbox.items.map((item) => `${item.bucket} ${item.kind} ${item.title}`);

test('lists every source once, needs first and newest first, with plain titles', () => {
  const inbox = load(seeded());
  expect(listed(inbox)).toEqual([
    'needs_you question Ship it?',
    'needs_you approval Run it',
    'needs_you slice Held build',
    'needs_you release Train',
    'needs_you playbook Audit',
    'ready_to_land release Inbox',
    'activity completion Built',
    'activity completion Quick fix',
    'activity playbook Audit',
    'activity trigger Nightly',
    'activity chat Unread chat',
  ]);
  expect(inbox.items.find((item) => item.title === 'Quick fix')).toMatchObject({ subtitle: 'Quick task', sliceId: id(13) });
  expect(inbox.items.find((item) => item.kind === 'slice')).toMatchObject({ subtitle: 'Needs decision' });
  expect(inbox.counts).toEqual({ needs: 5, ready: 1, unread: 5 });
});

test('offers the next train only while no release is open', () => {
  const engine = seeded();
  engine.conn.db.exec("UPDATE releases SET released_at = 1, state = 'released'");
  expect(load(engine).items.filter((item) => item.kind === 'train')).toMatchObject([{ bucket: 'ready_to_land', subtitle: 'Built' }]);
});

test('hides done and snoozed items, marks read ones, and forgets all of it once the item changes', () => {
  const engine = seeded();
  const state = engine.conn.db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence, read_at, snoozed_until, archived_at) VALUES (?, ?, ?, ?, ?, ?)');
  state.run('question', '1', '100', null, null, 5);
  state.run('approval', '2', '90', null, 2000, null);
  state.run('slice', id(10), 'needs_decision:80', 7, 500, null); // a snooze already over
  const titles = () => load(engine).items.map((item) => item.title);
  expect(titles()).not.toContain('Ship it?');
  expect(titles()).not.toContain('Run it');
  expect(load(engine).items.find((item) => item.kind === 'slice')).toMatchObject({ readAt: 7 });
  expect(load(engine, 2000).items.map((item) => item.title)).toContain('Run it');

  engine.conn.db.exec('UPDATE items SET updated_at = 101 WHERE id = 1');
  expect(load(engine).items.find((item) => item.title === 'Ship it?')).toMatchObject({ occurrence: '101', readAt: null });
});

test('every read seeks an index or walks a partial one', () => {
  const engine = seeded();
  const statements: string[] = [];
  inboxSource({
    prepare: (sql) => {
      statements.push(sql);
      return engine.conn.db.prepare(sql);
    },
  }, () => 1).load();
  const scans = statements.flatMap((sql) => (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map((row) => row.detail).filter((detail) => detail.startsWith('SCAN') && !detail.includes('VIRTUAL TABLE')));
  expect(scans).toEqual([]);
  expect(statements.join()).not.toContain('item_blobs');
});

test('the live view ignores streamed chat text and republishes when a card changes', async () => {
  const engine = seeded();
  await engine.session.receive({ type: 'view.sub', subId: 's', view: { name: 'inbox', projectId: 'p' } });
  const patches = () => engine.sent.filter((message): message is ViewPatch => message.type === 'view.patch');
  const change = async (itemId: number, payload: string) => {
    engine.conn.transaction(() => {
      engine.conn.db.prepare('UPDATE items SET payload_json = ? WHERE id = ?').run(payload, itemId);
      engine.conn.changed('items', itemId);
    });
    await new Promise(setImmediate);
  };
  await change(5, '{"text":"ab"}');
  expect(patches()).toHaveLength(1);
  await change(1, '{"title":"Ship it?","state":"answered"}');
  expect(patches()).toHaveLength(2);
});
