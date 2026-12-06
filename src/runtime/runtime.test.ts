import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import type { ChangeEvent } from '../shared/contracts/runtimeApi';
import { runtimeRequests } from '../shared/contracts/runtimeApi';
import { ScriptedCommands, TestWorld } from './testing/harness';
import { StoreCore, StoreTooNewError, type Outcome } from './store/StoreCore';
import { MIGRATIONS } from './store/migrations';

suite('Runtime', () => {
  let world: TestWorld;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true);
    return (outcome as { ok: true; value: T }).value;
  };

  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.dispose());

  test('after a restart, what was in flight is interrupted or unknown, never done; the rest is untouched', () => {
    const first = world.open();
    const { journal, orchestration } = first;
    const lead = journal.createSession({ agentName: 'Lead', runnerKind: 'fake' });
    const worker = journal.createSession({ agentName: 'Coder', runnerKind: 'fake', parentSessionId: lead.id });
    const asking = journal.createSession({ agentName: 'Critic', runnerKind: 'fake' });
    const idle = journal.createSession({ agentName: 'Idle', runnerKind: 'fake' });
    const starting = journal.createSession({ agentName: 'New', runnerKind: 'fake' });
    for (const session of [lead, worker, asking, idle]) {
      value(journal.setSessionState(session.id, 'idle'));
    }
    const done = value(journal.createTurn({ sessionId: lead.id, source: 'user' }));
    value(journal.setTurnState(done.id, 'running'));
    value(journal.setTurnState(done.id, 'ended'));
    const running = value(journal.createTurn({ sessionId: worker.id, source: 'dispatch' }));
    value(journal.setTurnState(running.id, 'running'));
    value(journal.setSessionState(worker.id, 'working'));
    const queued = value(journal.createTurn({ sessionId: worker.id, source: 'mail' }));
    value(journal.setSessionState(asking.id, 'working'));
    value(journal.setSessionState(asking.id, 'needs_user'));
    journal.upsertItem({ sessionId: worker.id, itemId: 'call-1', turnId: running.id, kind: 'tool_call', payload: { state: 'running' } });

    const run = orchestration.createRun({ objective: 'o', coordinatorSessionId: lead.id });
    const mk = (title: string) => value(orchestration.createDispatch({ taskId: orchestration.createTask({ runId: run.id, title, spec: 's', role: 'build' }).id, agentName: 'Coder' }));
    const dStarting = mk('a');
    const dReady = mk('b');
    value(orchestration.setDispatchState(dReady.id, 'ready'));
    const dStopping = mk('c');
    value(orchestration.setDispatchState(dStopping.id, 'stopping'));
    const dSucceeded = mk('d');
    value(orchestration.setDispatchState(dSucceeded.id, 'ready'));
    value(orchestration.setDispatchState(dSucceeded.id, 'succeeded', { outcome: 'succeeded' }));
    const check = orchestration.startCheck({ runId: run.id, command: 'npm test', treeStamp: 's1' });
    first.close();

    world.time = 7000;
    const second = world.open();
    assert.deepEqual(second.recovery, { turnsInterrupted: 1, sessionsInterrupted: 3, sessionsClosed: 2, dispatchesUnknown: 2, checksInterrupted: 1 });
    assert.deepEqual(
      second.journal.listSessions().map((session) => [session.agentName, session.state]),
      [
        // (an idle chat has no runner after a restart either: closed, not shown as ready)
        ['Lead', 'stopped'],
        ['Coder', 'interrupted'],
        ['Critic', 'interrupted'],
        ['Idle', 'stopped'],
        ['New', 'interrupted'],
      ],
    );
    assert.equal(starting.state, 'starting');
    const interrupted = second.journal.getTurn(running.id);
    assert.deepEqual([interrupted?.state, interrupted?.stopReason, interrupted?.endedAt], ['interrupted', 'host_restart', 7000]);
    assert.equal(second.journal.getTurn(done.id)?.state, 'ended');
    assert.equal(second.journal.getTurn(queued.id)?.state, 'queued');
    // The transcript is intact; the step its interrupted turn had going is finished as stopped, never left spinning
    assert.deepEqual(second.journal.getItem(worker.id, 'call-1')?.payload, { state: 'stopped' });
    assert.deepEqual(
      [dStarting, dReady, dStopping, dSucceeded].map((dispatch) => second.orchestration.getDispatch(dispatch.id)?.state),
      ['start_unknown', 'ready', 'stop_unknown', 'succeeded'],
    );
    assert.equal(second.orchestration.getCheck(check.id)?.state, 'interrupted');
    assert.equal(second.orchestration.getRun(run.id)?.state, 'active');
    second.close();

    // A third open finds nothing more to recover
    assert.deepEqual(world.open().recovery, { turnsInterrupted: 0, sessionsInterrupted: 0, sessionsClosed: 0, dispatchesUnknown: 0, checksInterrupted: 0 });
  });

  test('a store from before slices had records: slices whose work was merged are recorded as done; unmerged ones are left to be built again', () => {
    // A store as 0.7 left it: two jobs for specs, one merged, one approved and never merged
    const before = new StoreCore({ path: world.storePath, migrations: MIGRATIONS.filter((migration) => migration.version <= 13) });
    before.run(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at, cwd) VALUES ('s1', 'Lead', 'fake', 'idle', 1, 1, '/projects/wan')`);
    const job = (id: string, spec: string, landed: number | null) =>
      before.run(`INSERT INTO runs (id, objective, coordinator_session_id, spec_path, state, created_at, updated_at, landed_at) VALUES (?, 'Build', 's1', ?, 'completed', 5, 6, ?)`, id, spec, landed);
    job('r-old', '.relay/milestones/v1/a.md', 100);
    job('r-new', '.relay\\milestones\\v1\\a.md', 200);
    job('r-stranded', '.relay/milestones/v1/b.md', null);
    before.close();
    const runtime = world.open();
    const records = runtime.sliceRecords.list('/projects/wan');
    assert.deepEqual(records.map((record) => [record.specPath, record.state, record.runId, record.mergedAt]), [['.relay/milestones/v1/a.md', 'done', 'r-new', 200]]);
  });

  test('the store is created at the current schema version in WAL mode and is not rebuilt on reopen', () => {
    const latest = MIGRATIONS[MIGRATIONS.length - 1].version;
    const first = world.open();
    assert.equal(first.schemaVersion, latest);
    first.journal.createSession({ id: 'keep', agentName: 'Lead', runnerKind: 'fake' });
    first.close();
    const second = world.open();
    assert.equal(second.schemaVersion, latest);
    assert.equal(second.journal.getSession('keep')?.agentName, 'Lead');
    assert.equal(world.logged.filter((line) => line.event === 'store.migrated').length, MIGRATIONS.length);
    assert.equal(fs.existsSync(`${world.storePath}-wal`), true);
  });

  test('a store that ran version 21 before it was complete is brought level: the missing columns are added, and one that has them is left alone', () => {
    // (as it was first run: what a reviewer said, and nothing else)
    const early = MIGRATIONS.map((migration) => (migration.version === 21 ? { version: 21, sql: 'ALTER TABLE reviews ADD COLUMN said TEXT;' } : migration)).filter((migration) => migration.version <= 21);
    new StoreCore({ path: world.storePath, migrations: early }).close();
    const store = new StoreCore({ path: world.storePath });
    const columns = (table: string) => store.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name);
    assert.equal(store.schemaVersion, MIGRATIONS[MIGRATIONS.length - 1].version);
    assert.equal(columns('checks').includes('tail'), true);
    assert.equal(columns('milestones').includes('detail_json'), true);
    assert.equal(columns('milestones').filter((name) => name === 'detail_json').length, 1);
    store.close();
  });

  test('a store written by a newer Relay is refused and left as it was', () => {
    const migrations = [{ version: 1, sql: 'CREATE TABLE a (x)' }];
    new StoreCore({ path: world.storePath, migrations: [...migrations, { version: 2, sql: 'CREATE TABLE b (x)' }] }).close();
    assert.throws(
      () => new StoreCore({ path: world.storePath, migrations }),
      (error: unknown) => error instanceof StoreTooNewError && error.found === 2 && error.known === 1,
    );
    const again = new StoreCore({ path: world.storePath, migrations: [...migrations, { version: 2, sql: 'CREATE TABLE b (x)' }] });
    assert.equal(again.schemaVersion, 2);
    again.close();
  });

  test('a migration that fails changes nothing: the version and the tables stay where they were', () => {
    const good = { version: 1, sql: 'CREATE TABLE a (x)' };
    new StoreCore({ path: world.storePath, migrations: [good] }).close();
    assert.throws(() => new StoreCore({ path: world.storePath, migrations: [good, { version: 2, sql: 'CREATE TABLE b (x); CREATE TABLE a (x);' }] }));
    const after = new StoreCore({ path: world.storePath, migrations: [good] });
    assert.equal(after.schemaVersion, 1);
    assert.deepEqual(after.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).map((row) => row.name), ['a', 'schema_migrations']);
    after.close();
  });

  test('change events carry ids only (and an item\'s kind, never its content), come after the commit, and are dropped by a rollback', () => {
    const runtime = world.open();
    const events: ChangeEvent[] = [];
    const visibleWhenTold: boolean[] = [];
    const stop = runtime.onChange((event) => {
      events.push(event);
      visibleWhenTold.push(event.table !== 'sessions' || runtime.journal.getSession(event.id) !== undefined);
    });
    const session = runtime.journal.createSession({ id: 's1', agentName: 'Lead', runnerKind: 'fake' });
    runtime.journal.setSessionState(session.id, 'idle');
    runtime.journal.setSessionState(session.id, 'interrupted'); // refused: no event
    runtime.journal.upsertItem({ sessionId: 's1', itemId: 'i1', kind: 'user_message', payload: { text: 'private words' } });
    runtime.journal.upsertItem({ sessionId: 's1', itemId: 'i1', kind: 'user_message', payload: { text: 'more private words' } });
    assert.deepEqual(events, [
      { table: 'sessions', op: 'insert', id: 's1', sessionId: 's1' },
      { table: 'sessions', op: 'update', id: 's1', sessionId: 's1' },
      { table: 'items', op: 'insert', id: 'i1', sessionId: 's1', kind: 'user_message' },
      { table: 'items', op: 'update', id: 'i1', sessionId: 's1', kind: 'user_message' },
    ]);
    assert.deepEqual(visibleWhenTold, [true, true, true, true]);

    // A failed write (the run's coordinator does not exist) announces nothing
    assert.throws(() => runtime.orchestration.createRun({ objective: 'o', coordinatorSessionId: 'nope' }));
    assert.equal(events.length, 4);
    assert.deepEqual(runtime.orchestration.listRuns(), []);

    stop();
    runtime.journal.createSession({ agentName: 'Other', runnerKind: 'fake' });
    assert.equal(events.length, 4);
  });

  test('a slice whose chat a quit cut off, and that was not carried on, is not also "being built": its record says it failed', () => {
    const runtime = world.open();
    const { journal, orchestration } = runtime;
    const lead = journal.createSession({ id: 'lead-cut', agentName: 'Lead', runnerKind: 'fake' });
    orchestration.createRun({ id: 'run-cut', objective: 'o', coordinatorSessionId: lead.id, specPath: '.relay/milestones/m/01-a.md' });
    // (getting going: its chat is open, with nothing under way yet)
    value(journal.setSessionState(lead.id, 'idle'));
    assert.deepEqual(runtime.activeSpecs().map((entry) => entry.specPath), ['.relay/milestones/m/01-a.md']);
    value(journal.setSessionState(lead.id, 'working'));
    value(journal.setSessionState(lead.id, 'interrupted'));
    assert.deepEqual(runtime.activeSpecs(), [], 'cut off and not carried on: it can be built again');
  });

  test('an open chat catches up with only what was written since its newest item; the totals tell it when it missed something; steps can be asked for slim', async () => {
    world.time = 1000;
    const runtime = world.open();
    const { journal } = runtime;
    const lead = journal.createSession({ id: 'lead', agentName: 'Lead', runnerKind: 'fake' });
    const turn = value(journal.createTurn({ sessionId: lead.id, source: 'user' }));
    journal.upsertItem({ sessionId: lead.id, itemId: 'm1', turnId: turn.id, kind: 'user_message', payload: { text: 'hi' } });
    journal.upsertItem({ sessionId: lead.id, itemId: 'call', turnId: turn.id, kind: 'tool_call', payload: { title: 'Run the tests', toolKind: 'execute', state: 'completed', rawInput: { command: 'npm test', description: 'Run the tests' }, rawOutput: 'x'.repeat(4000), content: [{ type: 'text', text: 'y'.repeat(4000) }] } });
    journal.upsertItem({ sessionId: lead.id, itemId: 'a1', turnId: turn.id, kind: 'assistant_message', payload: { text: 'The' } });
    const ask = async (params: Record<string, unknown> = {}) => {
      const answer = await runtime.request('session.transcript', { sessionId: 'lead', ...params });
      assert.equal(answer.ok, true);
      return (answer as Extract<typeof answer, { ok: true }>).value;
    };
    const whole = await ask();
    assert.deepEqual(whole.items.map((item) => item.itemId), ['m1', 'call', 'a1']);
    assert.deepEqual(whole.total, { items: 3, revisions: 3 });
    // The reply grows (a streamed write, as batch 1 gathers them) and a thought arrives, later
    world.time = 2000;
    journal.streamItem({ sessionId: lead.id, itemId: 'a1', turnId: turn.id, kind: 'assistant_message', payload: { text: 'The answer' } });
    journal.upsertItem({ sessionId: lead.id, itemId: 'r1', turnId: turn.id, kind: 'reasoning', payload: { text: 'thinking' } });
    const since = await ask({ afterUpdatedAt: 1000 + 1 });
    assert.deepEqual(since.items.map((item) => [item.itemId, item.revision, item.payload.text]), [['a1', 2, 'The answer'], ['r1', 1, 'thinking']]);
    // (the totals are of the whole chat, whatever was asked for: 4 items, revisions 1 + 1 + 2 + 1)
    assert.deepEqual(since.total, { items: 4, revisions: 5 });
    assert.equal(since.turns.length, 1);
    // Asked from the very moment of its newest item: that item comes again (two writes can share a millisecond)
    assert.deepEqual((await ask({ afterUpdatedAt: 2000 })).items.map((item) => item.itemId), ['a1', 'r1']);
    assert.deepEqual((await ask({ afterUpdatedAt: 2001 })).items, []);
    // An item hidden since is among what changed, said to be hidden: the window stops drawing it
    world.time = 3000;
    journal.upsertItem({ sessionId: lead.id, itemId: 'r1', kind: 'reasoning', payload: { text: 'thinking' }, hidden: true });
    assert.deepEqual((await ask({ afterUpdatedAt: 2001 })).items.map((item) => [item.itemId, item.hidden]), [['r1', true]]);
    // Slim: a step keeps what its one line is drawn from, not what the tool was given in full or gave back
    const slim = await ask({ slim: true });
    const step = slim.items.find((item) => item.itemId === 'call');
    assert.deepEqual(step?.payload, { title: 'Run the tests', toolKind: 'execute', state: 'completed', rawInput: { description: 'Run the tests' } });
    assert.deepEqual(slim.items.filter((item) => item.kind !== 'tool_call'), (await ask()).items.filter((item) => item.kind !== 'tool_call'));
    // Measured (docs/plans/performance.md, "Measured after"): this chat's answer as JSON, whole and as a streaming chat now asks for it
    const bytes = (answer: unknown) => Buffer.byteLength(JSON.stringify(answer));
    const sizes = { whole: bytes(await ask()), slim: bytes(slim), catchUp: bytes(await ask({ slim: true, afterUpdatedAt: 3000 })) };
    assert.ok(sizes.slim < sizes.whole / 4 && sizes.catchUp < sizes.slim, JSON.stringify(sizes));
  });

  test('requests check their parameters and answer with rows that match the published contract', async () => {
    const runtime = world.open();
    const { journal, orchestration } = runtime;
    const lead = journal.createSession({ id: 'lead', agentName: 'Lead', runnerKind: 'fake' });
    const turn = value(journal.createTurn({ sessionId: lead.id, source: 'user' }));
    journal.upsertItem({ sessionId: lead.id, itemId: 'm1', turnId: turn.id, kind: 'user_message', payload: { text: 'hi' } });
    journal.upsertItem({ sessionId: lead.id, itemId: 'm2', turnId: turn.id, kind: 'assistant_message', payload: { text: 'hello' }, hidden: true });
    const run = orchestration.createRun({ id: 'run', objective: 'o', coordinatorSessionId: lead.id, specPath: '.relay/milestones/x.md' });
    const task = orchestration.createTask({ runId: run.id, title: 't', spec: 's', role: 'review' });
    const dispatch = value(orchestration.createDispatch({ taskId: task.id, agentName: 'Critic' }));
    value(orchestration.createGate({ taskId: task.id, question: 'q', options: ['a'] }));
    orchestration.startCheck({ runId: run.id, command: 'npm test', treeStamp: 's1' });
    orchestration.recordReview({ runId: run.id, dispatchId: dispatch.id, reviewerAgent: 'Critic', shard: 'ui', round: 1, verdict: 'changes_needed', treeStamp: 's1' });
    orchestration.sendMessage({ runId: run.id, from: 'Critic', to: 'lead', type: 'worker_done', subject: 'done', body: 'b' });

    const transcript = await runtime.request('session.transcript', { sessionId: 'lead', afterOrdinal: 1 });
    assert.equal(transcript.ok, true);
    if (transcript.ok) {
      assert.deepEqual(transcript.value.items.map((item) => [item.itemId, item.hidden]), [['m2', true]]);
      assert.equal(transcript.value.turns.length, 1);
    }
    const got = await runtime.request('run.get', { runId: 'run' });
    assert.equal(got.ok, true);
    if (got.ok) {
      assert.deepEqual(
        [got.value.tasks.length, got.value.dispatches.length, got.value.gates.length, got.value.checks.length, got.value.reviews.length],
        [1, 1, 1, 1, 1],
      );
      assert.deepEqual([got.value.reviews[0].shard, got.value.reviews[0].verdict, got.value.run.specPath], ['ui', 'changes_needed', '.relay/milestones/x.md']);
    }
    // Every answer parses against the schema its clients validate with
    const answers = {
      'sessions.list': await runtime.request('sessions.list', {}),
      'session.transcript': transcript,
      // (one item by its id, for a screen that needs one line of a chat: a question's words)
      'session.item': await runtime.request('session.item', { sessionId: 'lead', itemId: 'm1' }),
      'runs.list': await runtime.request('runs.list', {}),
      'run.get': got,
      'inbox.list': await runtime.request('inbox.list', { to: 'lead', unreadOnly: true }),
    };
    for (const [name, answer] of Object.entries(answers)) {
      assert.equal(answer.ok, true, name);
      if (answer.ok) {
        const parsed = runtimeRequests[name as keyof typeof answers].result.safeParse(answer.value);
        assert.equal(parsed.success, true, name);
        // (parsing strips fields the contract does not list, so equality also proves nothing extra is sent)
        assert.deepEqual(parsed.data, answer.value, name);
      }
    }

    assert.deepEqual(await runtime.request('run.get', { runId: 'nope' }), { ok: false, error: { code: 'not_found', issues: [] } });
    assert.deepEqual(await runtime.request('session.item', { sessionId: 'lead', itemId: 'nope' }), { ok: false, error: { code: 'not_found', issues: [] } });
    assert.deepEqual(await runtime.request('run.get', { runId: 7 }), { ok: false, error: { code: 'invalid_params', issues: ['runId: invalid_type'] } });
    assert.deepEqual(await runtime.request('session.transcript', {}), { ok: false, error: { code: 'invalid_params', issues: ['sessionId: invalid_type'] } });
    assert.deepEqual(await runtime.request('toString' as never, {}), { ok: false, error: { code: 'unknown_request', issues: [] } });
  });

  test('a quiet start (RELAY_NO_PROBE=1) starts no process by itself: no reading of a tool, of usage, no upkeep; the owner\'s first message lifts it', async () => {
    const { NodeProcessSpawner } = await import('./processes/ProcessSpawner');
    const real = new NodeProcessSpawner();
    const started: string[] = [];
    world.spawner = { spawn: (spec) => (started.push(spec.command), real.spawn(spec)) };
    world.quiet = true;
    const commands = new ScriptedCommands([{ code: 0 }]);
    world.commands = commands;
    const runtime = await world.start();
    try {
      assert.equal(runtime.quiet, true);
      // Everything Relay does without being asked, and what a screen asks for as it opens
      assert.deepEqual(await runtime.request('runners.probe', { name: 'Lead', runnerKind: 'generic', cwd: world.dir }), { ok: true, value: { read: false } });
      await runtime.readUsage();
      assert.equal((await runtime.request('usage.refresh', {})).ok, true);
      const upkeep = await runtime.request('knowledge.upkeep', { cwd: world.dir, task: { topic: 'ingest', kind: 'quick', agent: 'Lead', title: 'Knowledge: quick check of Ingest', spec: 'Check it.', dir: '.relay/knowledge' } });
      assert.equal(upkeep.ok, false);
      // (a project switched to the new core: its flag is kept, and no baseline is run nor copy made by itself)
      await runtime.newCore.set(world.dir, true);
      assert.equal(runtime.newCore.on(world.dir), true);
      assert.deepEqual([world.events('baseline.started').length, world.events('spare.ready').length], [0, 0]);
      assert.deepEqual(started, [], 'no process was started');
      assert.deepEqual(commands.calls, [], 'no command was run');
      assert.deepEqual(runtime.journal.listInternalSessions(), [], 'and no chat of Relay\'s own was opened');
      // The owner writes: from here Relay starts what it needs
      const sent = await runtime.request('session.start', { agentName: 'Lead', cwd: world.dir, text: 'hello' });
      assert.equal(sent.ok, true);
      assert.equal(runtime.quiet, false);
      assert.ok(started.length > 0, 'the agent the owner wrote to is started');
    } finally {
      await world.shutdown();
      world = new TestWorld();
    }
  });
});
