import * as assert from 'node:assert/strict';
import { TestWorld } from '../testing/harness';
import { JournalStore } from './JournalStore';
import { MIGRATIONS } from './migrations';
import { LOOKUP_INDEX_MIGRATIONS } from './migrations/lookupIndexes';
import { OrchestrationStore } from './OrchestrationStore';
import { StoreCore } from './StoreCore';

suite('The store under load (performance, items 4 and 5)', () => {
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.dispose());

  test('a statement is made ready once and used again, and answers as a fresh one would', () => {
    const store = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(store);
    journal.createSession({ id: 's1', agentName: 'Lead', runnerKind: 'fake' });
    const sql = 'SELECT id, agent_name AS agentName FROM sessions WHERE id = ?';
    const before = { ...store.prepares };
    const first = store.get(sql, 's1');
    const second = store.get(sql, 's1');
    assert.deepEqual(first, { id: 's1', agentName: 'Lead' });
    assert.deepEqual(second, first);
    assert.deepEqual([store.prepares.made - before.made, store.prepares.reused - before.reused], [1, 1]);
    // (the kept statement sees what was written since, and takes other values)
    journal.createSession({ id: 's2', agentName: 'Coder', runnerKind: 'fake' });
    assert.deepEqual(store.get(sql, 's2'), { id: 's2', agentName: 'Coder' });
    assert.equal(store.get(sql, 'nobody'), undefined);
    assert.deepEqual(store.all<{ id: string }>('SELECT id FROM sessions ORDER BY id').map((row) => row.id), ['s1', 's2']);
    assert.deepEqual(store.all<{ id: string }>('SELECT id FROM sessions ORDER BY id').map((row) => row.id), ['s1', 's2']);
    assert.equal(store.run('UPDATE sessions SET agent_name = ? WHERE id = ?', 'Critic', 's2').changes, 1);
    assert.equal(store.run('UPDATE sessions SET agent_name = ? WHERE id = ?', 'Critic', 'nobody').changes, 0);
    // SQL built per call does not pile up: past the limit the oldest is dropped, and is simply made again when asked
    for (let n = 0; n < 450; n++) {
      assert.deepEqual(store.get(`SELECT ${n} AS n`), { n });
    }
    assert.deepEqual(store.get(sql, 's2'), { id: 's2', agentName: 'Critic' });
    store.close();
  });

  test('a reply\'s items are found by an index on their turn, in a new store and in one brought forward from version 29', () => {
    const index = (store: StoreCore) => store.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'items_turn'");
    const old = new StoreCore({ path: world.storePath, migrations: MIGRATIONS.filter((migration) => migration.version <= 29) });
    assert.deepEqual(index(old), []);
    old.close();
    const store = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    assert.ok(store.schemaVersion >= 30);
    assert.deepEqual(index(store).map((row) => row.sql), ['CREATE INDEX items_turn ON items (turn_id, ordinal)']);
    const plan = store.all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT item_id FROM items WHERE turn_id = ? ORDER BY ordinal', 't1').map((row) => row.detail).join(' ');
    assert.match(plan, /USING (COVERING )?INDEX items_turn/);
    store.close();
  });

  test('the common lookups find their rows through an index, in a fresh store and in one brought forward a version', () => {
    const indexes = (store: StoreCore) => new Map(store.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").map((row) => [row.name, row.sql]));
    const old = new StoreCore({ path: world.storePath, migrations: MIGRATIONS.filter((migration) => migration.version < LOOKUP_INDEX_MIGRATIONS[0].version) });
    assert.match(indexes(old).get('items_open_questions') ?? '', /WHERE kind = 'question'$/);
    assert.match(indexes(old).get('plan_slices_spec') ?? '', /\(project, spec_path\)$/);
    old.close();
    const brought = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const fresh = new StoreCore({ path: `${world.storePath}.fresh`, clock: world.clock, ids: world.ids });
    assert.deepEqual([...indexes(brought)].sort(), [...indexes(fresh)].sort());
    assert.match(indexes(brought).get('items_open_questions') ?? '', /\(created_at, ordinal, session_id\) WHERE kind = 'question' AND json_extract\(payload_json, '\$\.state'\) = 'open'/);
    assert.match(indexes(brought).get('plan_slices_spec') ?? '', /\(project, spec_path, list_path\)/);
    // (a step reads the whole table when it is a SCAN of the table with no index; a scan of a partial index reads only its rows)
    const plan = (sql: string, ...params: string[]) => brought.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((row) => row.detail);
    const lookups: [string, RegExp, ...string[]][] = [
      ["SELECT item_id FROM items WHERE kind = 'question' AND json_extract(payload_json, '$.state') = 'open' ORDER BY created_at, ordinal", /INDEX items_open_questions/],
      ["SELECT COUNT(*) AS n FROM sessions WHERE internal = 0 AND state IN ('working', 'starting')", /INDEX sessions_internal_state/],
      ['SELECT id FROM slices WHERE run_id = ?', /INDEX slices_run/, 'r1'],
      ["SELECT spec_path FROM slices WHERE project = ? AND state = 'failed' AND run_id IS NOT NULL ORDER BY created_at, rowid", /INDEX slices_project_state/, '/p'],
      ['SELECT MIN(list_path) AS listPath FROM plan_slices WHERE project = ? AND spec_path = ?', /COVERING INDEX plan_slices_spec/, '/p', 's.md'],
      ['SELECT SUM(LENGTH(body)) AS chars FROM messages WHERE run_id = ?', /INDEX messages_run/, 'r1'],
      ['SELECT id FROM processes WHERE state = ? ORDER BY recorded_at, rowid', /INDEX processes_state/, 'running'],
    ];
    for (const [sql, index, ...params] of lookups) {
      const steps = plan(sql, ...params);
      assert.match(steps.join(' | '), index, sql);
      assert.deepEqual(steps.filter((step) => /^SCAN \w+$|TEMP B-TREE/.test(step)), [], sql);
    }
    brought.close();
    fresh.close();
  });

  test('loops and processes are listed with the same rows for each filter, or none', () => {
    const store = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(store);
    const orchestration = new OrchestrationStore(store);
    for (const id of ['s1', 's2']) {
      journal.createSession({ id, agentName: 'Lead', runnerKind: 'fake' });
    }
    const runs = ['r1', 'r2'].map((id) => orchestration.createRun({ id, objective: id, coordinatorSessionId: 's1' }).id);
    for (const [n, runId] of [runs[0], runs[1], runs[0]].entries()) {
      orchestration.createLoop({ runId, callerSessionId: 's1', kind: 'review_loop', title: `loop ${n}`, maxRounds: 1, config: {} });
    }
    assert.deepEqual(orchestration.listLoops().map((loop) => loop.title), ['loop 0', 'loop 1', 'loop 2']);
    assert.deepEqual(orchestration.listLoops('r1').map((loop) => loop.title), ['loop 0', 'loop 2']);
    assert.deepEqual(orchestration.listLoops('none'), []);
    for (const [pid, sessionId] of [[1, 's1'], [2, 's2'], [3, 's1'], [4, null]] as const) {
      orchestration.recordProcess({ id: `p${pid}`, pid, startedAt: pid, commandHash: 'h', sessionId });
    }
    orchestration.setProcessState('p3', 'exited');
    const ids = (filter?: Parameters<OrchestrationStore['listProcesses']>[0]) => orchestration.listProcesses(filter).map((process) => process.id);
    assert.deepEqual(ids(), ['p1', 'p2', 'p3', 'p4']);
    assert.deepEqual(ids({ sessionId: 's1' }), ['p1', 'p3']);
    assert.deepEqual(ids({ state: 'running' }), ['p1', 'p2', 'p4']);
    assert.deepEqual(ids({ sessionId: 's1', state: 'running' }), ['p1']);
    store.close();
  });

  test('a streamed write changes the text and nothing else, reads nothing back, and makes the item when it is not there', () => {
    const store = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(store);
    journal.createSession({ id: 's1', agentName: 'Lead', runnerKind: 'fake' });
    journal.upsertItem({ sessionId: 's1', itemId: 'first', kind: 'user_message', payload: { text: 'hello' } });
    journal.upsertItem({ sessionId: 's1', itemId: 'm1', kind: 'assistant_message', payload: { text: 'On' }, hidden: true });
    const events: string[] = [];
    store.onChange((event) => void events.push(`${event.table}:${event.op}:${event.id}`));
    const made = store.prepares.made + store.prepares.reused;
    journal.streamItem({ sessionId: 's1', itemId: 'm1', kind: 'assistant_message', payload: { text: 'Once upon' } });
    assert.equal(store.prepares.made + store.prepares.reused - made, 1, 'one statement: nothing read before or after');
    assert.deepEqual(events, ['items:update:m1']);
    const item = journal.getItem('s1', 'm1');
    assert.deepEqual([item?.payload, item?.revision, item?.ordinal, item?.hidden, item?.kind], [{ text: 'Once upon' }, 2, 2, true, 'assistant_message']);
    // Not there yet: made, at the end of the transcript, as any item is
    journal.streamItem({ sessionId: 's1', itemId: 'm2', kind: 'assistant_message', payload: { text: 'new' } });
    assert.deepEqual([journal.getItem('s1', 'm2')?.ordinal, journal.getItem('s1', 'm2')?.revision], [3, 1]);
    // An item never changes kind, streamed or not
    journal.streamItem({ sessionId: 's1', itemId: 'first', kind: 'assistant_message', payload: { text: 'taken over' } });
    assert.deepEqual([journal.getItem('s1', 'first')?.kind, journal.getItem('s1', 'first')?.payload.text], ['user_message', 'hello']);
    store.close();
  });
});
