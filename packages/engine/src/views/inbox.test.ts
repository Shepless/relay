import { DEFAULT_WORKFLOW_TEMPLATES, isBlockingAlert, type EngineToServer, type InboxCursor, type ProjectInbox, type RpcHandlerMap, type ViewPatch } from '@relay-v3/contract';
import { backfillQuestionSummaries, BlobStore, ItemPayloads, migrate, openConnection, PROJECT_MIGRATIONS, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import { EngineSession } from '../index';
import { rpc, testEngine } from './fixture';
import { inboxHeadSource, inboxSource, inboxStanding } from './inbox';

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
  seed(engine.conn);
  return engine;
}

function seed(conn: SqlConnection) {
  const chat = (n: string, title: string, extra = 'NULL, 0') => `('${n}', 'Lead', 'claude', '${title}', 'idle', 1, 5, ${extra})`;
  const slice = (n: number, title: string, state: string, updated: number, milestone: string | null = id(900)) =>
    `('${id(n)}', ${milestone === null ? 'NULL' : `'${milestone}'`}, '${title}', ${n}, '${state}', 1, ${updated})`;
  const run = (n: number, state: string, at: number, ended: number | null, trigger: string | null = null) =>
    `('${id(n)}', 'Look into it', '{"title":"Audit","initiatedBy":"${trigger === null ? 'owner' : 'trigger'}"}', '${state}', 'thinking', 1, ${at}, ${ended ?? 'NULL'}, ${trigger === null ? 'NULL' : `'${trigger}'`})`;
  conn.db.exec(`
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
}

type Engine = ReturnType<typeof testEngine>;
const load = (engine: Engine, now = 1000, after?: InboxCursor): ProjectInbox => inboxSource(engine.conn, () => now, after).load();
const listed = (inbox: ProjectInbox): string[] => inbox.items.map((item) => `${item.priority} ${item.kind} ${item.title}`);

test('lists every source once, by priority then newest, each saying what it shows and allows', () => {
  const inbox = load(seeded());
  expect(listed(inbox)).toEqual([
    'high question Ship it?',
    'high approval Run it',
    'high slice Held build',
    'high release Train',
    'high playbook Audit',
    'high release Train',
    'high release Inbox',
    'high playbook Audit',
    'normal trigger Nightly',
    'normal playbook Audit',
    'normal chat Unread chat',
    'low completion Quick fix',
  ]);
  for (const item of inbox.items) {
    expect(item).toMatchObject({ badge: expect.any(String), canSnooze: true, alertKey: expect.any(String) });
    expect(item.actions?.length).toBeGreaterThanOrEqual(1);
    expect(item.canDismiss).toBe(!isBlockingAlert(item.alertKey!));
  }
  expect(inbox.items.find((item) => item.kind === 'slice')).toMatchObject({ subtitle: 'Needs decision', attachment: { kind: 'code', sliceId: id(10) } });
  expect(inbox.items.filter((item) => item.kind === 'release').map((item) => [item.subtitle, item.attachment])).toEqual(
    [['Release is on hold', undefined], ['You said not yet', undefined], ['Release is waiting for your go-ahead', undefined]]);
  expect(inbox.items.find((item) => item.title === 'Quick fix')).toMatchObject({
    subtitle: 'Quick task', attachment: { kind: 'code', label: 'View code', sliceId: id(13) }, canDismiss: true,
  });
  expect(inbox.counts).toEqual({ high: 8, normal: 3, low: 1 });
  expect(inbox.more).toEqual([]);
});

test('finds the current occurrence of every listed item, hidden or not, and of nothing it would not list', () => {
  const engine = seeded();
  const current = ({ kind, entityId }: { kind: string; entityId: string }) => inboxStanding(engine.conn, kind, entityId, 1000)?.occurrence ?? null;
  const check = () => {
    const { items } = load(engine);
    expect(items.map(current)).toEqual(items.map((item) => item.occurrence));
  };
  check();
  engine.conn.db.exec("UPDATE releases SET released_at = 1, state = 'released'"); // lists what shipped
  check();
  expect([['question', '3'], ['question', '4'], ['approval', '1'], ['slice', id(11)], ['completion', id(12)], ['milestone', id(900)], ['other', '1']]
    .map(([kind = '', entityId = '']) => current({ kind, entityId }))).toEqual([null, null, null, null, null, null, null]);
});

test('makes one card a finished milestone or quick task, normal while it can ship or waits to merge, and none for a build', () => {
  const engine = seeded();
  const { db } = engine.conn;
  const units = () => load(engine).items.filter((item) => item.kind === 'completion' || item.kind === 'milestone')
    .map((item) => [item.priority, item.title, item.badge, item.actions?.[0]?.verb]);
  db.exec(`DELETE FROM slices WHERE id = '${id(13)}'`);
  expect(units()).toEqual([]); // the milestone still has work
  db.exec("UPDATE slices SET state = 'completed', hold_code = NULL, hold_message = NULL, hold_since = NULL, updated_at = 90 WHERE state <> 'completed'");
  expect(units()).toEqual([]); // its own release card stands for it
  db.exec("UPDATE releases SET milestone_id = NULL WHERE id = 'gate'");
  expect(units()).toEqual([['low', 'Inbox', 'Milestone done', 'open']]); // another open release blocks a new one
  db.exec("UPDATE releases SET released_at = 95, state = 'released'");
  expect(units()).toEqual([['normal', 'Inbox', 'Ready to cut', 'start_release']]);
  expect(load(engine).items.filter((item) => item.badge === 'Shipped').map((item) => [item.priority, item.actions?.[0]?.label, item.attachment]))
    .toEqual([['low', 'Open release', undefined], ['low', 'Open release', undefined], ['low', 'Open release', undefined]]);
  db.exec(`UPDATE slices SET pr_state = 'open' WHERE id = '${id(10)}'`);
  expect(units()).toEqual([['normal', 'Inbox', 'Awaiting merge', 'open']]);
  // Putting that away does not hide that the work can ship once it is merged, for a milestone or a quick task.
  db.exec(`INSERT INTO slices (id, title, position, state, pr_state, created_at, updated_at) VALUES ('quick', 'Quick', 1, 'completed', 'open', 1, 91)`);
  const archive = db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at) VALUES (?, ?, ?, 1)');
  for (const item of load(engine).items.filter(({ badge }) => badge === 'Awaiting merge')) archive.run(item.kind, item.entityId, item.occurrence);
  expect(units()).toEqual([]);
  db.exec("UPDATE slices SET pr_state = 'merged' WHERE pr_state = 'open'");
  expect(units()).toEqual([['normal', 'Quick', 'Ready to cut', 'start_release'], ['normal', 'Inbox', 'Ready to cut', 'start_release']]);
  db.exec("DELETE FROM slices WHERE id = 'quick'; DELETE FROM inbox_state");
  db.exec(`UPDATE slices SET pr_state = 'closed' WHERE id = '${id(10)}'`);
  expect(units()).toEqual([['low', 'Inbox', 'Milestone done', 'open']]);
  db.exec(`UPDATE slices SET pr_state = NULL, release_id = 'gate'; UPDATE releases SET released_at = NULL, state = 'held' WHERE id = 'gate'`);
  expect(units()).toEqual([]); // pinned to an open release
});

test('a run Lead started is one card until Lead reports it, and a deleted trigger never turns old results into cards', () => {
  const engine = seeded();
  const { db } = engine.conn;
  db.exec(`UPDATE runs SET pipeline_json = '{"title":"Audit","initiatedBy":"lead"}', lead_session_id = '${LEAD}' WHERE id = '${id(23)}';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, summary, created_at, updated_at, ended_at)
      VALUES ('d', '${id(23)}', 'think', 'agent', 'ended', 'succeeded', 'Kept report "Audit": reports/audit.md', 1, 1, 1)`);
  const audit = () => load(engine).items.filter((item) => item.kind === 'playbook' && item.priority === 'normal');
  const chat = () => load(engine).items.find((item) => item.kind === 'chat');
  expect(audit()).toMatchObject([{ badge: 'Report ready', attachment: { kind: 'report', label: 'View report', path: 'reports/audit.md' } }]);
  db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (7, '${LEAD}', 1, 'system', 'done', 30);
    INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES (90, '${LEAD}', 7, 'r', 4, 'assistant_message', '{"text":"a"}', 30, 30);
    INSERT INTO agent_mail (run_id, recipient_session_id, kind, body, created_at, wake_turn_id) VALUES ('${id(23)}', '${LEAD}', 'report', 'done', 20, 7);
    UPDATE sessions SET last_urgent_ordinal = 4, last_reply_preview = 'Audit done' WHERE id = '${LEAD}'`);
  expect(audit()).toEqual([]);
  expect(chat()).toMatchObject({ priority: 'high', badge: 'Reply', subtitle: 'Audit done', canDismiss: true });
  expect(load(engine).counts.high).toBe(9);

  // A report read before reports were tied to the turn carrying them stands for its run all the same.
  db.exec('UPDATE agent_mail SET wake_turn_id = NULL, read_at = NULL');
  expect(audit()).toHaveLength(1);
  db.exec('UPDATE agent_mail SET read_at = 30');
  expect(audit()).toEqual([]);
  db.exec(`UPDATE agent_mail SET sender_session_id = '${ASKING}'`); // a worker's late report, dropped without Lead seeing it
  expect(audit()).toHaveLength(1);
  db.exec('UPDATE agent_mail SET sender_session_id = NULL');

  db.exec(`DELETE FROM workflow_triggers`);
  expect(load(engine).items.filter((item) => item.kind === 'trigger' || item.kind === 'playbook' && item.priority === 'normal')).toEqual([]);
});

