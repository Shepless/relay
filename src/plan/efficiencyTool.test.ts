import * as assert from 'node:assert/strict';
import { efficiencySaid } from '../runtime/efficiency/said';
import type { LogData, LogKind } from '../runtime/core/sliceLog';
import { READ_TOOLS } from '../runtime/orchestration/readTools';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { fromSaid, trendOf } from '../shared/efficiency';
import { RELAY_TOOLS_NOTE } from './runtimeDeps';

const MIN = 60_000;
const T0 = 1_000_000_000_000;
type Step = { [K in LogKind]: [K, LogData[K]] }[LogKind];

suite('the efficiency_report tool', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const P = '/proj';
  const path = (m: string, n: string) => `.relay/milestones/${m}/${n}.md`;
  const core = () => runtime['core'];

  setup(async () => {
    world = new TestWorld();
    runtime = await world.start();
  });
  teardown(() => world.shutdown());

  const slice = (id: string, specPath: string, milestone: string, runId: string, minutes: number, at: number, events: Step[] = []) => {
    core().run('INSERT INTO slices (id, project, spec_path, state, run_id, merged_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, P, specPath, 'done', runId, at + minutes * MIN, at, at);
    core().run('INSERT INTO plan_specs (project, path, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', P, specPath, `Title ${id}`, at, at);
    const list = specPath.replace(/[^/]*$/, 'roadmap.md');
    core().run('INSERT OR IGNORE INTO plan_lists (project, path, title, milestone) VALUES (?, ?, ?, ?)', P, list, milestone, milestone);
    core().run("INSERT INTO plan_slices (project, list_path, position, slice_id, spec_file, spec_path, title, checked, line, line_text) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, '')", P, list, id.charCodeAt(0), id, specPath.split('/').pop() ?? '', specPath, `Title ${id}`);
    const all: Step[] = [['begun', { runId, title: 't', builder: 'Coder', spec: '', specPath: 'p', lanes: [], reviewers: [] }], ['state', { to: 'building' }], ...events, ['state', { to: 'merged' }]];
    all.forEach(([kind, data], i) => core().run('INSERT INTO slice_log (slice_id, seq, at, kind, data_json) VALUES (?, ?, ?, ?, ?)', id, i + 1, at + (i * minutes * MIN) / (all.length - 1), kind, JSON.stringify(data)));
  };
  const spend = (runId: string, at: number, input: number) => {
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic' });
    core().run(`INSERT OR IGNORE INTO runs (id, objective, coordinator_session_id, state, created_at, updated_at) VALUES (?, 'x', ?, 'running', ?, ?)`, runId, lead.id, T0, T0);
    const session = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic' });
    core().run(`INSERT INTO tasks (id, run_id, title, spec, role, depends_on_json, state, created_at, updated_at) VALUES (?, ?, 'x', '', 'build', '[]', 'done', ?, ?)`, `t-${runId}`, runId, at - 1, at - 1);
    core().run(`INSERT INTO dispatches (id, task_id, attempt, agent_name, session_id, state, created_at, updated_at) VALUES (?, ?, 1, 'x', ?, 'ended', ?, ?)`, `d-${runId}`, `t-${runId}`, session.id, at - 1, at - 1);
    const made = runtime.journal.createTurn({ sessionId: session.id, source: 'dispatch' }) as { value: { id: string } };
    core().run('UPDATE turns SET created_at = ? WHERE id = ?', at, made.value.id);
    runtime.journal.setTurnTokens(made.value.id, { input, cacheRead: 0, output: 1 });
  };
  function seed() {
    core().run('INSERT INTO plan_milestones (project, position, id, title, line, section) VALUES (?, 1, ?, ?, 1, ?)', P, 'M11', 'Before', '');
    core().run('INSERT INTO plan_milestones (project, position, id, title, line, section) VALUES (?, 2, ?, ?, 1, ?)', P, 'M12', 'Efficiency', '');
    slice('a', path('M11', 'a'), 'M11', 'ra', 10, T0);
    spend('ra', T0 + 5 * MIN, 1_234_566);
    slice('b', path('M12', 'b'), 'M12', 'rb', 20, T0 + 100 * MIN, [['agent_started', { role: 'build', step: 's', taskId: 't', agent: 'Coder', reason: 'build' }]]);
    spend('rb', T0 + 105 * MIN, 999_999);
    slice('c', path('M12', 'c'), 'M12', 'rc', 30, T0 + 200 * MIN);
  }
  const slices = [path('M11', 'a'), path('M12', 'b')];

  test('three-answers: the trend list, a milestone report and a slice usage, as text', () => {
    seed();
    const { efficiency } = runtime.sliceRecords;
    const list = efficiencySaid(efficiency, {}, slices);
    assert.equal(list.problem, null);
    assert.match(list.said ?? '', /M11: Before \(1 slice merged\)\n  Tokens per slice: 1,234,567 \(— nothing before it\)/);
    assert.match(list.said ?? '', /M12: Efficiency \(2 slices merged\)/);
    const report = efficiencySaid(efficiency, { milestone: 'M12' }, slices).said ?? '';
    assert.match(report, /^M12: Efficiency/);
    assert.match(report, /Tokens: input 999,999, cached 0, written to cache 0, output 1/);
    assert.match(report, /Step minutes: build .* review .* merge /);
    assert.match(report, /Slices \(2\):\n[^]*- b Title b: 1,000,000 tokens/);
    assert.match(report, /- c Title c: tokens no records/);
    const usage = efficiencySaid(efficiency, { slice: path('M12', 'b') }, slices).said ?? '';
    assert.match(usage, /^Slice \.relay\/milestones\/M12\/b\.md: 13.3 min/);
    assert.match(usage, /Findings: none/);
  });

  test('same-numbers-as-page: the list says what trendOf says, in exact integers, and no records is never 0', () => {
    seed();
    const { efficiency } = runtime.sliceRecords;
    const rows = efficiency.milestones();
    const list = rows.map((r) => ({ milestone: r.milestoneId, measures: r.measures }));
    const said = efficiencySaid(efficiency, {}, slices).said ?? '';
    const trend = trendOf(list, 1, 'tokensPerSlice');
    assert.ok(said.includes(`Tokens per slice: ${Math.round((list[1].measures.tokensPerSlice ?? 0)).toLocaleString('en-US')} (${fromSaid('tokensPerSlice', trend)}, ${trend.verdict})`), said);
    assert.doesNotMatch(said, /M\d+k|\dM\b/);
    // a milestone with slices but no token record says so
    core().run('INSERT INTO plan_milestones (project, position, id, title, line, section) VALUES (?, 3, ?, ?, 1, ?)', P, 'M13', 'Bare', '');
    slice('d', path('M13', 'd'), 'M13', 'rd', 5, T0 + 400 * MIN);
    const bare = efficiencySaid(efficiency, {}, slices).said ?? '';
    assert.match(bare, /M13: Bare[^]*Tokens per slice: no records/);
  });

  test('unknown-refused: an unknown milestone or slice is refused with the ones there are', () => {
    seed();
    const { efficiency } = runtime.sliceRecords;
    assert.match(efficiencySaid(efficiency, { milestone: 'M99' }, slices).problem ?? '', /no milestone "M99".*Milestones: M11, M12/);
    assert.match(efficiencySaid(efficiency, { slice: 'nope.md' }, slices).problem ?? '', /nope\.md.*Slices: .*M11\/a\.md, .*M12\/b\.md/);
  });

  test('lead-told: any agent may read it, and the tools paragraph names it beside relay_health', () => {
    const tool = READ_TOOLS.find((one) => one.name === 'efficiency_report');
    assert.equal(tool?.audience, 'any');
    assert.match(RELAY_TOOLS_NOTE, /relay_health\. What the slices cost.*efficiency_report/);
  });
});
