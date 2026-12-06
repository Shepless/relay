import * as assert from 'node:assert/strict';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import { stoppedByLimit } from '../usage/stopped';
import { JournalStore } from './JournalStore';
import { MIGRATIONS } from './migrations';
import { StoreCore, type Outcome } from './StoreCore';

/** What a full read of every item and every chat gives: the chats with something to see, and the facts each row keeps. */
const SCANNED_SHOWN = `SELECT DISTINCT session_id AS id FROM items WHERE hidden = 0 AND kind IN ('user_message', 'assistant_message', 'reasoning', 'tool_call', 'edits', 'question')
  AND NOT (kind = 'question' AND json_extract(payload_json, '$.automatic') = 1) ORDER BY id`;

suite('Journal', () => {
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true);
    return (outcome as { ok: true; value: T }).value;
  };

  setup(() => {
    world = new TestWorld();
    runtime = world.open();
  });
  teardown(() => world.dispose());

  test('one tool call id gives one row however many updates arrive', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const turn = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    journal.upsertItem({ sessionId: session.id, itemId: 'msg-1', turnId: turn.id, kind: 'user_message', payload: { text: 'go' } });
    journal.upsertItem({ sessionId: session.id, itemId: 'call-7', turnId: turn.id, kind: 'tool_call', payload: { state: 'pending', title: 'Read' } });
    journal.upsertItem({ sessionId: session.id, itemId: 'msg-2', turnId: turn.id, kind: 'assistant_message', payload: { text: 'reading' } });
    for (const state of ['running', 'running', 'running', 'completed']) {
      journal.upsertItem({ sessionId: session.id, itemId: 'call-7', turnId: turn.id, kind: 'tool_call', payload: { state, title: 'Read' } });
    }
    // The same call re-sent whole, as a runner does on replay
    const last = value(journal.upsertItem({ sessionId: session.id, itemId: 'call-7', kind: 'tool_call', payload: { state: 'completed', title: 'Read', result: 'ok' } }));

    const items = journal.listItems(session.id);
    assert.deepEqual(
      items.map((item) => [item.itemId, item.ordinal, item.revision]),
      [
        ['msg-1', 1, 1],
        ['call-7', 2, 6],
        ['msg-2', 3, 1],
      ],
    );
    assert.deepEqual(last.payload, { state: 'completed', title: 'Read', result: 'ok' });
    assert.equal(last.turnId, turn.id);
  });

  test('a turn that ends other than normally leaves no step going: its pending and running steps are finished as stopped; a turn that ends normally is left as it is', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const turn = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    value(journal.setTurnState(turn.id, 'running'));
    journal.upsertItem({ sessionId: session.id, itemId: 'a', turnId: turn.id, kind: 'tool_call', payload: { state: 'running', title: 'Run tests' } });
    journal.upsertItem({ sessionId: session.id, itemId: 'b', turnId: turn.id, kind: 'tool_call', payload: { title: 'Read' } });
    journal.upsertItem({ sessionId: session.id, itemId: 'c', turnId: turn.id, kind: 'tool_call', payload: { state: 'completed', title: 'Edit' } });
    value(journal.setTurnState(turn.id, 'stopped'));
    assert.deepEqual(['a', 'b', 'c'].map((id) => journal.getItem(session.id, id)?.payload.state), ['stopped', 'stopped', 'completed']);
    assert.equal(journal.getItem(session.id, 'a')?.payload.title, 'Run tests');
    const fine = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    value(journal.setTurnState(fine.id, 'running'));
    journal.upsertItem({ sessionId: session.id, itemId: 'd', turnId: fine.id, kind: 'tool_call', payload: { state: 'running' } });
    value(journal.setTurnState(fine.id, 'ended'));
    assert.equal(journal.getItem(session.id, 'd')?.payload.state, 'running');
  });

  test('a turn whose unfinished steps cannot be finished is not left in its end state, and no screen is told it ended', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const turn = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    value(journal.setTurnState(turn.id, 'running'));
    journal.upsertItem({ sessionId: session.id, itemId: 'a', turnId: turn.id, kind: 'tool_call', payload: { state: 'running' } });
    // (finishing a step fails part-way, after the turn's end state was written)
    runtime.core.run(`CREATE TEMP TRIGGER no_step_update BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const heard: string[] = [];
    runtime.core.onChange((event) => heard.push(event.table));
    assert.throws(() => journal.setTurnState(turn.id, 'stopped'), /disk full/);
    assert.deepEqual([journal.getTurn(turn.id)?.state, journal.getTurn(turn.id)?.endedAt ?? null], ['running', null]);
    assert.equal(journal.getItem(session.id, 'a')?.payload.state, 'running');
    assert.deepEqual(heard, []);
  });

  test('at the engine\'s start, the steps of a turn cut off by the restart, and those an older version left going on a stopped turn, are finished as stopped', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const old = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    value(journal.setTurnState(old.id, 'running'));
    value(journal.setTurnState(old.id, 'stopped'));
    // (as wan-editor's store had it: a step still running inside a stopped turn)
    journal.upsertItem({ sessionId: session.id, itemId: 'left', turnId: old.id, kind: 'tool_call', payload: { state: 'running' } });
    const cut = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    value(journal.setTurnState(cut.id, 'running'));
    journal.upsertItem({ sessionId: session.id, itemId: 'under', turnId: cut.id, kind: 'tool_call', payload: { state: 'pending' } });
    journal.recover();
    assert.deepEqual(['left', 'under'].map((id) => journal.getItem(session.id, id)?.payload.state), ['stopped', 'stopped']);
  });

  test('a question written already answered by Relay is said on its notice as settled by itself; one asked, or open and then answered (even by Relay), is not', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const heard: Array<[string, string | undefined]> = [];
    runtime.core.onChange((event) => (event.table === 'items' ? heard.push([event.op, event.settled]) : undefined));
    journal.upsertItem({ sessionId: session.id, itemId: 'p', kind: 'question', payload: { questionKind: 'permission', state: 'answered', answer: 'allow', automatic: true } });
    journal.upsertItem({ sessionId: session.id, itemId: 'q', kind: 'question', payload: { questionKind: 'choice', state: 'open' } });
    // (as the pipeline answers an owner's question it no longer waits for)
    journal.upsertItem({ sessionId: session.id, itemId: 'q', kind: 'question', mode: 'merge', payload: { state: 'answered', answer: 'merge', automatic: true } });
    assert.deepEqual(heard, [
      ['insert', 'auto'],
      ['insert', undefined],
      ['update', undefined],
    ]);
    assert.equal(journal.getItem(session.id, 'p')?.payload.automatic, true, 'the stored item is as it was written');
  });

  test('the same item id in two sessions is two items', () => {
    const { journal } = runtime;
    const a = journal.createSession({ agentName: 'A', runnerKind: 'fake' });
    const b = journal.createSession({ agentName: 'B', runnerKind: 'fake' });
    journal.upsertItem({ sessionId: a.id, itemId: 'call-1', kind: 'tool_call', payload: { n: 1 } });
    journal.upsertItem({ sessionId: b.id, itemId: 'call-1', kind: 'tool_call', payload: { n: 2 } });
    assert.deepEqual(journal.getItem(a.id, 'call-1')?.payload, { n: 1 });
    assert.deepEqual(journal.getItem(b.id, 'call-1')?.payload, { n: 2 });
  });

  test('merge lays new keys over the stored payload; replace drops what is not sent', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    journal.upsertItem({ sessionId: session.id, itemId: 'c', kind: 'tool_call', payload: { state: 'pending', title: 'Edit', futureField: [1] } });
    const merged = value(journal.upsertItem({ sessionId: session.id, itemId: 'c', kind: 'tool_call', payload: { state: 'completed' }, mode: 'merge' }));
    assert.deepEqual(merged.payload, { state: 'completed', title: 'Edit', futureField: [1] });
    const replaced = value(journal.upsertItem({ sessionId: session.id, itemId: 'c', kind: 'tool_call', payload: { state: 'failed' } }));
    assert.deepEqual(replaced.payload, { state: 'failed' });
    assert.equal(replaced.revision, 3);
  });

  test('an item cannot change kind, and an item for an unknown session is refused', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    journal.upsertItem({ sessionId: session.id, itemId: 'x', kind: 'tool_call', payload: { a: 1 } });
    assert.deepEqual(journal.upsertItem({ sessionId: session.id, itemId: 'x', kind: 'notice', payload: { a: 2 } }), {
      ok: false,
      reason: 'conflict',
      detail: 'item x is a tool_call; it cannot become a notice',
    });
    assert.deepEqual(journal.getItem(session.id, 'x')?.payload, { a: 1 });
    assert.equal(journal.upsertItem({ sessionId: 'nope', kind: 'notice', payload: {} }).ok, false);
  });

  test('a turn started by mail is recorded like any other, in order', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Lead', runnerKind: 'fake' });
    const first = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    const second = value(journal.createTurn({ sessionId: session.id, source: 'mail' }));
    assert.deepEqual(
      journal.listTurns(session.id).map((turn) => [turn.id, turn.ordinal, turn.source, turn.state]),
      [
        [first.id, 1, 'user', 'queued'],
        [second.id, 2, 'mail', 'queued'],
      ],
    );
  });

  test('a session runs one turn at a time: the next stays queued until the first ends', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Lead', runnerKind: 'fake' });
    const first = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    const second = value(journal.createTurn({ sessionId: session.id, source: 'mail' }));
    value(journal.setTurnState(first.id, 'running'));
    assert.deepEqual(journal.setTurnState(second.id, 'running'), {
      ok: false,
      reason: 'conflict',
      detail: `turn ${first.id} of session ${session.id} is still running`,
    });
    assert.equal(journal.getTurn(second.id)?.state, 'queued');
    value(journal.setTurnState(first.id, 'ended'));
    assert.equal(value(journal.setTurnState(second.id, 'running')).state, 'running');
  });

  test('a turn ends once: a user stop is stopped, keeps its time and reason, and logs no warning', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Lead', runnerKind: 'fake' });
    const turn = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    world.time = 2000;
    value(journal.setTurnState(turn.id, 'running'));
    world.time = 3000;
    const stopped = value(journal.setTurnState(turn.id, 'stopped', { stopReason: 'user' }));
    assert.deepEqual([stopped.state, stopped.stopReason, stopped.startedAt, stopped.endedAt], ['stopped', 'user', 2000, 3000]);
    assert.deepEqual(world.logged.filter((line) => line.level === 'warn'), []);

    world.time = 4000;
    assert.equal(journal.setTurnState(turn.id, 'failed', { stopReason: 'late error' }).ok, false);
    assert.equal(journal.setTurnState(turn.id, 'ended').ok, false);
    const after = journal.getTurn(turn.id);
    assert.deepEqual([after?.state, after?.stopReason, after?.endedAt], ['stopped', 'user', 3000]);
  });
  /** What `run` asks the store, by its SQL. */
  const traced = <T>(run: () => T): [T, string[]] => {
    const read: string[] = [];
    const { all, get } = runtime.core;
    runtime.core.all = (sql, ...params) => (read.push(sql), all.call(runtime.core, sql, ...params)) as never;
    runtime.core.get = (sql, ...params) => (read.push(sql), get.call(runtime.core, sql, ...params)) as never;
    try {
      return [run(), read];
    } finally {
      runtime.core.all = all;
      runtime.core.get = get;
    }
  };
  /** How SQLite runs `sql` (no statistics, as the store has): it must start from the index made for it, with no sort of its own. */
  const plan = (sql: string): string => {
    const steps = runtime.core.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).map((row) => row.detail);
    assert.deepEqual(steps.filter((step) => /TEMP B-TREE/.test(step)), [], sql);
    return steps.join(' | ');
  };

  test('the chat list is made without reading any item, and lists the chats a full read of the items gives, as items are added, hidden and taken back', () => {
    const { journal } = runtime;
    const chat = (agentName: string) => journal.createSession({ agentName, runnerKind: 'fake' }).id;
    const [said, notice, settled, hidden, taken] = ['A', 'B', 'C', 'D', 'E'].map(chat);
    journal.upsertItem({ sessionId: said, kind: 'user_message', payload: { text: 'go' } });
    journal.upsertItem({ sessionId: notice, kind: 'notice', payload: { noticeKind: 'x' } });
    journal.upsertItem({ sessionId: settled, kind: 'question', payload: { state: 'answered', automatic: true } });
    journal.upsertItem({ sessionId: hidden, itemId: 'h', kind: 'assistant_message', payload: { text: 'hi' } });
    journal.upsertItem({ sessionId: hidden, itemId: 'h', kind: 'assistant_message', payload: { text: 'hi' }, hidden: true });
    const queued = value(journal.createTurn({ sessionId: taken, source: 'user' }));
    journal.upsertItem({ sessionId: taken, turnId: queued.id, kind: 'user_message', payload: { text: 'wait' } });
    assert.deepEqual([...journal.shownSessionIds()].sort(), [said, taken].sort());
    journal.dropQueued(taken, queued.id);

    const [listed, read] = traced(() => [...journal.shownSessionIds()].sort());
    assert.equal(read.length, 1);
    assert.doesNotMatch(read[0], /\bitems\b/);
    assert.match(plan(read[0]), /COVERING INDEX sessions_shown/);
    assert.deepEqual(listed, [said]);
    assert.deepEqual(listed, runtime.core.all<{ id: string }>(SCANNED_SHOWN).map((row) => row.id));
  });

  test('a store one version behind opens with each chat\'s facts as a full read gives: what it shows, and the turn a limit stopped', () => {
    world.dispose();
    world = new TestWorld();
    const old = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids, migrations: MIGRATIONS.filter((migration) => migration.version <= 76) });
    const journal = new JournalStore(old);
    for (const id of ['shows', 'blank', 'limited']) {
      journal.createSession({ id, agentName: 'Coder', runnerKind: 'fake' });
    }
    // (written as that version wrote them: its own item writes did not keep the facts)
    const item = (sessionId: string, kind: string) => old.run(`INSERT INTO items (session_id, item_id, ordinal, revision, kind, payload_json, hidden, created_at, updated_at) VALUES (?, ?, 1, 1, ?, '{}', 0, 1, 1)`, sessionId, kind, kind);
    item('shows', 'reasoning');
    item('blank', 'notice');
    old.run('UPDATE sessions SET runner_json = ? WHERE id = ?', JSON.stringify({ limited: { turnId: 't-1', at: 5 } }), 'limited');
    old.close();
    runtime = world.open();
    const facts = runtime.core.all<{ id: string; hasShown: number; limitedTurn: string | null }>('SELECT id, has_shown AS hasShown, limited_turn_id AS limitedTurn FROM sessions ORDER BY id');
    assert.deepEqual(facts, [
      { id: 'blank', hasShown: 0, limitedTurn: null },
      { id: 'limited', hasShown: 0, limitedTurn: 't-1' },
      { id: 'shows', hasShown: 1, limitedTurn: null },
    ]);
    assert.deepEqual([...runtime.journal.shownSessionIds()], runtime.core.all<{ id: string }>(SCANNED_SHOWN).map((row) => row.id));
  });

  test('a chat whose last turn a usage limit stopped is listed as stopped by it, and not once it carries on or the mark is cleared', () => {
    const { journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const turn = value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    value(journal.setSessionState(session.id, 'idle'));
    journal.setRunnerInfo(session.id, { runner: { model: 'm', limited: { turnId: turn.id, at: 1 } } });
    const stopped = () => stoppedByLimit(journal, [], 10).flatMap((stop) => stop.sessions);
    const [first, read] = traced(stopped);
    assert.deepEqual(first, [session.id]);
    assert.match(plan(read[0]), /^SCAN s USING INDEX sessions_limited\b/, 'only the chats a limit marked are read');
    journal.setRunnerInfo(session.id, { runnerSessionId: 'r-1' });
    assert.deepEqual(stopped(), [session.id], 'a write that leaves the runner as it was keeps the mark');
    value(journal.createTurn({ sessionId: session.id, source: 'user' }));
    assert.deepEqual(stopped(), []);
    const other = journal.createSession({ agentName: 'Lead', runnerKind: 'fake' });
    const cut = value(journal.createTurn({ sessionId: other.id, source: 'user' }));
    value(journal.setSessionState(other.id, 'idle'));
    journal.setRunnerInfo(other.id, { runner: { limited: { turnId: cut.id, at: 1 } } });
    journal.setRunnerInfo(other.id, { runner: {} });
    assert.deepEqual(stopped(), []);
  });
});