test('a failure or a wait Lead reports is one High card: the reply for a run that ended, the blocker itself while it is live', () => {
  const engine = seeded();
  const { db } = engine.conn;
  const high = () => {
    const { items, counts } = load(engine);
    const cards = items.filter((item) => item.priority === 'high');
    expect(counts.high).toBe(cards.length);
    return cards.map((item) => `${item.kind} ${item.entityId}`);
  };
  db.exec(`UPDATE runs SET pipeline_json = '{"title":"Audit","initiatedBy":"lead"}', lead_session_id = '${LEAD}' WHERE id IN ('${id(20)}', '${id(21)}');
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, slice_id, release_id, created_at, updated_at) VALUES
      ('build', 'o', '{}', 'active', 'delivery', '${id(10)}', NULL, 1, 1), ('ship', 'o', '{}', 'active', 'release', NULL, 'held', 1, 1)`);
  const alone = high();
  expect(alone).toEqual(expect.arrayContaining([`playbook ${id(20)}`, `playbook ${id(21)}`, `slice ${id(10)}`, 'release held']));
  /** Lead's turn `n`, a reply to `mail` (each a kind and the run it is about), urgent when it carried any. */
  const reply = (n: number, ...mail: [kind: string, run: string | null][]) => {
    db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (${n}, '${LEAD}', ${n}, 'system', 'done', 90);
      INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES ('${LEAD}', ${n}, 'r${n}', ${n}, 'assistant_message', '{"text":"a"}', 90, 90);
      UPDATE sessions SET last_urgent_ordinal = ${mail.length ? n : 'last_urgent_ordinal'}, last_notify_ordinal = ${n} WHERE id = '${LEAD}'`);
    const send = db.prepare('INSERT INTO agent_mail (run_id, recipient_session_id, kind, body, created_at, wake_turn_id) VALUES (?, ?, ?, ?, 80, ?)');
    for (const [kind, run] of mail) send.run(run, LEAD, kind, 'b', n);
  };
  const read = () => db.exec(`UPDATE sessions SET last_read_ordinal = last_notify_ordinal WHERE id = '${LEAD}'`);
  const chat = `chat ${LEAD}`;

  reply(11, ['report', id(20)], ['report', 'build'], ['report', 'ship']);
  expect(high()).toEqual(alone); // the parked run, held build and held release each stay one card
  reply(12, ['reminder', null]);
  expect(high().sort()).toEqual([...alone, chat].sort());
  read();
  reply(13, ['report', id(21)]);
  const reported = [...alone.filter((card) => card !== `playbook ${id(21)}`), chat].sort();
  expect(high().sort()).toEqual(reported); // the failed run is Lead's reply now
  reply(14, ['report', id(20)]);
  expect(high().sort()).toEqual(reported); // a newer report of a blocker does not hide the unread failure
  read();
  const parked = high();
  const chats = () => load(engine).items.filter((item) => item.kind === 'chat').map((item) => [item.priority, item.badge]);
  reply(15); // an ordinary answer
  reply(16, ['report', 'build']);
  expect(chats()).toEqual([['normal', 'Reply']]); // the blocker's report does not hide the unread answer
  expect(high()).toEqual(parked);
  read();
  reply(17, ['report', 'build']);
  expect([chats(), high()]).toEqual([[], parked]);
  db.exec(`UPDATE slices SET hold_code = NULL, hold_message = NULL, hold_since = NULL WHERE id = '${id(10)}'`);
  expect(high()).toContain(chat); // nothing else stands for it any more
});

test('lists a finished comparison and a failing main check, and drops finished work after 30 days but no blocker', () => {
  const engine = seeded();
  const { db } = engine.conn;
  db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
      VALUES ('${id(40)}', 'A/B', '{"card":{"runId":"${id(40)}","workflowTitle":"Bugfix","initiatedBy":"owner"}}', 'completed', 'delivery', 1, 45, 45);
    INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('abcdef123456', 'failed', 46)`);
  expect(load(engine).items.filter((item) => item.kind === 'comparison' || item.kind === 'main_check').map((item) => [item.priority, item.title]))
    .toEqual([['normal', 'The main branch check is failing'], ['normal', 'Bugfix']]);
  const mainCheck = () => load(engine).items.find((item) => item.kind === 'main_check');
  const first = mainCheck()!.occurrence;
  db.exec("INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('second', 'failed', 47)");
  expect(mainCheck()).toMatchObject({ occurrence: first, subtitle: 'At commit second' }); // still the same failure
  db.exec("INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('fixed', 'passed', 48), ('third', 'failed', 49)");
  expect(mainCheck()).toMatchObject({ occurrence: 'third' });
  const month = 30 * 24 * 60 * 60 * 1000;
  expect(load(engine, month + 60).items.map((item) => item.kind).sort())
    .toEqual(['approval', 'main_check', 'playbook', 'question', 'release', 'release', 'release', 'slice']);
  expect(inboxStanding(engine.conn, 'comparison', id(40), month + 60)).toBeNull();
  // Low history leaves after a week, while work still to ship or merge keeps the month.
  const week = 7 * 24 * 60 * 60 * 1000;
  db.exec("UPDATE releases SET released_at = 55, state = 'released' WHERE id = 'held'");
  const delivered = (now: number) => load(engine, now).items.filter((item) => item.priority === 'low').map((item) => item.badge).sort();
  expect(delivered(week + 50)).toEqual(['Quick task', 'Shipped']);
  expect(delivered(week + 60)).toEqual([]);
  db.exec(`UPDATE slices SET pr_state = 'open' WHERE id = '${id(13)}'`);
  expect(load(engine, week + 60).items.map((item) => item.badge)).toContain('Awaiting merge');
});

