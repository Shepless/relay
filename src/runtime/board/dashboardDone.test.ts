import * as assert from 'node:assert/strict';
import { JournalStore } from '../store/JournalStore';
import { MIGRATIONS } from '../store/migrations';
import { OrchestrationStore } from '../store/OrchestrationStore';
import { StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { buildDashboard } from './dashboard';

suite('Dashboard: build chats of merged slices are done', () => {
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.dispose());

  /**
   * A store one version before the backfill (70): 14 build chats of merged slices (merged at 2000 + n), one of a slice
   * that failed, one waiting on the owner, a slice built twice (its failed build's chat and its merged build's chat),
   * the project's kept chat (once the coordinator of a merged slice), and the owner's own chat. It is then opened by
   * this Relay.
   */
  const opened = () => {
    const old = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids, migrations: MIGRATIONS.filter((migration) => migration.version <= 70) });
    const [journal, store] = [new JournalStore(old), new OrchestrationStore(old)];
    const chat = (id: string) => {
      // (each chat moved later than the one before: the order "Recent" goes by)
      world.time += 1;
      journal.createSession({ id, agentName: 'Lead', runnerKind: 'fake' });
      journal.setSessionState(id, 'idle');
    };
    const slice = (session: string, n: number, landed: boolean, name = session) => {
      const run = store.createRun({ id: `${session}-run${n}`, objective: 'Build it', coordinatorSessionId: session, specPath: `.relay/milestones/m1/${name}.md` });
      if (landed) {
        world.time = 2000 + n;
        store.markLanded(run.id);
      } else {
        store.setRunState(run.id, 'failed');
      }
    };
    for (let n = 0; n < 14; n++) {
      chat(`merged${n}`);
      slice(`merged${n}`, n, true);
    }
    chat('failed');
    slice('failed', 50, false);
    chat('waiting');
    store.createRun({ id: 'waiting-run', objective: 'Build it', coordinatorSessionId: 'waiting', specPath: '.relay/milestones/m1/waiting.md' });
    chat('again1');
    slice('again1', 60, false, 'again');
    chat('again2');
    slice('again2', 61, true, 'again');
    chat('kept');
    slice('kept', 70, true);
    old.run('INSERT INTO project_chats (project, session_id, created_at) VALUES (?, ?, ?)', '/project', 'kept', 1);
    chat('owner');
    old.close();
    world.time = 9000;
    const core = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    return { core, journal: new JournalStore(core), store: new OrchestrationStore(core) };
  };

  test('a store one version behind opens with the build chats of its merged slices done at their merge, and nothing else changed', () => {
    const { core, journal } = opened();
    const doneAt = Object.fromEntries(journal.listSessions().map((session) => [session.id, session.doneAt]));
    assert.deepEqual(doneAt, {
      ...Object.fromEntries(Array.from({ length: 14 }, (_, n) => [`merged${n}`, 2000 + n])),
      failed: null,
      waiting: null,
      again1: 2061,
      again2: 2061,
      kept: null,
      owner: null,
    });
    core.close();
  });

  test('building the dashboard reads no turns of a done build chat beyond the recent few it lists, and none is the owner\'s turn', () => {
    const { core, journal, store } = opened();
    const read = new Set<string>();
    const listTurns = journal.listTurns.bind(journal);
    journal.listTurns = (sessionId: string) => (read.add(sessionId), listTurns(sessionId));
    const dashboard = buildDashboard(journal, store, [], { recent: 12, now: 9000 });
    // The 12 most recent done chats are read for "Recent"; the four older ones are not read at all
    assert.deepEqual(['merged0', 'merged1', 'merged2', 'merged3'].filter((id) => read.has(id)), [], [...read].join(' '));
    assert.deepEqual(dashboard.recent.map((work) => work.sessionId).sort(), ['again1', 'again2', ...Array.from({ length: 10 }, (_, n) => `merged${n + 4}`)].sort());
    assert.deepEqual(dashboard.yourTurn.map((work) => work.sessionId).sort(), ['failed', 'kept', 'owner', 'waiting']);
    core.close();
  });
});
