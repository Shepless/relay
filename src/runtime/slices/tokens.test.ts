import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

/** What a slice's job spent in tokens: summed from its agents' recorded replies, each counted once, by build and check. */
suite('Slice token rollup', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const SPEC = '.relay/milestones/v1/03-token-spend.md';
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };

  setup(() => {
    world = new TestWorld();
    fs.mkdirSync(path.join(world.dir, '.relay'), { recursive: true });
  });
  teardown(() => world.shutdown());

  test('a job\'s replies roll up into its slice, by build and review; a chat kept for a later task counts there; nothing before any is recorded', async () => {
    runtime = await world.start();
    const dir = fs.realpathSync(world.dir);
    const core = runtime['core'];
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: dir }));
    const job = value(runtime.orchestrator.runCreate(lead.id, { objective: 'record token spend', specPath: SPEC })) as { runId: string };
    runtime.sliceRecords.sync();
    const record = runtime.sliceRecords.get(dir, SPEC);
    assert.ok(record, 'its record');
    // (no reply recorded any yet: the view says nothing of tokens)
    assert.equal(runtime.sliceRecords.view(record).tokens, undefined);

    const coder = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic' });
    const reviewer = runtime.journal.createSession({ agentName: 'Reviewer', runnerKind: 'generic' });
    const task = (id: string, role: string, at: number) =>
      core.run(`INSERT INTO tasks (id, run_id, title, spec, role, depends_on_json, state, created_at, updated_at) VALUES (?, ?, ?, '', ?, '[]', 'done', ?, ?)`, id, job.runId, id, role, at, at);
    const dispatch = (id: string, taskId: string, sessionId: string, at: number) =>
      core.run(`INSERT INTO dispatches (id, task_id, attempt, agent_name, session_id, state, created_at, updated_at) VALUES (?, ?, 1, 'x', ?, 'ended', ?, ?)`, id, taskId, sessionId, at, at);
    const turn = (sessionId: string, at: number, tokens?: { input: number; cacheRead: number; cacheWrite?: number; output: number }) => {
      const made = value(runtime.journal.createTurn({ sessionId, source: 'dispatch' }));
      core.run('UPDATE turns SET created_at = ? WHERE id = ?', at, made.id);
      if (tokens) {
        runtime.journal.setTurnTokens(made.id, tokens);
      }
      return made;
    };
    task('t-build', 'build', 1000);
    dispatch('d-build', 't-build', coder.id, 1000);
    task('t-review', 'review', 2000);
    dispatch('d-review', 't-review', reviewer.id, 2000);
    // (the builder's chat, kept for "what it does now")
    task('t-other', 'other', 3000);
    dispatch('d-other', 't-other', coder.id, 3000);

    const built = turn(coder.id, 1100, { input: 100, cacheRead: 1000, cacheWrite: 40, output: 10 });
    const second = turn(coder.id, 1200, { input: 50, cacheRead: 500, output: 5 });
    turn(coder.id, 1300); // (a reply its AI tool reported nothing for)
    turn(reviewer.id, 2100, { input: 30, cacheRead: 300, output: 3 });
    turn(coder.id, 3100, { input: 7, cacheRead: 0, output: 1 });
    // (Lead's own chat is not the job's spend)
    turn(lead.id, 1500, { input: 9999, cacheRead: 0, output: 9999 });

    assert.deepEqual(runtime.journal.getTurn(built.id), { ...runtime.journal.getTurn(built.id), inputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 40, outputTokens: 10 });
    // (a reply recorded without a cache-write figure reads as not recorded, never 0)
    assert.equal(runtime.journal.getTurn(second.id)?.cacheWriteTokens, null);
    // (this header rollup does not count cache writes yet: `built`'s 40 is not in the totals below)
    const tokens = runtime.sliceRecords.view(record).tokens;
    assert.deepEqual(tokens, {
      input: 187,
      cacheRead: 1800,
      output: 19,
      total: 2006,
      byRole: {
        build: { input: 150, cacheRead: 1500, output: 15, total: 1665 },
        review: { input: 30, cacheRead: 300, output: 3, total: 333 },
      },
    });
  });
});