test('a release names its version once, and a shipped one does not repeat its badge', () => {
  const engine = seeded();
  const { db } = engine.conn;
  const release = (title: string, version: string) => {
    db.prepare("UPDATE releases SET milestone_id = NULL, title = ?, version = ? WHERE id = 'held'").run(title, version);
    const item = load(engine).items.find((each) => each.releaseId === 'held')!;
    return [item.title, item.subtitle];
  };
  expect(release('v3.91.1', 'v3.91.1')).toEqual(['v3.91.1', 'Release is on hold']);
  expect(release('Relay v3.91.1', '3.91.1')[0]).toBe('Relay v3.91.1');
  expect(release('Relay 3.91', '3.9')[0]).toBe('Relay 3.91 3.9');
  db.exec("UPDATE releases SET released_at = 55, state = 'released' WHERE id = 'held'");
  expect(release('v3.91.1', 'v3.91.1')).toEqual(['v3.91.1', '']);
  expect(release('Inbox', 'v3.91.1')).toEqual(['Inbox v3.91.1', '']);
});

test('a release keeps its snooze through edits to its notes or version, until a step is tried again', () => {
  const engine = seeded();
  const { db } = engine.conn;
  const release = () => load(engine).items.find((item) => item.releaseId === 'held');
  db.exec(`INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('release', 'held', '${release()!.occurrence}', 5000)`);
  db.exec("UPDATE releases SET notes = 'New', version = '2.0', updated_at = 900 WHERE id = 'held'");
  expect(release()).toBeUndefined();
  db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, release_id, created_at, updated_at) VALUES ('r', 'o', '{}', 'active', 'release', 'held', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('d', 'r', 'publish', 'command', 'running', 1, 1)`);
  expect(release()).toMatchObject({ readAt: null });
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

test('what one client marks done, snoozes or answers is listed for every other, which can take it back', async () => {
  const engine = seeded();
  const act = (op: 'archive' | 'unarchive', kind: string, entityId: string, occurrence: string) => rpc(engine, 'chat.inbox', { op, kind, entityId, occurrence });
  await act('archive', 'completion', id(13), '50');
  await rpc(engine, 'chat.inbox', { op: 'snooze', until: 5000, kind: 'slice', entityId: id(10), occurrence: 'needs_decision:80' });
  new ItemPayloads(engine.conn, engine.blobs, () => 300).write(2, '{"title":"Run it","questionKind":"approval","state":"answered","answer":"Yes"}');

  const other = load(engine);
  expect(other.done).toMatchObject([{ how: 'answered', answer: 'Yes', at: 300, item: { title: 'Run it' } }, { how: 'answered', item: { title: 'Done' } }, { how: 'done', item: { title: 'Quick fix', occurrence: '50' } }]);
  expect(other.snoozed).toMatchObject([{ until: 5000, item: { title: 'Held build' } }]);
  await act('unarchive', 'completion', id(13), other.done[2]!.item.occurrence);
  expect(listed(load(engine))).toContain('low completion Quick fix');
  expect(load(engine).done.map(({ how }) => how)).toEqual(['answered', 'answered']);
});

test('no live blocker can be marked done, though each can be snoozed', async () => {
  const engine = seeded();
  const blockers = load(engine).items.filter((item) => item.canDismiss === false);
  expect(blockers.map((item) => item.kind)).toEqual(['question', 'approval', 'slice', 'release', 'playbook', 'release', 'release']);
  for (const { kind, entityId, occurrence } of blockers) {
    await expect(rpc(engine, 'chat.inbox', { op: 'archive', kind, entityId, occurrence })).rejects.toThrow('cannot be marked done');
    await rpc(engine, 'chat.inbox', { op: 'snooze', kind, entityId, occurrence, until: 5000 });
  }
  expect(load(engine).done.filter(({ how }) => how === 'done')).toEqual([]);
  expect(load(engine).snoozed).toHaveLength(blockers.length);
});

test('a snoozed item returns to the live view when it comes due, with nothing written', async () => {
  const engine = seeded();
  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('question', '1', '100:1', 5000)");
  vi.useFakeTimers({ now: 1000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const sent: EngineToServer[] = [];
    const session = new EngineSession({ conn: engine.conn, blobs: engine.blobs, version: '3.0.0', send: (message) => sent.push(message), onClosed: () => undefined });
    await session.receive({ type: 'view.sub', subId: 's', view: { name: 'inbox', projectId: 'p' } });
    const asked = () => (sent.findLast((message): message is ViewPatch => message.type === 'view.patch')!.view.value as ProjectInbox).items.some((item) => item.title === 'Ship it?');
    vi.advanceTimersByTime(3999);
    await new Promise(setImmediate);
    expect(asked()).toBe(false);
    vi.advanceTimersByTime(1);
    await new Promise(setImmediate);
    expect(asked()).toBe(true);
    await session.drain();
  } finally {
    vi.useRealTimers();
  }
});

/** Puts approval card `payload` up in the asking chat as `approval-tools` posts it, with `n` as its id and time. */
function approvalCard(engine: Engine, n: number, payload: Record<string, unknown>): void {
  engine.conn.db.prepare(`INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES (?1, ?2, 'card' || ?1, ?1, 'question', ?1, ?1)`).run(n, ASKING);
  new ItemPayloads(engine.conn, engine.blobs, () => n).write(n, JSON.stringify({ questionKind: 'approval', state: 'open', ...payload }));
}
const needing = (inbox: ProjectInbox): string[] => inbox.items.filter((item) => isBlockingAlert(item.alertKey)).map((item) => `${item.kind} ${item.title}`);

test('upgrading old blob approvals folds current waits once, keeps a changed gate and preserves card times', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-inbox-'));
  try {
    const conn = openConnection(join(dir, 'project.db'));
    try {
      migrate(conn, PROJECT_MIGRATIONS.slice(0, 41));
      seed(conn);
      const blobs = new BlobStore(join(dir, 'blobs'));
      const add = conn.prepare(`INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
        VALUES (?1, ?2, 'old' || ?1, ?1, 'question', ?3, 1, ?1)`);
      const link = conn.prepare('INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)');
      const oldCard = (n: number, title: string, kind: string, target: number, facts: object) => {
        const card = { title, questionKind: 'approval', state: 'open', binding: { kind, id: id(target) }, approval: { settledAt: null } };
        const blob = blobs.put(JSON.stringify({ ...card, approval: { ...card.approval, ...facts, args: { note: 'x'.repeat(9000) } } }));
        add.run(n, ASKING, JSON.stringify(card));
        link.run(n, blob.hash, blob.sizeBytes);
      };
      oldCard(210, 'Hold', 'slice', 10, { hold: { code: 'needs_decision', since: 80 } });
      oldCard(211, 'Old gate', 'playbook', 20, { gate: { gateStep: 'sign-off', revision: 1 } });
      oldCard(212, 'Ship', 'release', 900, { releaseId: 'gate' });
    } finally {
      conn.db.close();
    }
    const engine = testEngine({}, undefined, undefined, undefined, dir);
    try {
      const reads = vi.spyOn(engine.blobs, 'read');
      backfillQuestionSummaries(engine.conn, engine.blobs);
      const inbox = load(engine);
      expect(reads).not.toHaveBeenCalled();
      expect(needing(inbox)).toEqual(['approval Ship', 'approval Old gate', 'approval Hold', 'question Ship it?', 'approval Run it', 'release Train', 'playbook Audit', 'release Train']);
      expect(inbox.items.slice(0, 3).map((item) => item.occurrence)).toEqual(['212:1', '211:1', '210:1']);
    } finally {
      await engine.remove();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an approval card stands for the very hold, gate or release it asks about, hidden or not, and for nothing else', async () => {
  const engine = seeded();
  const count = () => needing(load(engine)).length;
  const before = count();
  const hold = { runId: null, code: 'needs_decision', since: 80 };
  const bindings = [{ kind: 'slice', id: id(10) }, { kind: 'slice', id: id(12) }];
  approvalCard(engine, 200, { title: 'Earlier hold', binding: bindings[0], approval: { bindings: bindings.slice(0, 1), hold: { ...hold, since: 79 } } });
  approvalCard(engine, 201, { title: 'Two builds', approval: { bindings, hold } });
  approvalCard(engine, 202, { title: 'Earlier gate', binding: { kind: 'playbook', id: id(20) }, approval: { gate: { gateStep: 'sign-off', revision: 1 } } });
  approvalCard(engine, 203, { title: 'Earlier release', binding: { kind: 'release', id: id(900) }, approval: { releaseId: 'gone' } });
  expect(needing(load(engine))).toEqual(expect.arrayContaining(['slice Held build', 'playbook Audit', 'release Inbox']));
  expect(count()).toBe(before + 4);

  approvalCard(engine, 210, { title: 'Settle hold', binding: bindings[0], approval: { args: { note: 'x'.repeat(9000) }, bindings: bindings.slice(0, 1), hold } }); // kept in blobs/
  approvalCard(engine, 211, { title: 'Settle gate', binding: { kind: 'playbook', id: id(20) }, approval: { gate: { gateStep: 'sign-off', revision: 0 } } });
  approvalCard(engine, 212, { title: 'Release it', binding: { kind: 'release', id: id(900) }, approval: { releaseId: 'gate' } });
  const folded = ['Release it', 'Settle gate', 'Settle hold', 'Earlier release', 'Earlier gate', 'Two builds', 'Earlier hold'].map((title) => `approval ${title}`);
  const others = ['question Ship it?', 'approval Run it', 'release Train', 'release Train'];
  expect(needing(load(engine))).toEqual([...folded, ...others]);
  expect(load(engine).items.find((item) => item.title === 'Settle hold')).toMatchObject({ sliceId: id(10) });
  expect(count()).toBe(before + 4); // the three new cards take the place of the build, the gate and the release they ask about

  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('approval', '210', '210:2', 2000), ('approval', '211', '211:2', 2000)");
  expect(needing(load(engine))).toEqual([...folded.filter((title) => !/Settle/.test(title)), ...others]);
  approvalCard(engine, 213, { title: 'Ship later', binding: { kind: 'release', id: 'later' }, approval: { releaseId: 'later' } }); // bound by the release itself
  expect(needing(load(engine)).filter((title) => title === 'release Train')).toHaveLength(1);
  expect(load(engine).items.find((item) => item.title === 'Ship later')).toMatchObject({ releaseId: 'later', actions: [{ verb: 'approve', cardId: 213 }, { label: 'Open release' }] });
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

test('a second client can restore an archived question past 50 newer answers and an empty page of stale archives', async () => {
  const engine = seeded();
  const ref = { kind: 'question', entityId: '1', occurrence: '100:1' };
  // A question can no longer be marked done; state kept from before is still listed and can be taken back.
  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at) VALUES ('question', '1', '100:1', 42)");
  askMany(engine, 1001, 1050, () => false);
  engine.conn.db.exec(`UPDATE items SET payload_json = json_set(payload_json, '$.state', 'answered') WHERE id >= 1001`);
  const other = load(engine);
  expect(other.done.filter(({ how }) => how === 'answered')).toHaveLength(50);
  expect(other.done.at(-1)).toMatchObject({ how: 'done', item: ref });

  engine.conn.db.exec(`INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at)
    SELECT 'question', id, 'stale', 900 FROM items WHERE id >= 1001`);
  const first = load(engine);
  expect(first.done.some(({ how }) => how === 'done')).toBe(false);
  expect(first.more).toMatchObject([{ source: 'archived' }]);
  const next = load(engine, 1000, first.more[0]);
  expect(next.done).toMatchObject([{ how: 'done', item: ref }]);
  const { kind, entityId, occurrence } = next.done[0]!.item;
  await rpc(engine, 'chat.inbox', { op: 'unarchive', kind, entityId, occurrence });
  expect(listed(load(engine))).toContain('high question Ship it?');
});

test('passes over pages of hidden items to what is still open, and says where to carry on when it stops', () => {
  const engine = seeded();
  askMany(engine, 1001, 1150, () => true);
  const first = load(engine);
  expect(first).toMatchObject({ counts: { high: 8, normal: 3, low: 1 }, more: [{ source: 'snoozed' }] });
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

test('the head counts every open question past what it carries, without the hidden ones, and follows one that no listing reaches', () => {
  const engine = seeded();
  askMany(engine, 1001, 1125, (n) => n % 5 === 0);
  const source = inboxHeadSource(engine.conn, () => 1000);
  const head = source.load();
  // every High item rides along, snoozed ones too, beside the 4 others
  expect([head.items.filter((item) => item.priority === 'high').length, head.items.length]).toEqual([69, 73]);
  expect(head.counts).toEqual({ high: 108 }); // 100 of the 125, and the 5 seeded
  engine.conn.db.exec(`UPDATE items SET payload_json = '{"title":"Q1001","state":"answered"}' WHERE id = 1001`);
  expect(source.update(head, new Map([['question_cards', new Set([1001])]])).counts.high).toBe(107);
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
  const counts = { high: 173 };
  const few = behind(1001, 1600, () => source.load());
  expect(few.counts).toEqual(counts);
  expect(few.statements).toBe(22); // five pages of questions, one of each other source, and four counts
  expect(few.rows).toBeLessThanOrEqual(1000);
  source.load();
  const plans = reads.filter(({ sql }) => sql.includes('count(*) FILTER')).flatMap(({ sql }) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(({ detail }) => detail));
  expect(plans.filter((detail) => /^SEARCH .*_recent/.test(detail))).toHaveLength(4);
  expect(plans.filter((detail) => /^SCAN (?!CONSTANT)|TEMP B-TREE|AUTOMATIC/.test(detail))).toEqual([]);

  const head = source.load();
  cost();
  expect(behind(1601, 6000, () => source.update(head, new Map([['inbox_state', new Set(['1601'])]])))).toEqual(few);
  db.exec("UPDATE inbox_state SET archived_at = NULL WHERE entity_id = '1001'"); // past every page read
  expect(source.update(head, new Map([['sessions', new Set([ASKING])]])).counts.high).toBe(counts.high + 1);
  expect(cost().statements).toBeLessThanOrEqual(few.statements);
});

test('lists triggers by when their result came, and reads no row of those already read or of finished work that cannot ship', () => {
  const engine = seeded();
  engine.conn.db.exec("UPDATE releases SET released_at = 1, state = 'released'; UPDATE slices SET pr_state = 'open'");
  const trigger = engine.conn.db.prepare(`INSERT INTO workflow_triggers (id, workflow_slug, cron_expr, objective, created_at, updated_at, name, last_read_at)
    VALUES (?, 'audit', '0 0 * * *', 'o', ?, 1, ?, ?)`);
  const run = engine.conn.db.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at, trigger_id)
    VALUES (?, 'o', '{}', 'completed', 'thinking', 1, 1, ?, ?)`);
  const slice = engine.conn.db.prepare("INSERT INTO slices (id, title, position, state, pr_state, created_at, updated_at) VALUES (?, 'PR', 1, 'completed', 'open', 1, 1)");
  engine.conn.transaction(() => {
    for (let n = 0; n < 600; n += 1) {
      trigger.run(id(4000 + n), 100 + n, `T${n}`, n < 60 ? null : 9000);
      run.run(id(5000 + n), 100 + n, id(4000 + n));
      slice.run(id(6000 + n));
    }
  });
  engine.conn.db.prepare('UPDATE runs SET ended_at = 8000 WHERE id = ?').run(id(5000)); // the oldest trigger's run ends last

  const { conn, reads } = watched(engine);
  const inbox = inboxSource(conn, () => 1000).load();
  const results = inbox.items.filter((item) => item.kind === 'trigger').map((item) => item.title);
  expect([results.length, ...results.slice(0, 2)]).toEqual([50, 'T0', 'T59']);
  expect(inbox.more.map((cursor) => cursor.source)).toEqual(['finishedPlaybook', 'trigger', 'completion']); // triggered runs are passed over a bounded number at a time
  expect(reads.find(({ sql }) => sql.includes('workflow_triggers_unread'))?.rows).toBe(61); // the unread ones alone
    expect(reads).toHaveLength(24); // one statement a source, four more past triggered runs, three counts and three for what was set aside
});

