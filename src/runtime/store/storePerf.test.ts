import * as assert from 'node:assert/strict';
import { TestWorld } from '../testing/harness';
import { JournalStore } from './JournalStore';
import { MIGRATIONS } from './migrations';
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
