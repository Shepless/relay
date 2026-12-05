import * as assert from 'node:assert/strict';
import { ViewHub, type ViewMessage } from '../views/ViewHub';
import type { Runtime } from '../Runtime';
import type { LogData, LogKind } from '../core/sliceLog';
import { TestWorld } from '../testing/harness';

const MIN = 60_000;
const T0 = 1_000_000_000_000;
type Step = { [K in LogKind]: [K, LogData[K]] }[LogKind];

suite('the efficiency query', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const P = '/proj';
  const path = (n: string) => `.relay/milestones/M12/${n}.md`;

  setup(async () => {
    world = new TestWorld();
    runtime = await world.start();
  });
  teardown(() => world.shutdown());

  const core = () => runtime['core'];
  const slice = (id: string, specPath: string, milestone: string, state: string, runId: string | null, events: Step[], at = T0) => {
    core().run('INSERT INTO slices (id, project, spec_path, state, run_id, merged_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, P, specPath, state, runId, state === 'done' ? at + 50 * MIN : null, at, at);
    core().run('INSERT INTO plan_specs (project, path, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', P, specPath, `Title ${id}`, at, at);
    const list = specPath.replace(/[^/]*$/, 'roadmap.md');
    core().run('INSERT OR IGNORE INTO plan_lists (project, path, title, milestone) VALUES (?, ?, ?, ?)', P, list, milestone, milestone);
    core().run('INSERT INTO plan_slices (project, list_path, position, slice_id, spec_file, spec_path, title, checked, line, line_text) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, \'\')', P, list, id.charCodeAt(0), id, specPath.split('/').pop() ?? '', specPath, `Title ${id}`);
    events.forEach(([kind, data], i) => core().run('INSERT INTO slice_log (slice_id, seq, at, kind, data_json) VALUES (?, ?, ?, ?, ?)', id, i + 1, at + i * 10 * MIN, kind, JSON.stringify(data)));
  };
  const begun = (runId: string): Step => ['begun', { runId, title: 't', builder: 'Coder', spec: '', specPath: 'p', lanes: [], reviewers: [] }];
  const build = (reason: LogData['agent_started']['reason']): Step => ['agent_started', { role: 'build', step: `b-${reason}`, taskId: 't', agent: 'Coder', reason }];
  const to = (state: LogData['state']['to']): Step => ['state', { to: state }];
  const run = (runId: string) => {
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic' });
    core().run(`INSERT OR IGNORE INTO runs (id, objective, coordinator_session_id, state, created_at, updated_at) VALUES (?, 'x', ?, 'running', ?, ?)`, runId, lead.id, T0, T0);
  };
  const spend = (runId: string, role: string, at: number, tokens: { input: number; cacheRead: number; cacheWrite?: number; output: number }) => {
    run(runId);
    const session = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic' });
    core().run(`INSERT INTO tasks (id, run_id, title, spec, role, depends_on_json, state, created_at, updated_at) VALUES (?, ?, 'x', '', ?, '[]', 'done', ?, ?)`, `t-${runId}-${at}`, runId, role, at - 1, at - 1);
    core().run(`INSERT INTO dispatches (id, task_id, attempt, agent_name, session_id, state, created_at, updated_at) VALUES (?, ?, 1, 'x', ?, 'ended', ?, ?)`, `d-${runId}-${at}`, `t-${runId}-${at}`, session.id, at - 1, at - 1);
    const made = runtime.journal.createTurn({ sessionId: session.id, source: 'dispatch' });
    assert.ok(made.ok);
    core().run('UPDATE turns SET created_at = ? WHERE id = ?', at, (made as { value: { id: string } }).value.id);
    runtime.journal.setTurnTokens((made as { value: { id: string } }).value.id, tokens);
  };

  function seed() {
    core().run('INSERT INTO plan_milestones (project, position, id, title, line, section) VALUES (?, 1, ?, ?, 1, ?)', P, 'M12', 'Efficiency', '');
    core().run('INSERT INTO plan_milestones (project, position, id, title, line, section) VALUES (?, 2, ?, ?, 1, ?)', P, 'M13', 'Later', '');
    // first try: one build, merged
    slice('a', path('a'), 'M12', 'done', 'ra', [begun('ra'), to('building'), build('build'), to('testing'), to('checking'), to('merged')]);
    spend('ra', 'build', T0 + 5 * MIN, { input: 100, cacheRead: 1000, cacheWrite: 200, output: 10 });
    // sent back: two jobs (stopped, built again), two tries
    slice('b', path('b'), 'M12', 'done', 'rb2', [begun('rb1'), to('building'), build('build'), begun('rb2'), build('review'), to('testing'), to('checking'), to('merged')], T0 + 100 * MIN);
    spend('rb1', 'build', T0 + 125 * MIN, { input: 10, cacheRead: 0, output: 1 });
    spend('rb2', 'build', T0 + 145 * MIN, { input: 20, cacheRead: 0, cacheWrite: 5, output: 2 });
    // no token records
    slice('c', path('c'), 'M12', 'done', 'rc', [begun('rc'), to('building'), build('build'), to('merged')], T0 + 200 * MIN);
    // a milestone still being built: one merged, one not
    slice('d', '.relay/milestones/M13/d.md', 'M13', 'done', 'rd', [begun('rd'), to('building'), build('build'), to('merged')], T0 + 300 * MIN);
    slice('e', '.relay/milestones/M13/e.md', 'M13', 'building', 're', [begun('re'), to('building'), build('build')], T0 + 300 * MIN);
    // Side Requests is left out
    slice('s', '.relay/milestones/side/s.md', 'side-requests', 'done', 'rs', [begun('rs'), to('merged')], T0 + 400 * MIN);
  }

  test('three-reads: the list, a report and one slice, in the contract shapes', () => {
    seed();
    const { efficiency } = runtime.sliceRecords;
    const rows = efficiency.milestones();
    assert.deepEqual(rows.map((r) => [r.milestoneId, r.name, r.slicesMerged, r.firstTryMerged, r.allMerged]), [['M12', 'Efficiency', 3, 2, true], ['M13', 'Later', 1, 1, false]]);
    assert.deepEqual(rows[0].tokens, { input: 130, cached: 1000, written: 205, output: 13 });
    const report = efficiency.report('M12');
    assert.ok(report);
    assert.deepEqual(report.slices.map((s) => [s.sliceId, s.tokensTotal, s.tokensRecorded, s.retries]), [['c', 0, false, 0], ['b', 38, true, 1], ['a', 1310, true, 0]].sort((x, y) => report.slices.findIndex((s) => s.sliceId === x[0]) - report.slices.findIndex((s) => s.sliceId === y[0])));
    assert.equal(efficiency.report('nope'), null);
    assert.equal(efficiency.slice(path('zzz')), null);
    assert.equal(efficiency.slice(path('c'))?.tokensRecorded, false);
  });

  test('measures-on-row: a row carries its tag and measuresOf over its merged slices; no records is null, never 0', () => {
    seed();
    const rows = runtime.sliceRecords.efficiency.milestones();
    // a: 1310 tokens, 0 retries, 10 min... c has no tokens: it is left out of the tokens mean
    assert.equal(rows[0].tag, 'M12');
    assert.equal(rows[0].measures.tokensPerSlice, (1310 + 38) / 2);
    assert.equal(rows[0].measures.firstTryRate, 2 / 3);
    assert.equal(typeof rows[0].measures.minutesPerSlice, 'number');
    assert.equal(rows[1].measures.tokensPerSlice, null, 'no-records-null');
  });

  test('report-spec-path: each slice of a report carries its specPath and tokensRecorded', () => {
    seed();
    const slices = runtime.sliceRecords.efficiency.report('M12')?.slices ?? [];
    assert.deepEqual(slices.map((s) => [s.sliceId, s.specPath, s.tokensRecorded]).sort(), [['a', path('a'), true], ['b', path('b'), true], ['c', path('c'), false]]);
  });

  test('tokens-per-slice-and-try: every job counts, and a try holds the turns of its window', () => {
    seed();
    const usage = runtime.sliceRecords.efficiency.slice(path('b'));
    assert.ok(usage);
    assert.deepEqual(usage.tokens, { input: 30, cached: 0, written: 5, output: 3 });
    assert.equal(usage.retries, 1);
    assert.deepEqual(usage.tries.map((t) => [t.n, t.tokens, t.outcome]), [[1, 11, 'sent_back'], [2, 27, 'merged']]); // (a try's tokens count what was written to the cache too)
  });

  test('view-answers: milestones, report and slice by one key, the first colon splitting it', () => {
    seed();
    const { efficiency } = runtime.sliceRecords;
    assert.equal((efficiency.answer('milestones') as unknown[]).length, 2);
    assert.equal((efficiency.answer('report:M12') as { milestoneId: string }).milestoneId, 'M12');
    assert.equal((efficiency.answer(`slice:${path('a')}`) as { sliceId: string }).sliceId, 'a');
    assert.equal(efficiency.answer('report:nope'), null);
    assert.equal(efficiency.answer(undefined), undefined);
    assert.equal(efficiency.answer('other:x'), undefined);
  });

  test('a side request or a slice with no milestone has a usage of its own, and a report totals what is merged', () => {
    seed();
    const { efficiency } = runtime.sliceRecords;
    assert.equal(efficiency.slice('.relay/milestones/side/s.md')?.sliceId, 's');
    assert.equal(efficiency.report('M13')?.slices.length, 2);
    assert.deepEqual(efficiency.report('M13')?.tokens, efficiency.milestones()[1].tokens);
  });

  test('view-answers through the hub: the key splits at its first colon, and a slice merging makes it again', async () => {
    seed();
    const { efficiency } = runtime.sliceRecords;
    const hub = new ViewHub({ 'efficiency:': { build: (of) => efficiency.answer(of), tables: ['slices'], everyMs: 0 } });
    // Waits for the messages themselves, not a fixed time: the hub rests 3x the last build before rebuilding.
    const seen = async (name: string, change?: () => void) => {
      const got: ViewMessage[] = [];
      const stop = hub.watch(name, (message) => void got.push(message));
      const until = async (count: number) => {
        for (const end = Date.now() + 2000; got.length < count; await new Promise((resolve) => setTimeout(resolve, 2))) {
          if (Date.now() > end) {
            assert.fail(`${name}: ${got.length} of ${count} messages after 2 s`);
          }
        }
      };
      try {
        await until(1);
        if (change) {
          change();
          await until(2);
        }
      } finally {
        stop();
      }
      return got;
    };
    const report = await seen('efficiency:report:M12');
    assert.equal((report[0] as { value: { milestoneId: string } }).value.milestoneId, 'M12');
    const list = await seen('efficiency:milestones', () => {
      core().run('INSERT INTO slice_log (slice_id, seq, at, kind, data_json) VALUES (?, 4, ?, ?, ?)', 'e', T0 + 400 * MIN, 'state', JSON.stringify({ to: 'merged' }));
      core().run("UPDATE slices SET state = 'done', merged_at = ? WHERE id = 'e'", T0 + 400 * MIN);
      hub.changed({ table: 'slices' });
    });
    assert.equal(list.length, 2, 'the whole list, then what changed');
    assert.ok('patch' in list[1]);
    hub.dispose();
  });
});