test('every read seeks its index in order, with no scan, sort or blob', () => {
  const engine = seeded();
  const { conn, reads } = watched(engine);
  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at) VALUES ('question', '1', '100:1', 1), ('slice', 'x', 'x', 1), ('completion', 'x', 'x', 1)");
  inboxSource(conn, () => 1).load();
  const params = (sql: string) => [1, 'x'].slice(0, sql.split('?').length - 1);
  const plans = reads.flatMap(({ sql }) => (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params(sql)) as { detail: string }[]).map((row) => row.detail));
  expect(plans.filter((detail) => /^SCAN (?!CONSTANT|json_each)|TEMP B-TREE|AUTOMATIC/.test(detail))).toEqual([]);
  expect(reads.map(({ sql }) => sql).join()).not.toContain('item_blobs');
});

test('the live view runs nothing for streamed chat text, and for any other commit reads only the sources it can alter', async () => {
  const engine = seeded();
  await engine.session.receive({ type: 'view.sub', subId: 's', view: { name: 'inbox', projectId: 'p' } });
  const patches = () => engine.sent.filter((message): message is ViewPatch => message.type === 'view.patch');
  const prepare = vi.spyOn(engine.conn, 'prepare');
  /** How many Inbox statements `work` led to, and how many patches were sent by then. */
  const after = async (work: () => void): Promise<[number, number]> => {
    prepare.mockClear();
    work();
    await new Promise(setImmediate);
    return [prepare.mock.calls.filter(([sql]) => sql.includes('JOIN inbox_state')).length, patches().length];
  };
  const touch = (table: string, entityId: string) => () => engine.conn.transaction(() => engine.conn.changed(table, entityId));
  const payloads = new ItemPayloads(engine.conn, engine.blobs, () => 300);

  payloads.write(5, '{"text":"a"}', { streaming: true });
  await new Promise(setImmediate);
  const writeAlone = await after(() => payloads.write(5, '{"text":"ab"}', { streaming: true }));
  expect(writeAlone).toEqual([0, 1]);
  expect(prepare.mock.calls.filter(([sql]) => /^\s*SELECT/.test(sql) && /\bitems\b/.test(sql))).toEqual([]); // nor any look at what was written

  expect(await after(touch('runs', id(23)))).toEqual([7, 1]); // unread chats too, as a reply may report the run
  expect(await after(touch('sessions', LEAD))).toEqual([6, 1]);
  expect(await after(() => payloads.write(1, '{"title":"Ship it?","state":"answered"}'))).toEqual([6, 2]);
});

