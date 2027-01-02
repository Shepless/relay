import { DEFAULT_WORKFLOW_TEMPLATES, encodeSurfaceDetails, inboxDestination, isBlockingAlert, type EngineToServer, type InboxCursor, type ProjectInbox, type RpcHandlerMap, type ViewPatch } from '@relay-v3/contract';
import { backfillQuestionSummaries, BlobStore, ItemPayloads, migrate, openConnection, openProjectDatabase, PROJECT_MIGRATIONS, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { afterEach, expect, test, vi, afterAll, beforeAll, describe } from 'vitest';
import { composeTools } from '../../src/tools/actions';
import { approvalTools, executeApproval } from '../../src/tools/approval-tools';
import { HostBridge } from '../../src/tools/preview';
import { captureMail } from '../../src/pipeline/mail';
import { findReply, recordReply } from '../../src/views/chat-writes';
import { EngineSession } from '../../src/index';
import { rpc, testEngine } from '../_helpers/views';
import { inboxHeadSource, inboxSource, inboxStanding } from '../../src/views/inbox';
import { baselineSource } from '../../src/views/settings-handlers';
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
const later = 31 * 24 * 60 * 60 * 1000;
const load = (engine: Engine, now = 1000, after?: InboxCursor): ProjectInbox => inboxSource(engine.conn, () => now, after).load();
const listed = (inbox: ProjectInbox): string[] => inbox.items.map((item) => `${item.priority} ${item.kind} ${item.title}`);

test('held builds open without a code attachment and offer only the action for their cause', () => {
  const engine = seeded();
  const update = engine.conn.prepare('UPDATE slices SET hold_code = ? WHERE id = ?');
  const open = { verb: 'open', label: 'Open' };
  const ask = { verb: 'ask_lead', label: 'Ask Lead' };
  for (const [code, actions] of Object.entries({
    waiting_owner: [open],
    owner_requested: [open],
    needs_decision: [open],
    escalation_exhausted: [open, ask],
    merge_failed: [open, ask],
    no_model: [{ verb: 'open_settings', label: 'Open Subscriptions', section: 'subscriptions' }, open],
    no_reviewer: [{ verb: 'open_settings', label: 'Edit workflow', section: 'workflows' }, open],
    check_did_not_run: [open, { verb: 'retry', label: 'Try again' }],
  })) {
    update.run(code, id(10));
    const item = load(engine).items.find(each => each.kind === 'slice');
    expect(item?.actions, code).toEqual(actions);
    expect(item, code).not.toHaveProperty('attachment');
  }
});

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

test('a failed run says why it stopped, from its card, else its failed step, else what it was for, however Lead was told', () => {
  const engine = seeded();
  const { db } = engine.conn;
  const failed = () => load(engine).items.find((item) => item.entityId === id(21));
  expect(failed()?.subtitle).toBe('Failed: Look into it');
  db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, summary, created_at, updated_at, ended_at)
    VALUES ('d', '${id(21)}', 'think', 'agent', 'ended', 'failed', 'The model ran out of quota', 1, 1, 1)`);
  expect(failed()?.subtitle).toBe('Failed: The model ran out of quota');
  db.exec(`UPDATE runs SET pipeline_json = '{"title":"Audit","initiatedBy":"lead"}', lead_session_id = '${LEAD}' WHERE id = '${id(21)}';
    INSERT INTO agent_mail (run_id, recipient_session_id, kind, body, created_at, read_at) VALUES ('${id(21)}', '${LEAD}', 'report', 'done', 41, 42)`);
  const card = JSON.stringify({ noticeKind: 'playbook_run', text: JSON.stringify({ error: 'Step think failed: no working copy' }) });
  db.prepare("INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES (?, ?, 9, 'notice', ?, 1, 1)")
    .run(LEAD, `playbook:${id(21)}`, card);
  expect(failed()).toMatchObject({ subtitle: 'Failed: Step think failed: no working copy', sessionId: LEAD });
});

test('only a reminder that came due is listed of all a chat says, and a later report never buries it', async () => {
  const engine = testEngine({}, undefined, undefined, undefined, path => {
    const conn = openProjectDatabase(path);
    seed(conn);
    remind(conn);
    conn.db.exec(`UPDATE sessions SET stopped_by_owner = 1, last_notify_ordinal = 0 WHERE id = '${LEAD}';
      INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) VALUES ('${LEAD}', 'reminder', 'Legacy reminder', 6)`);
    return conn;
  });
  engines.push(engine);
  const { db } = engine.conn;
  const chats = () => load(engine).items.filter((item) => item.kind === 'chat').map((item) => item.entityId);
  /** Lead's turn `n`, a reply to mail of `kind` when given one, urgent then. */
  const reply = (n: number, kind?: 'reminder' | 'report') => {
    db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (${n}, '${LEAD}', ${n}, 'system', 'done', 90);
      INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES ('${LEAD}', ${n}, 'r${n}', ${n}, 'assistant_message', '{"text":"a"}', 90, 90);
      UPDATE sessions SET last_urgent_ordinal = ${kind ? n : 'last_urgent_ordinal'}, last_notify_ordinal = ${n} WHERE id = '${LEAD}'`);
    if (kind) db.prepare('INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, wake_turn_id) VALUES (?, ?, ?, 80, ?)').run(LEAD, kind, 'b', n);
  };
  const current = () => load(engine, later).items.filter(item => item.sessionId === LEAD);
  const legacy = [{ kind: 'chat', occurrence: '1', subtitle: 'Legacy reminder' }];
  expect(current()).toMatchObject(legacy);
  db.exec(`UPDATE sessions SET stopped_by_owner = 0 WHERE id = '${LEAD}'`);
  reply(10);
  db.exec(`UPDATE agent_mail SET wake_turn_id = 10, read_at = 90 WHERE recipient_session_id = '${LEAD}';
    UPDATE sessions SET last_urgent_ordinal = 10 WHERE id = '${LEAD}'`);
  expect(current()).toMatchObject(legacy);
  await rpc(engine, 'chat.inbox', { op: 'markRead', kind: 'chat', entityId: LEAD, occurrence: '1' });
  expect(current()).toEqual([]);
  reply(11);
  reply(12, 'report');
  expect(chats()).toEqual([REMINDED]);
  reply(13, 'reminder');
  const standing = () => inboxStanding(engine.conn, 'chat', LEAD, later);
  expect(standing()?.occurrence).toBe('13');
  reply(14, 'report');
  expect(standing()?.occurrence).toBe('13');
  expect(chats()).toEqual([LEAD, REMINDED]);
  await rpc(engine, 'chat.inbox', { op: 'archive', kind: 'chat', entityId: LEAD, occurrence: '13' });
  reply(15, 'report');
  expect(chats()).toEqual([REMINDED]);

  db.exec(`UPDATE sessions SET stopped_by_owner = 1 WHERE id = '${LEAD}'`);
  const mail = engine.conn.transaction(() => captureMail(engine.conn, { kind: 'reminder.due', scope: 'lead' }, 'check', {
    eventKey: 'check:100', to: LEAD, body: 'Check the deploy', at: 100,
  }, engine.blobs));
  expect(current()).toMatchObject([{ kind: 'chat', occurrence: '16', subtitle: 'Check the deploy' }]);
  db.exec(`UPDATE sessions SET stopped_by_owner = 0, wake_failures = 10 WHERE id = '${LEAD}'`);
  reply(17, 'report');
  expect(standing()?.occurrence).toBe('16');
  db.prepare('UPDATE agent_mail SET wake_turn_id = 17 WHERE id = ?').run(mail);
  db.exec(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES ('${LEAD}', 17, 'decision', 18, 'question', '{"state":"open","title":"Deploy?"}', 101, 101)`);
  reply(19, 'report');
  expect(current()).toMatchObject([{ kind: 'question', title: 'Deploy?' }]);
  db.exec(`UPDATE sessions SET last_read_ordinal = 16 WHERE id = '${LEAD}'`);
  expect(standing()).toBeNull();
});

test('a pairing reply or question is one entry that opens its workspace and clears once read, answered or discarded', async () => {
  const engine = seeded();
  const { db } = engine.conn;
  const PAIRED = id(71);
  db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at)
      VALUES ('${PAIRED}', 'Pair', 'claude', 'Fix the sidebar', 'idle', 1, 50);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('${PAIRED}', 1);
    INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (70, '${PAIRED}', 1, 'system', 'done', 1)`);
  const entries = () => load(engine, later).items.filter((item) => item.entityId === PAIRED);
  const mail = engine.conn.transaction(() => captureMail(engine.conn, { kind: 'reminder.due', scope: 'conversation' }, 'sidebar', {
    eventKey: 'sidebar:1', to: PAIRED, body: 'Check the sidebar', at: 1,
  }, engine.blobs));
  expect(entries()).toMatchObject([{ occurrence: '1', subtitle: 'Check the sidebar' }]);
  await rpc(engine, 'chat.inbox', { op: 'archive', kind: 'chat', entityId: PAIRED, occurrence: '1' });
  db.prepare('UPDATE agent_mail SET wake_turn_id = 70, read_at = 2 WHERE id = ?').run(mail);
  db.exec(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES ('${PAIRED}', 70, 'wake', 2, 'assistant_message', '{"text":"Due"}', 2, 2)`);
  engine.conn.transaction(() => recordReply(engine.conn, findReply(engine.conn, PAIRED, 70)!, 'Due'));
  expect(entries()).toEqual([]);
  db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (71, '${PAIRED}', 2, 'owner', 'done', 1);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES ('${PAIRED}', 71, 'reply', 3, 'assistant_message', '{"text":"Which colour should the badge be?"}', 1, 50)`);
  const reply = findReply(engine.conn, PAIRED, 71)!;
  const notify = () => engine.conn.transaction(() => recordReply(engine.conn, reply, 'Which colour should the badge be?'));
  expect([notify(), notify()]).toEqual([true, false]);
  expect(db.prepare("SELECT subject, occurrence FROM domain_events WHERE kind = 'pair.replied' ORDER BY occurrence").all())
    .toEqual([{ subject: PAIRED, occurrence: '2' }, { subject: PAIRED, occurrence: '3' }]);
  expect(entries()).toHaveLength(1);
  expect(entries()[0]).toMatchObject({ kind: 'chat', occurrence: '3', sessionId: PAIRED, paired: true, badge: 'Pairing reply', subtitle: 'Which colour should the badge be?' });
  expect(inboxDestination(entries()[0]!)).toEqual({ to: 'worktree', sessionId: PAIRED });
  db.exec(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (77, '${PAIRED}', 71, 'q77', 9, 'question', '{"title":"Blue or green?","state":"open"}', 1, 120)`);
  const asked = () => load(engine).items.filter((item) => item.sessionId === PAIRED && item.kind === 'question');
  expect(entries()).toEqual([]);
  expect(inboxDestination(asked()[0]!)).toEqual({ to: 'worktree', sessionId: PAIRED });
  new ItemPayloads(engine.conn, engine.blobs, () => 130).write(77, '{"title":"Blue or green?","state":"answered","answer":"Blue"}');
  expect(asked()).toHaveLength(0);
  db.exec(`UPDATE sessions SET last_read_ordinal = 3 WHERE id = '${PAIRED}'`);
  expect(entries()).toHaveLength(0);
  db.exec(`UPDATE sessions SET last_urgent_ordinal = 4, last_notify_ordinal = 4 WHERE id = '${PAIRED}'`);
  expect(entries()).toHaveLength(1);
  db.exec(`UPDATE worktree_sessions SET discarded_at = 60 WHERE session_id = '${PAIRED}'`);
  expect(entries()).toHaveLength(0);
});

test('unresolved failures, unread reminders and blockers stay beyond 30 days', () => {
  const engine = seeded();
  expect(load(engine, later).items.map((item) => item.kind).sort())
    .toEqual(['approval', 'baseline', 'chat', 'playbook', 'playbook', 'question', 'release', 'release', 'release', 'slice']);
  const failure = () => inboxStanding(engine.conn, 'playbook', id(21), later);
  engine.conn.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run(later, id(21));
  expect(failure()?.occurrence).toBe('Failed:40');
  engine.conn.prepare("UPDATE runs SET state = 'completed' WHERE id = ?").run(id(21));
  expect(failure()).toBeNull();
});

test('a release names its version once', () => {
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
  db.prepare("UPDATE step_dispatches SET state = 'ended', outcome = 'failed', ended_at = 2, last_error = ? WHERE id = 'd'")
    .run(encodeSurfaceDetails('The release command failed', '/private/log', ['FAIL build']));
  expect(release()?.subtitle).toBe('The release command failed');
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

test('a snooze can be lifted from any client, and nothing done, answered or resolved piles up as history', async () => {
  const engine = seeded();
  const slice = { kind: 'slice', entityId: id(10), occurrence: 'needs_decision:80' };
  await rpc(engine, 'chat.inbox', { op: 'snooze', until: 5000, ...slice });
  expect(load(engine).snoozed).toMatchObject([{ until: 5000, item: { title: 'Held build' } }]);
  await rpc(engine, 'chat.inbox', { op: 'unsnooze', ...slice });
  expect(listed(load(engine))).toContain('high slice Held build');

  await rpc(engine, 'chat.inbox', { op: 'archive', kind: 'playbook', entityId: id(21), occurrence: 'Failed:40' });
  new ItemPayloads(engine.conn, engine.blobs, () => 300).write(2, '{"title":"Run it","questionKind":"approval","state":"answered","answer":"Yes"}');
  const after = load(engine);
  expect(after.items.map((item) => item.entityId)).not.toContain(id(21));
  expect(after.items.map((item) => item.title)).not.toContain('Run it');
  expect(after.snoozed).toEqual([]);
});

test('no live blocker can be marked done, though each can be snoozed', async () => {
  const engine = seeded();
  const blockers = load(engine).items.filter((item) => item.canDismiss === false);
  expect(blockers.map((item) => item.kind)).toEqual(['question', 'approval', 'slice', 'release', 'playbook', 'release', 'release', 'baseline']);
  for (const { kind, entityId, occurrence } of blockers) {
    await expect(rpc(engine, 'chat.inbox', { op: 'archive', kind, entityId, occurrence })).rejects.toThrow('cannot be marked done');
    await rpc(engine, 'chat.inbox', { op: 'snooze', kind, entityId, occurrence, until: 5000 });
  }
  const view = inboxSource(engine.conn, () => 1000);
  expect(view.tables.has('baselines')).toBe(true);
  const hidden = view.load();
  expect(hidden.snoozed).toHaveLength(blockers.length);
  const baseline = blockers.find((item) => item.kind === 'baseline')!;
  expect(hidden.items.some((item) => item.kind === 'baseline')).toBe(false);
  expect(hidden.snoozed).toContainEqual({ item: baseline, until: 5000 });

  // A second failure replaces the snoozed one, even at the same timestamp. A passing recheck of the first commit wins.
  const changed = (commit: string) => new Map([['baselines', new Set([commit])]]);
  engine.conn.db.exec(`
    INSERT INTO check_runs (id, command, cwd, exit_code, outcome, created_at) VALUES (1, 'verify', 'game', 3, 'failed', 46);
    INSERT INTO baselines (commit_id, check_run_id, outcome, created_at) VALUES ('def456', 1, 'failed', 46)`);
  const failed = view.update(hidden, changed('def456'));
  expect(failed.items.filter((item) => item.kind === 'baseline')).toMatchObject([{
    title: 'Checks failed on main', subtitle: 'game: verify', alertKey: 'highBaselineFailed',
    actions: [{ verb: 'open', label: 'Open checks' }, { verb: 'ask_lead', label: 'Ask Lead' }],
  }]);
  expect(failed.snoozed.some(({ item }) => item.kind === 'baseline')).toBe(false);
  engine.conn.db.exec("UPDATE baselines SET outcome = 'passed' WHERE commit_id = 'abcdef123456'");
  const passed = view.update(failed, changed('abcdef123456'));
  expect(passed.items.some((item) => item.kind === 'baseline')).toBe(false);
  expect(inboxStanding(engine.conn, baseline.kind, baseline.entityId, 1000)).toBeNull();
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
  engine.conn.db.prepare(`INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES (?1, ?2, 'question:' || ?1, ?1, 'question', ?1, ?1)`).run(n, ASKING);
  new ItemPayloads(engine.conn, engine.blobs, () => n).write(n, JSON.stringify({ questionKind: 'approval', state: 'open', ...payload }));
}
const needing = (inbox: ProjectInbox): string[] => inbox.items.filter((item) => isBlockingAlert(item.alertKey)).map((item) => `${item.kind} ${item.title}`);

test('upgrading old blob approvals preserves card times and leaves waits visible without a generation', async () => {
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
      expect(needing(inbox)).toEqual(['approval Ship', 'approval Old gate', 'approval Hold', 'question Ship it?', 'approval Run it', 'slice Held build', 'release Train', 'playbook Audit', 'release Train', 'release Inbox', 'baseline Checks failed on main']);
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

test('the head counts every open question past what it carries, without the hidden ones, and follows one that no listing reaches', () => {
  const engine = seeded();
  askMany(engine, 1001, 1125, (n) => n % 5 === 0);
  const source = inboxHeadSource(engine.conn, () => 1000);
  const head = source.load();
  // every High item rides along, snoozed ones too
  expect([head.items.filter((item) => item.priority === 'high').length, head.items.length]).toEqual([71, 71]);
  expect(head.counts).toEqual({ high: 110 }); // 100 of the 125, and the 10 seeded
  engine.conn.db.exec(`UPDATE items SET payload_json = '{"title":"Q1001","state":"answered"}' WHERE id = 1001`);
  expect(source.update(head, new Map([['question_cards', new Set([1001])]])).counts.high).toBe(109);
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

test('every read seeks its index in order, with no scan, sort or blob', () => {
  const engine = seeded();
  const { conn, reads } = watched(engine);
  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at) VALUES ('question', '1', '100:1', 1), ('slice', 'x', 'x', 1), ('playbook', 'x', 'x', 1)");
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

  expect(await after(touch('runs', id(23)))).toEqual([2, 1]); // the failed and the parked runs
  expect(await after(touch('sessions', LEAD))).toEqual([2, 1]);
  expect(await after(touch('worktree_sessions', LEAD))).toEqual([2, 1]); // a discarded workspace leaves the replies and questions
  expect(await after(() => payloads.write(1, '{"title":"Ship it?","state":"answered"}'))).toEqual([5, 2]);
});

test('a held build shows again once the chat asking about it is archived, though its card was snoozed', () => {
  const engine = seeded();
  approvalCard(engine, 210, { title: 'Settle hold', binding: { kind: 'slice', id: id(10) }, approval: { gate: { revision: { generation: 1, hold: { code: 'needs_decision', since: 80, runId: null } } } } });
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
const alerts = (engine: Engine) => engine.conn.db.prepare("SELECT key FROM standing_consents WHERE key = 'health:checks'").all();

test('"Not now" takes a raised check alert down without starting anything', async () => {
  const engine = testEngine();
  engines.push(engine);
  raise(engine.conn);
  await rpc(engine, 'chat.inbox', { op: 'snoozeChecks' });
  expect(alerts(engine)).toEqual([]);
  expect(engine.conn.db.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 0 });
});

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

test('baselineSource populates failing checkLabel, highlights, and ANSI-stripped detail from baselines and check_runs', () => {
  const engine = testEngine();
  engines.push(engine);
  const dir = mkdtempSync(join(tmpdir(), 'relay-baseline-'));
  try {
    const blobs = new BlobStore(dir);
    const hash = blobs.put('noise\n\u001b[31mFAIL\u001b[0m src/app.test.ts > breaks\nAssertionError: expected 1 to be 2').hash;
    engine.conn.db.prepare("INSERT INTO check_runs (command, cwd, outcome, exit_code, output_hash, created_at) VALUES ('npm test', 'web', 'failed', 1, ?, 10)").run(hash);
    engine.conn.db.prepare("INSERT INTO baselines (commit_id, check_run_id, outcome, created_at, accepted_order) VALUES ('abc123', last_insert_rowid(), 'failed', 10, 1)").run();
    const baseline = baselineSource(engine.conn, blobs).load();
    expect(baseline).toEqual({
      standing: 'failing',
      checkedAt: 10,
      checkLabel: 'web: npm test',
      highlights: ['FAIL src/app.test.ts > breaks', 'AssertionError: expected 1 to be 2'],
      detail: 'noise\nFAIL src/app.test.ts > breaks\nAssertionError: expected 1 to be 2',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held builds and failed playbooks show only the plain sentence in Inbox subtitles and offer Ask Lead on failed playbooks', () => {
  const engine = seeded();
  const encoded = encodeSurfaceDetails('Checks failed in game', 'full raw output', ['FAIL game.test.ts']);
  engine.conn.db.prepare('UPDATE slices SET hold_message = ? WHERE id = ?').run(encoded, id(10));
  const held = load(engine).items.find((item) => item.kind === 'slice');
  expect(held?.subtitle).toBe('Needs decision: Checks failed in game');
  expect(held?.subtitle).not.toContain('Highlights:');
  expect(held?.subtitle).not.toContain('Technical details:');

  engine.conn.db.prepare("INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, summary, created_at, updated_at, ended_at) VALUES ('d-enc', ?, 'check', 'command', 'ended', 'failed', ?, 1, 1, 1)")
    .run(id(21), encoded);
  const playbook = load(engine).items.find((item) => item.entityId === id(21));
  expect(playbook?.subtitle).toBe('Failed: Checks failed in game');
  expect(playbook?.actions).toEqual([{ verb: 'open', label: 'Open playbook' }, { verb: 'ask_lead', label: 'Ask Lead' }]);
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

  test('the head the host keeps is read within the same bounds, and counts every High item exactly', async () => {
    const head = await read(10, history, (db) => inboxHeadSource(db, () => 13000).load());
    expect(head.items[0]?.kind).toBe('baseline');
    expect(head.counts).toMatchObject({ high: 8861 });
    expect(head.items.filter((item) => item.priority === 'high')).toHaveLength(101);
  });
});
