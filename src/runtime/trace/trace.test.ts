import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Trace as TraceView } from '../../shared/contracts/trace';
import type { Runtime } from '../Runtime';
import { MIGRATIONS } from '../store/migrations';
import { TRACE_MIGRATIONS } from '../store/migrations/trace';
import { StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { applyPatch } from '../../shared/patch';
import { ViewHub } from '../views/ViewHub';

const MIN = 60_000;
const T0 = 1_000_000_000_000;

suite('the milestone trace: investigations and decisions', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const P = '/proj';

  setup(async () => {
    world = new TestWorld();
    runtime = await world.start();
  });
  teardown(() => world.shutdown());

  const core = () => runtime['core'];
  const trace = () => runtime.sliceRecords.trace;

  /** A helper's task, its dispatch (at `state`) and one reply that cost tokens. */
  function task(id: string, state: string, at: number) {
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic' });
    core().run(`INSERT OR IGNORE INTO runs (id, objective, coordinator_session_id, state, created_at, updated_at) VALUES ('r', 'x', ?, 'running', ?, ?)`, lead.id, T0, T0);
    const session = runtime.journal.createSession({ agentName: 'Researcher', runnerKind: 'generic' });
    core().run(`INSERT INTO tasks (id, run_id, title, spec, role, depends_on_json, state, created_at, updated_at) VALUES (?, 'r', 'x', '', 'other', '[]', 'dispatched', ?, ?)`, id, at, at);
    core().run(`INSERT INTO dispatches (id, task_id, attempt, agent_name, session_id, state, created_at, updated_at) VALUES (?, ?, 1, 'Researcher', ?, ?, ?, ?)`, `d-${id}`, id, session.id, state, at, at + 4 * MIN);
    const made = runtime.journal.createTurn({ sessionId: session.id, source: 'dispatch' });
    assert.ok(made.ok);
    const turn = (made as { value: { id: string } }).value.id;
    core().run('UPDATE turns SET created_at = ? WHERE id = ?', at + 1, turn);
    runtime.journal.setTurnTokens(turn, { input: 100, cacheRead: 50, cacheWrite: 20, output: 10 });
    return session.id;
  }

  test('trace-migrates: a store one version behind opens with both tables; a fresh one has them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-trace-'));
    try {
      const before = MIGRATIONS.filter((m) => m.version < TRACE_MIGRATIONS[0].version);
      const dbPath = path.join(dir, 'relay.db');
      const old = new StoreCore({ path: dbPath, migrations: before });
      const behind = old.schemaVersion;
      assert.equal(old.get("SELECT name FROM sqlite_master WHERE name = 'investigations'"), undefined);
      old.close();
      const now = new StoreCore({ path: dbPath });
      assert.ok(now.schemaVersion > behind);
      for (const table of ['investigations', 'decisions']) {
        assert.ok(now.get('SELECT name FROM sqlite_master WHERE name = ?', table), table);
      }
      now.close();
      const fresh = new StoreCore({ path: path.join(dir, 'fresh.db') });
      assert.ok(fresh.get("SELECT name FROM sqlite_master WHERE name = 'decisions'"));
      fresh.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('trace-ask-answer: numbered within the milestone; answering sets the answer, short answer and time', () => {
    const first = trace().ask({ project: P, milestone: 'M13', question: 'Why slow?', mode: 'look' });
    const second = trace().ask({ project: P, milestone: 'M13', question: 'Does X fit?', mode: 'spike' });
    const other = trace().ask({ project: P, milestone: 'M14', question: 'Q', mode: 'look' });
    assert.deepEqual([first, second, other], ['M13/i1', 'M13/i2', 'M14/i1']);
    assert.ok(trace().has(P, first));
    assert.ok(!trace().has(P, 'M13/i9'));
    let list = trace().of(P, 'M13').investigations;
    assert.deepEqual(list.map((i) => [i.id, i.n, i.state, i.mode, i.answer]), [['M13/i1', 1, 'running', 'look', null], ['M13/i2', 2, 'running', 'spike', null]]);
    assert.ok(trace().answer(P, first, { answer: 'Because of Y.', shortAnswer: 'Y', reportPath: 'r.md' }));
    assert.ok(!trace().answer(P, 'M13/i9', { answer: 'x' }));
    list = trace().of(P, 'M13').investigations;
    assert.deepEqual([list[0].state, list[0].answer, list[0].shortAnswer, list[0].reportPath, typeof list[0].answeredAt], ['answered', 'Because of Y.', 'Y', 'r.md', 'number']);
    assert.equal(list[1].state, 'running');
  });

  test('trace-from-task: agent, chat, working, minutes and tokens come from the task; none without one', () => {
    const chat = task('t1', 'ready', T0);
    task('t2', 'succeeded', T0);
    trace().ask({ project: P, milestone: 'M13', question: 'a', mode: 'look', taskId: 't1', agent: 'Researcher' });
    trace().ask({ project: P, milestone: 'M13', question: 'b', mode: 'look', taskId: 't2' });
    trace().ask({ project: P, milestone: 'M13', question: 'c', mode: 'look' });
    const [a, b, c] = trace().of(P, 'M13').investigations;
    assert.equal(a.agent, 'Researcher');
    assert.equal(a.sessionId, chat);
    assert.equal(a.working, true);
    assert.equal(a.tokens, 180);
    assert.equal(b.working, false);
    assert.equal(b.minutes, 4);
    assert.deepEqual([c.agent, c.working, c.sessionId, c.tokens, c.minutes], [null, null, null, null, null]);
    assert.equal(trace().of(P, 'M13').investigationTokens, 360);
    assert.equal(trace().of(P, 'M99').investigationTokens, null);
  });

  test('trace-decide: newest first, with date, sentence, reason and the investigation; n changes one', () => {
    const q = trace().ask({ project: P, milestone: 'M13', question: 'q', mode: 'look' });
    trace().decide({ project: P, milestone: 'M13', decidedOn: '2026-12-01', sentence: 'First', reason: 'because' });
    const id = trace().decide({ project: P, milestone: 'M13', decidedOn: '2026-12-03', sentence: 'Second', reason: 'since', investigationId: q });
    assert.equal(id, 'M13/d2');
    trace().decide({ project: P, milestone: 'M13', n: 1, decidedOn: '2026-12-01', sentence: 'First, changed', reason: 'because' });
    const { decisions } = trace().of(P, 'M13');
    assert.deepEqual(decisions, [
      { id: 'M13/d2', n: 2, date: '2026-12-03', sentence: 'Second', reason: 'since', investigationId: q },
      { id: 'M13/d1', n: 1, date: '2026-12-01', sentence: 'First, changed', reason: 'because', investigationId: null },
    ]);
  });

  test('trace-two-projects: the same milestone id in two projects is kept apart', () => {
    const q1 = trace().ask({ project: '/a', milestone: 'M1', question: 'A?', mode: 'look' });
    const q2 = trace().ask({ project: '/b', milestone: 'M1', question: 'B?', mode: 'look' });
    assert.deepEqual([q1, q2], ['M1/i1', 'M1/i1']);
    assert.equal(trace().decide({ project: '/a', milestone: 'M1', sentence: 'a', reason: 'r' }), 'M1/d1');
    assert.equal(trace().decide({ project: '/b', milestone: 'M1', sentence: 'b', reason: 'r' }), 'M1/d1');
    assert.ok(trace().answer('/b', q2, { answer: 'yes' }));
    assert.deepEqual(trace().of('/a', 'M1').investigations.map((i) => [i.question, i.answer]), [['A?', null]]);
    assert.deepEqual(trace().of('/b', 'M1').investigations.map((i) => [i.question, i.answer]), [['B?', 'yes']]);
    assert.deepEqual(trace().of('/a', 'M1').decisions.map((d) => d.sentence), ['a']);
    assert.deepEqual(trace().of('/b', 'M1').decisions.map((d) => d.sentence), ['b']);
    assert.ok(!trace().has('/c', 'M1/i1'));
  });

  test('trace-decide-change: what is not given stays; an n that names no decision is refused', () => {
    const q = trace().ask({ project: P, milestone: 'M13', question: 'q', mode: 'look' });
    trace().decide({ project: P, milestone: 'M13', decidedOn: '2026-12-01', sentence: 'First', reason: 'because', investigationId: q });
    trace().decide({ project: P, milestone: 'M13', n: 1, sentence: 'Reworded', reason: 'because' });
    assert.deepEqual(trace().of(P, 'M13').decisions, [{ id: 'M13/d1', n: 1, date: '2026-12-01', sentence: 'Reworded', reason: 'because', investigationId: q }]);
    assert.throws(() => trace().decide({ project: P, milestone: 'M13', n: 0, sentence: 's', reason: 'r' }));
    assert.throws(() => trace().decide({ project: P, milestone: 'M13', n: 7, sentence: 's', reason: 'r' }));
    assert.equal(trace().decide({ project: P, milestone: 'M13', sentence: 'Next', reason: 'r' }), 'M13/d2');
  });

  test('trace-agent: the agent asked is answered when the question has no dispatch', () => {
    trace().ask({ project: P, milestone: 'M13', question: 'q', mode: 'look', agent: 'Researcher' });
    assert.equal(trace().of(P, 'M13').investigations[0].agent, 'Researcher');
  });

  test('trace-view: trace:<project>:<milestone> is made again by the store as questions, decisions and dispatches change', async () => {
    // (the definition of `trace:` in src/plan/views.ts, which the runtime layer may not import: same build and tables)
    const hub = new ViewHub({ 'trace:': { build: (of) => (of ? trace().answerFor(of) : undefined), tables: ['investigations', 'decisions', 'dispatches', 'turns'], everyMs: 0 } });
    const stopListening = core().onChange((event) => hub.changed(event));
    task('t1', 'ready', T0);
    let seen: TraceView | undefined;
    const stop = hub.watch(`trace:${P}:M13`, (message) => {
      seen = 'value' in message ? (message.value as TraceView) : applyPatch(seen as TraceView, message.patch);
    });
    const wait = () => new Promise((resolve) => setTimeout(resolve, 700));
    const last = () => seen as TraceView;
    await wait();
    assert.deepEqual(last().investigations, []);
    trace().ask({ project: P, milestone: 'M13', question: 'q', mode: 'look', taskId: 't1' });
    await wait();
    assert.deepEqual(last().investigations.map((i) => [i.question, i.working]), [['q', true]]);
    // the helper's dispatch ends without the question being answered
    core().run("UPDATE dispatches SET state = 'failed' WHERE task_id = 't1'");
    core().emit({ table: 'dispatches', op: 'update', id: 'd-t1' });
    await wait();
    assert.equal(last().investigations[0].working, false);
    trace().decide({ project: P, milestone: 'M13', sentence: 's', reason: 'r' });
    await wait();
    assert.deepEqual(last().decisions.map((d) => d.sentence), ['s']);
    stop();
    stopListening();
    hub.dispose();
  });
});