test('a held build shows again once the chat asking about it is archived, though its card was snoozed', () => {
  const engine = seeded();
  approvalCard(engine, 210, { title: 'Settle hold', binding: { kind: 'slice', id: id(10) }, approval: { hold: { code: 'needs_decision', since: 80 } } });
  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('approval', '210', '210:2', 2000)");
  const source = inboxSource(engine.conn, () => 1000);
  const current = source.load();
  expect(needing(current)).not.toContain('slice Held build');
  engine.conn.db.prepare('UPDATE sessions SET archived_at = 1 WHERE id = ?').run(ASKING);
  expect(needing(source.update(current, new Map([['sessions', new Set([ASKING])]])))).toContain('slice Held build');
});

/** A raised Check Health alert, as `evaluateCheckHealth` keeps it. */
const raise = (conn: SqlConnection): void => void conn.db.prepare("INSERT INTO standing_consents (key, label, value, created_at) VALUES ('health:checks', 'Check health alert', ?, 900)")
  .run(JSON.stringify({ raisedAt: 900, health: { waits: [], slowdowns: [], flakes: [{ file: 'a.test.ts', slices: 3, lastSeenAt: 900 }] } }));
const alerts = (engine: Engine) => load(engine).items.filter((item) => item.kind === 'checks');

test('a raised check alert is one card, snoozable until tomorrow, which "Not now" takes down without starting anything', async () => {
  const engine = seeded();
  expect(alerts(engine)).toEqual([]);
  raise(engine.conn);
  expect(alerts(engine)).toMatchObject([{ priority: 'normal', title: 'Your checks could run better', subtitle: '1 flaky test file', occurrence: '900' }]);
  expect(inboxHeadSource(engine.conn, () => 1000).load().items.filter((item) => item.kind === 'checks')).toHaveLength(1);
  await rpc(engine, 'chat.inbox', { op: 'snooze', kind: 'checks', entityId: 'health:checks', occurrence: '900', until: 90_000 });
  expect(alerts(engine)).toEqual([]);
  await rpc(engine, 'chat.inbox', { op: 'unsnooze', kind: 'checks', entityId: 'health:checks', occurrence: '900' });
  expect(alerts(engine)).toHaveLength(1);
  await rpc(engine, 'chat.inbox', { op: 'snoozeChecks' });
  expect(alerts(engine)).toEqual([]);
  expect(engine.conn.db.prepare("SELECT count(*) AS n FROM slices WHERE workflow_slug = 'bugfix'").get()).toEqual({ n: 0 });
});

