import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });

suite('What usage readings left behind is cleared, and nothing else (performance, item 3)', function () {
  this.timeout(40000);
  let world: TestWorld;
  let runtime: Runtime;
  const tmp = fs.realpathSync(os.tmpdir());
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const records = () => path.join(world.dir, 'records');
  /** Where the record of a folder is kept, as `Changes.recordOf` names it. */
  const recordOf = (real: string) => path.join(records(), createHash('sha256').update(real).digest('hex').slice(0, 20));
  /** A record as a usage reading left it: a bare repository that pins nothing. */
  const leftRecord = (real: string, ref?: string) => {
    const dir = recordOf(real);
    fs.mkdirSync(path.join(dir, 'refs', 'heads'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    if (ref) {
      fs.mkdirSync(path.join(dir, 'refs', 'relay', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'refs', 'relay', 'sessions', ref), '4b825dc642cb6eb9a060e54bf8d69288fbee4904\n');
    }
    return dir;
  };
  const scratchName = (tag: string) => `relay-usage-${tag}`;
  const made: string[] = [];

  setup(() => {
    world = new TestWorld();
    world.records = true;
    runtime = world.open();
  });
  teardown(async () => {
    await world.shutdown();
    made.splice(0).forEach((folder) => fs.rmSync(folder, { recursive: true, force: true }));
  });

  test('a reading\'s row and its empty record go; a folder the owner works in, its chat and its record are left as they were', async () => {
    // A real chat in a folder that is not in git: Relay keeps a record of it, with its snapshots pinned
    const plain = path.join(world.dir, 'plain');
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'a.txt'), 'original\n');
    const chat = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: plain }));
    value(runtime.sessions.send(chat.id, { source: 'user', text: script({ write: { path: 'a.txt', text: 'changed\n' } }, { say: 'done' }) }));
    await runtime.sessions.settled(chat.id);
    const kept = recordOf(fs.realpathSync(plain));
    assert.equal(fs.existsSync(path.join(kept, 'HEAD')), true, 'the folder has a record');
    const keptFiles = fs.readdirSync(kept, { recursive: true }).length;
    const chatBefore = JSON.stringify([runtime.journal.getSession(chat.id), runtime.journal.listItems(chat.id)]);

    // What readings left: rows of Relay's own in scratch folders that are gone, each with its record
    const { journal } = runtime;
    const gone = [scratchName('AbC123'), scratchName('xYz789')];
    for (const name of gone) {
      journal.createSession({ id: name, agentName: 'Lead', runnerKind: 'claude', cwd: path.join(os.tmpdir(), name), internal: true });
      journal.setSessionState(name, 'idle');
      journal.setSessionState(name, 'stopped');
      const turn = value(journal.createTurn({ sessionId: name, source: 'system' }));
      journal.upsertItem({ sessionId: name, turnId: turn.id, kind: 'user_message', payload: { text: '/usage' } });
      leftRecord(path.join(tmp, name));
    }
    // …and what must stay. A reading whose scratch folder is still there (it may be under way elsewhere):
    const there = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-usage-'));
    made.push(there);
    journal.createSession({ id: 'still-there', agentName: 'Lead', runnerKind: 'claude', cwd: there, internal: true });
    const thereRecord = leftRecord(fs.realpathSync(there));
    // Relay's own chat in the project (the reading of what an AI tool offers, kept on purpose):
    journal.createSession({ id: 'offers', agentName: 'Lead', runnerKind: 'claude', cwd: world.dir, internal: true });
    // A scratch-like name that is not directly in the temporary folder, and one that is not a reading's name:
    journal.createSession({ id: 'deeper', agentName: 'Lead', runnerKind: 'claude', cwd: path.join(os.tmpdir(), 'elsewhere-gone', scratchName('Deep01')), internal: true });
    journal.createSession({ id: 'other-name', agentName: 'Lead', runnerKind: 'claude', cwd: path.join(os.tmpdir(), 'relay-usage-toolongname'), internal: true });
    const otherRecord = leftRecord(path.join(tmp, 'relay-usage-toolongname'));
    // The owner's own chat that happens to have run in such a folder: never Relay's to remove
    journal.createSession({ id: 'owners', agentName: 'Coder', runnerKind: 'claude', cwd: path.join(os.tmpdir(), scratchName('Owner1')) });
    const ownersRecord = leftRecord(path.join(tmp, scratchName('Owner1')));
    // A reading's row whose record pins a snapshot (it is not what a reading leaves): the record stays
    journal.createSession({ id: 'pinned', agentName: 'Lead', runnerKind: 'claude', cwd: path.join(os.tmpdir(), scratchName('Pinned')), internal: true });
    const pinnedRecord = leftRecord(path.join(tmp, scratchName('Pinned')), 'some-chat');
    // A record no row accounts for: not provably a leftover, so not touched
    const unknown = path.join(records(), '0123456789abcdef0123');
    fs.mkdirSync(path.join(unknown, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(unknown, 'HEAD'), 'ref: refs/heads/main\n');

    assert.deepEqual(await runtime.pruneLeftovers(), { rows: 3, records: 2 });
    for (const name of gone) {
      assert.equal(journal.getSession(name), undefined);
      assert.deepEqual(journal.listItems(name), []);
      assert.equal(fs.existsSync(recordOf(path.join(tmp, name))), false);
    }
    assert.equal(journal.getSession('pinned'), undefined);
    assert.deepEqual(journal.listInternalSessions().map((session) => session.id).sort(), ['deeper', 'offers', 'other-name', 'still-there']);
    for (const record of [thereRecord, otherRecord, ownersRecord, pinnedRecord, unknown]) {
      assert.equal(fs.existsSync(path.join(record, 'HEAD')), true, record);
    }
    // The owner's folder: its chat, its messages and its record, file for file
    assert.equal(journal.getSession('owners')?.agentName, 'Coder');
    assert.equal(JSON.stringify([journal.getSession(chat.id), journal.listItems(chat.id)]), chatBefore);
    assert.equal(fs.readdirSync(kept, { recursive: true }).length, keptFiles);
    const pending = await runtime.request('session.changes', { sessionId: chat.id });
    assert.deepEqual(pending.ok && [pending.value.tracked, pending.value.files.map((file) => file.path)], [true, ['a.txt']]);
    // Asked again: nothing is left to clear
    assert.deepEqual(await runtime.pruneLeftovers(), { rows: 0, records: 0 });
  });

  test('a chat of Relay\'s own leaves nothing: no row, no messages, and no record of the folder it ran in', async () => {
    await world.shutdown();
    world = new TestWorld();
    world.records = true;
    world.agents = { Lead: { onMail: [] } };
    runtime = await world.start();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-usage-'));
    made.push(scratch);
    const answer = await runtime.usage['deps'].askRunner?.('generic', 'Current week (all models): 63% used', scratch);
    assert.equal(answer, 'echo: Current week (all models): 63% used');
    assert.deepEqual(runtime.journal.listInternalSessions(), []);
    assert.deepEqual(runtime.journal.listSessions(), []);
    assert.deepEqual(fs.existsSync(records()) ? fs.readdirSync(records()) : [], [], 'no record was made of the scratch folder');
    assert.equal(world.events('changes.no_snapshot').length, 0, 'no snapshot was even tried');
  });
});
