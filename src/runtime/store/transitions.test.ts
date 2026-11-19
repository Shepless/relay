import * as assert from 'node:assert/strict';
import { TestWorld } from '../testing/harness';
import { JournalStore } from './JournalStore';
import { OrchestrationStore } from './OrchestrationStore';
import { StoreCore, type Outcome } from './StoreCore';
import { WORKTREE_TRANSITIONS } from './transitions';

/**
 * Every table's state machine, tried exhaustively through the store: each state against each state.
 * The expected moves are written out here on purpose, apart from the store's own tables, so a change
 * to either has to be made twice.
 */
interface Machine {
  table: string;
  expected: Record<string, string[]>;
  /** Creates a fresh row and returns its id. */
  make: () => string;
  move: (id: string, to: string) => Outcome<{ state: string }>;
  legalMoves: number;
}

suite('Store transitions', () => {
  let world: TestWorld;
  let core: StoreCore;
  let journal: JournalStore;
  let orchestration: OrchestrationStore;

  setup(() => {
    world = new TestWorld();
    core = new StoreCore({ path: ':memory:', clock: world.clock, ids: world.ids, log: world.log });
    journal = new JournalStore(core);
    orchestration = new OrchestrationStore(core);
  });
  teardown(() => {
    core.close();
    world.dispose();
  });

  const session = () => journal.createSession({ agentName: 'Lead', runnerKind: 'fake' }).id;
  const run = () => orchestration.createRun({ objective: 'o', coordinatorSessionId: session() }).id;
  const task = () => orchestration.createTask({ runId: run(), title: 't', spec: 's', role: 'build' }).id;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true);
    return (outcome as { ok: true; value: T }).value;
  };

  const machines = (): Machine[] => [
    {
      table: 'sessions',
      expected: {
        starting: ['idle', 'failed', 'stopped', 'interrupted'],
        idle: ['working', 'needs_user', 'stopped', 'failed'],
        working: ['idle', 'needs_user', 'stopped', 'failed', 'interrupted'],
        needs_user: ['working', 'idle', 'stopped', 'failed', 'interrupted'],
        stopped: ['starting'],
        failed: ['starting'],
        interrupted: ['starting', 'stopped'],
      },
      legalMoves: 22,
      make: session,
      move: (id, to) => journal.setSessionState(id, to as never),
    },
    {
      table: 'turns',
      expected: {
        queued: ['running', 'stopped', 'failed'],
        running: ['ended', 'stopped', 'failed', 'interrupted'],
        ended: [],
        stopped: [],
        failed: [],
        interrupted: [],
      },
      legalMoves: 7,
      make: () => value(journal.createTurn({ sessionId: session(), source: 'user' })).id,
      move: (id, to) => journal.setTurnState(id, to as never),
    },
    {
      table: 'runs',
      expected: { active: ['completed', 'failed', 'stopped'], completed: [], failed: [], stopped: [] },
      legalMoves: 3,
      make: run,
      move: (id, to) => orchestration.setRunState(id, to as never),
    },
    {
      table: 'tasks',
      expected: {
        pending: ['ready', 'blocked', 'failed'],
        ready: ['dispatched', 'blocked', 'failed'],
        dispatched: ['completed', 'failed', 'blocked', 'ready'],
        blocked: ['pending', 'ready', 'dispatched', 'failed'],
        failed: ['ready'],
        completed: [],
      },
      legalMoves: 15,
      make: task,
      move: (id, to) => orchestration.setTaskState(id, to as never),
    },
    {
      table: 'dispatches',
      expected: {
        starting: ['ready', 'failed', 'stopping', 'abandoned', 'start_unknown'],
        start_unknown: ['ready', 'failed', 'stopping', 'abandoned'],
        ready: ['succeeded', 'failed', 'stopping', 'abandoned'],
        stopping: ['stopped', 'stop_unknown'],
        stop_unknown: ['stopped', 'abandoned'],
        succeeded: [],
        failed: [],
        stopped: [],
        abandoned: [],
      },
      legalMoves: 17,
      make: () => value(orchestration.createDispatch({ taskId: task(), agentName: 'Coder' })).id,
      move: (id, to) => orchestration.setDispatchState(id, to as never),
    },
    {
      table: 'gates',
      expected: { open: ['resolved'], resolved: [] },
      legalMoves: 1,
      make: () => value(orchestration.createGate({ taskId: task(), question: 'q', options: ['a', 'b'] })).id,
      move: (id, to) => {
        assert.equal(to, 'resolved');
        return orchestration.resolveGate(id, { resolution: 'a', resolvedBy: 'user' });
      },
    },
    {
      table: 'checks',
      expected: { running: ['passed', 'failed', 'errored', 'interrupted'], passed: [], failed: [], errored: [], interrupted: [] },
      legalMoves: 4,
      make: () => orchestration.startCheck({ runId: run(), command: 'npm test', treeStamp: 'stamp-1' }).id,
      move: (id, to) => orchestration.finishCheck(id, to as never),
    },
    {
      table: 'processes',
      expected: { running: ['exited', 'exit_unknown'], exit_unknown: ['exited'], exited: [] },
      legalMoves: 3,
      make: () => value(orchestration.recordProcess({ pid: 4000 + world.time++, startedAt: 1, commandHash: 'h' })).id,
      move: (id, to) => orchestration.setProcessState(id, to as never),
    },
  ];

  for (const name of ['sessions', 'turns', 'runs', 'tasks', 'dispatches', 'gates', 'checks', 'processes']) {
    test(`${name}: every listed move is allowed and every other move is refused, logged and leaves the row alone`, () => {
      const machine = machines().find((candidate) => candidate.table === name) as Machine;
      const states = Object.keys(machine.expected);
      let allowed = 0;
      for (const from of states) {
        for (const to of states) {
          if (name === 'gates' && to !== 'resolved') {
            continue; // a gate has one move; there is no call that could ask for another
          }
          const id = machine.make();
          core.run(`UPDATE ${name} SET state = ? WHERE id = ?`, from, id);
          const refusedBefore = world.warnings('store.transition_refused').length;
          const outcome = machine.move(id, to);
          const row = core.get<{ state: string }>(`SELECT state FROM ${name} WHERE id = ?`, id) as { state: string };
          if (machine.expected[from].includes(to)) {
            allowed++;
            assert.equal(outcome.ok, true, `${name}: ${from} → ${to} should be allowed`);
            assert.equal(row.state, to);
            assert.equal(world.warnings('store.transition_refused').length, refusedBefore);
          } else {
            assert.deepEqual(
              outcome,
              { ok: false, reason: 'illegal_transition', detail: `${name} ${id} cannot go from ${from} to ${to}` },
              `${name}: ${from} → ${to} should be refused`,
            );
            assert.equal(row.state, from);
            assert.deepEqual(world.warnings('store.transition_refused').at(-1), { table: name, id, from, to, reason: 'illegal_transition' });
          }
        }
      }
      assert.equal(allowed, machine.legalMoves);
    });
  }

  test('worktrees: creating → ready or failed → removed, and nothing else', () => {
    const expected: Record<string, string[]> = { creating: ['ready', 'failed'], ready: ['removed'], failed: ['removed'], removed: [] };
    const read = (id: string) => core.get<{ id: string; state: 'creating' | 'ready' | 'failed' | 'removed' }>('SELECT id, state FROM worktrees WHERE id = ?', id);
    let allowed = 0;
    for (const from of Object.keys(expected)) {
      for (const to of Object.keys(expected)) {
        const id = world.ids.next();
        core.run(`INSERT INTO worktrees (id, repo_root, path, branch, base_commit, state, step, created_at) VALUES (?, '/r', '/w', 'b', 'c', ?, 'x', 0)`, id, from);
        const outcome = core.move({ table: 'worktrees', id, to: to as never, map: WORKTREE_TRANSITIONS, read, event: (row) => ({ id: row.id }) });
        assert.equal(outcome.ok, expected[from].includes(to), `${from} → ${to}`);
        assert.equal(read(id)?.state, outcome.ok ? to : from);
        allowed += outcome.ok ? 1 : 0;
      }
    }
    assert.equal(allowed, 4);
  });

  test('a move on a row that does not exist is refused as not found', () => {
    assert.deepEqual(journal.setSessionState('nope', 'idle'), { ok: false, reason: 'not_found', detail: 'sessions nope does not exist' });
    assert.deepEqual(orchestration.setTaskState('nope', 'ready'), { ok: false, reason: 'not_found', detail: 'tasks nope does not exist' });
  });

  test('messages: delivered once and read once; a second time is refused', () => {
    const message = orchestration.sendMessage({ runId: run(), from: 'a', to: 'b', type: 'status', subject: 's', body: 'b' });
    world.time = 2000;
    assert.equal(value(orchestration.markMessageDelivered(message.id)).deliveredAt, 2000);
    world.time = 3000;
    assert.deepEqual(orchestration.markMessageDelivered(message.id), {
      ok: false,
      reason: 'illegal_transition',
      detail: `message ${message.id} was already delivered`,
    });
    assert.equal(orchestration.getMessage(message.id)?.deliveredAt, 2000);
    assert.equal(value(orchestration.markMessageRead(message.id)).read, true);
    assert.equal(orchestration.markMessageRead(message.id).ok, false);
  });
});