test('"Fix it" starts one reviewed build held to the safety rules, and "Ask Lead" only fills the message box', async () => {
  const build = vi.fn<RpcHandlerMap['pipeline.build']>(() => Promise.resolve({ queued: [] }));
  const engine = testEngine({ 'pipeline.build': build });
  engines.push(engine);
  const bugfix = { id: id(70), ...DEFAULT_WORKFLOW_TEMPLATES.bugfix };
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [bugfix], catalog: [] });
  raise(engine.conn);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const draft = () => engine.conn.db.prepare('SELECT draft_text AS text FROM sessions WHERE id = ?').get(sessionId) as { text: string };
  await rpc(engine, 'chat.inbox', { op: 'askChecks', sessionId });
  await rpc(engine, 'chat.inbox', { op: 'askChecks', sessionId });
  expect(draft().text.match(/Check Health findings/g)).toHaveLength(1);
  expect(build).not.toHaveBeenCalled();

  const { sliceId } = await rpc(engine, 'chat.inbox', { op: 'fixChecks' });
  expect(build).toHaveBeenCalledExactlyOnceWith({ target: 'slice', sliceId });
  const slice = engine.conn.db.prepare('SELECT workflow_slug AS workflow, spec_markdown AS spec, milestone_id AS milestone FROM slices WHERE id = ?').get(sliceId!) as { workflow: string; spec: string; milestone: null };
  expect(slice).toMatchObject({ workflow: 'bugfix', milestone: null });
  for (const rule of [/critical guard/, /must not drop silently/, /matched timings/]) expect(slice.spec).toMatch(rule);
  expect(alerts(engine)).toEqual([]);
  await expect(rpc(engine, 'chat.inbox', { op: 'fixChecks' })).rejects.toThrow('no check alert');
  await expect(rpc(engine, 'chat.inbox', { op: 'askChecks', sessionId })).rejects.toThrow('no check alert');
});

test('counts Normal and Low exactly past the page, and clears one of them on every page without touching what waits or is snoozed', async () => {
  const engine = seeded();
  const { db } = engine.conn;
  const slice = db.prepare("INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES (?, 'Q', 1, 'completed', 1, ?)");
  engine.conn.transaction(() => {
    for (let n = 0; n < 60; n += 1) slice.run(`done-${n}`, 900 - n);
  });
  const source = () => load(engine);
  const before = source();
  expect(before.counts).toMatchObject({ high: 8, low: 61 }); // with the seeded quick fix
  expect(before.items.filter((item) => item.priority === 'low')).toHaveLength(50);

  const [first, second] = before.items.filter((item) => item.priority === 'low');
  await rpc(engine, 'chat.inbox', { op: 'archive', kind: first!.kind, entityId: first!.entityId, occurrence: first!.occurrence });
  expect(source().counts.low).toBe(60);
  await rpc(engine, 'chat.inbox', { op: 'snooze', until: 5000, kind: second!.kind, entityId: second!.entityId, occurrence: second!.occurrence });

  expect(await rpc(engine, 'chat.inbox', { op: 'archivePriority', priority: 'low' })).toMatchObject({ archived: 59 });
  const cleared = load(engine);
  expect(cleared.counts).toEqual({ ...before.counts, low: 0 });
  expect(cleared.snoozed.map(({ item }) => item.entityId)).toEqual([second!.entityId]);
  expect(db.prepare('SELECT count(*) AS n FROM inbox_state WHERE archived_at IS NOT NULL').get()).toEqual({ n: 60 });

  await rpc(engine, 'chat.inbox', { op: 'archivePriority', priority: 'normal' });
  expect(load(engine).counts).toEqual({ high: 8, normal: 0, low: 0 });
});
