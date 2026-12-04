// test-seconds: 90
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandRunner } from '../commands/CommandRunner';
import { composeDownCommand, composeNameOf } from './compose';
import { recordPath, useRecordsRoot } from '../records';
import { capDiff, capStat, DIFF_INLINE_MAX, STAT_MAX_FILES } from './pipeline';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import { LocalTestSlots, runsAtOnce, SlotQueue } from './testSlots';
import { serviceDown } from '../product/ProductRuns';
import { activityOfLog, checkQuestion, isWait, plainSentence, afterChanges, afterNoChange, afterTestsFailed, approvedOf, heldOf, milestoneAllMerged, nextAsk, noVerdictIs, outcomeOf, progressOf, proofOf, restartsOf, reviewOf, shownAs, stateOf, timesOf, triesOf, type LogData, type LogEvent, type LogKind } from './sliceLog';

async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** An event list written by hand: each event one tick after the last. */
function list(...events: { [K in LogKind]: [K, LogData[K]] }[LogKind][]): LogEvent[] {
  return events.map(([kind, data], index) => ({ sliceId: 's', seq: index + 1, at: (index + 1) * 1000, kind, data }) as LogEvent);
}
const begun: ['begun', LogData['begun']] = ['begun', { runId: 'r', title: 'Tags', builder: 'Coder', spec: 'Build it', specPath: '.relay/milestones/m1/01-tags.md', lanes: [], reviewers: ['Critic'] }];
const started = (reason: LogData['agent_started']['reason'], n = 1): ['agent_started', LogData['agent_started']] => ['agent_started', { role: 'build', step: `build#${n}`, taskId: `t${n}`, agent: 'Coder', reason }];
const ended = (n = 1, okay = true): ['agent_ended', LogData['agent_ended']] => ['agent_ended', { role: 'build', step: `build#${n}`, taskId: `t${n}`, agent: 'Coder', ok: okay }];
const diff = (files: number, reason: LogData['diff']['reason'] = 'build'): ['diff', LogData['diff']] => ['diff', { reason, files, added: files * 3, removed: 0, paths: Array.from({ length: files }, (_, at) => `f${at}.txt`) }];
const ran = (exit: number, more: Partial<LogData['test']> = {}): ['test', LogData['test']] => ['test', { command: 'npm test', exit, stamp: 'x', ...more }];
const verdict = (said: LogData['verdict']['verdict'], round = 1, findings: LogData['verdict']['findings'] = []): ['verdict', LogData['verdict']] => ['verdict', { round, key: 'Critic/', agent: 'Critic', verdict: said, findings }];

suite('The new core: a slice read from its event list (pure rules)', () => {
  test('a slice with no events is planned; its state is the one it last entered', () => {
    assert.equal(stateOf([]), 'planned');
    assert.equal(shownAs([]), undefined);
    const events = list(begun, ['state', { to: 'building', why: 'build' }], started('build'), ended(), diff(2), ['state', { to: 'testing' }]);
    assert.equal(stateOf(events), 'testing');
    assert.deepEqual(shownAs(events), { state: 'checking', reason: null });
  });

  test('the map to today\'s screens: building, checking, reviewing, merging once approved, done; held for the owner shows as failed, stopped as stopped', () => {
    const building = list(begun, ['state', { to: 'building' }]);
    assert.deepEqual(shownAs(building), { state: 'building', reason: null });
    const checking = list(begun, ['state', { to: 'building' }], ['state', { to: 'testing' }], ran(0), ['state', { to: 'checking' }]);
    assert.deepEqual(shownAs(checking), { state: 'reviewing', reason: null });
    const approved = [...checking, ...list(['approved', { why: 'approve' }])].map((event, index) => ({ ...event, seq: index + 1 }) as LogEvent);
    assert.equal(approvedOf(approved), true);
    assert.deepEqual(shownAs(approved), { state: 'merging', reason: null });
    const merged = [...approved, ...list(['merge', { step: 'merged', commit: 'abc1234def' }], ['state', { to: 'merged' }])].map((event, index) => ({ ...event, seq: index + 1 }) as LogEvent);
    assert.deepEqual(shownAs(merged), { state: 'done', reason: null });
    assert.deepEqual(shownAs(list(begun, ['state', { to: 'building' }], ['held', { kind: 'owner', text: 'Nothing was changed.', will: 'It waits for your answer.', tried: [] }])), { state: 'failed', reason: 'Nothing was changed.' });
    assert.deepEqual(shownAs(list(begun, ['state', { to: 'building' }], ['held', { kind: 'stopped', text: 'Stopped by you.', will: '', tried: [] }])), { state: 'stopped', reason: null });
    // (held for the baseline, it is still where it is: Relay has something left to do)
    assert.deepEqual(shownAs(list(begun, ['state', { to: 'testing' }], ['held', { kind: 'baseline', text: 'Waiting for the baseline.', will: '', tried: [] }])), { state: 'checking', reason: null });
  });

  test('what holds a slice is the last hold nothing has lifted: a release, a retry, a new build or a move lifts it', () => {
    const held: ['held', LogData['held']] = ['held', { kind: 'baseline', text: 'Waiting for the baseline.', will: 'It carries on by itself.', tried: [] }];
    assert.equal(heldOf(list(begun, ['state', { to: 'testing' }], held))?.kind, 'baseline');
    assert.equal(heldOf(list(begun, ['state', { to: 'testing' }], held, ['released', { why: 'passes again' }])), null);
    assert.equal(heldOf(list(begun, ['state', { to: 'testing' }], held, ['retried', { by: 'owner', why: '' }])), null);
    assert.equal(heldOf(list(begun, ['state', { to: 'testing' }], held, ['note', { text: 'said from outside' }]))?.kind, 'baseline', 'a note lifts nothing');
  });

  test('tries are counted from what Relay measured, in the go it is on; a retry starts them from nothing', () => {
    const events = list(begun, ['state', { to: 'building' }], started('build'), ended(), diff(0), started('nochange', 2), ended(2), diff(0, 'nochange'));
    assert.deepEqual(triesOf(events), { noChange: 2, testsFailed: 0, round: 1, replans: 0, builds: 2 });
    const failing = list(begun, ['state', { to: 'testing' }], ran(1), ran(127, { cannotStart: true }), ran(1), ran(0));
    assert.equal(triesOf(failing).testsFailed, 2, 'a run that could not start is the recipe\'s, not a try of the slice');
    assert.equal(triesOf([...failing, ...list(['retried', { by: 'owner', why: '' }])].map((event, index) => ({ ...event, seq: index + 1 }) as LogEvent)).testsFailed, 0);
    const rounds = list(begun, ['state', { to: 'checking' }], ['round', { round: 1, outcome: 'changes' }]);
    assert.equal(triesOf(rounds).round, 2);
  });

  test('triesOf resets testsFailed after each closed review round (changes or fixes) so post-review fixes get a fresh test budget', () => {
    const preReview = list(begun, ['state', { to: 'building' }], started('build'), ended(), diff(1), ['state', { to: 'testing' }], ran(1), ran(1), ran(0), ['state', { to: 'checking' }]);
    assert.equal(triesOf(preReview).testsFailed, 2);
    const afterChanges = list(...preReview.map((event) => [event.kind, event.data] as never), ['round', { round: 1, outcome: 'changes' }], ['state', { to: 'building', why: 'review' }]);
    assert.equal(triesOf(afterChanges).testsFailed, 0);
    const postChangesFail = list(...afterChanges.map((event) => [event.kind, event.data] as never), ran(1));
    assert.equal(triesOf(postChangesFail).testsFailed, 1);
    assert.equal(afterTestsFailed(triesOf(postChangesFail)), 'builder');

    const afterFixes = list(...postChangesFail.map((event) => [event.kind, event.data] as never), ran(0), ['state', { to: 'checking' }], ['round', { round: 2, outcome: 'fixes' }], ['state', { to: 'building', why: 'small' }]);
    assert.equal(triesOf(afterFixes).testsFailed, 0);
    assert.equal(triesOf(list(...afterFixes.map((event) => [event.kind, event.data] as never), ran(1), ran(1))).testsFailed, 2);
  });

  test('every move is a rule of its own: nothing changed, the tests failed, changes asked for, no verdict given', () => {
    assert.equal(afterNoChange({ noChange: 1, replans: 0 }), 'again');
    assert.equal(afterNoChange({ noChange: 2, replans: 0 }), 'replan');
    assert.equal(afterNoChange({ noChange: 2, replans: 1 }), 'ask');
    assert.equal(afterTestsFailed({ testsFailed: 1 }), 'builder');
    assert.equal(afterTestsFailed({ testsFailed: 2 }), 'builder');
    assert.equal(afterTestsFailed({ testsFailed: 3 }), 'ask');
    assert.equal(afterChanges({ round: 2, replans: 0 }, 1), 'builder');
    assert.equal(afterChanges({ round: 2, replans: 0 }, 2), 'replan');
    assert.equal(afterChanges({ round: 2, replans: 1 }, 2), 'ask');
    assert.deepEqual([0, 1, 2, 3].map(nextAsk), ['review', 'verdict', 'fallback', 'none']);
    assert.deepEqual(['small', 'normal', 'ui', 'risky'].map(noVerdictIs), ['no_objection', 'no_objection', 'held', 'held']);
    assert.equal(outcomeOf(['approve', 'approve_with_fixes']), 'fixes');
    assert.equal(outcomeOf(['approve', 'changes_needed', 'approve_with_fixes']), 'changes');
    assert.equal(outcomeOf(['approve']), 'approve');
    assert.equal(restartsOf(list(begun, ['agent_ended', { role: 'build', step: 'build#1', taskId: 't1', agent: 'Coder', ok: false, why: 'reported_failed' }], ['agent_ended', { role: 'build', step: 'build#2', taskId: 't2', agent: 'Coder', ok: false, why: 'interrupted' }]), 'build'), 1, 'reported_failed breaks consecutive crash count');
    assert.equal(restartsOf(list(begun, ['agent_ended', { role: 'build', step: 'build#1', taskId: 't1', agent: 'Coder', ok: false, why: 'declined' }], ['agent_ended', { role: 'build', step: 'build#2', taskId: 't2', agent: 'Coder', ok: false, why: 'interrupted' }]), 'build'), 1, 'declined breaks consecutive crash count');
  });

  test('its proof line, its times, its progress line and its Activity all come from the same list', () => {
    const events = list(
      begun,
      ['state', { to: 'building', why: 'build' }],
      started('build'),
      ended(),
      diff(2),
      ['state', { to: 'testing' }],
      ran(0, { passed: 12 }),
      ['state', { to: 'checking' }],
      ['check', { round: 1, tier: 'small', why: 'small', seats: [{ agent: 'Critic', shard: '', reason: 'named' }] }],
      verdict('approve'),
      ['round', { round: 1, outcome: 'approve' }],
      ['approved', { why: 'approve' }],
      ['merge', { step: 'merged', commit: 'abc1234def', files: ['f0.txt', 'f1.txt'] }],
      ['state', { to: 'merged' }],
    );
    assert.equal(proofOf(events), 'tests passed (12) · Small check: Critic approved · merged as abc1234');
    // How every acceptance check stands, read from the same list (`reviewOf`): the reviewers rule on the whole slice
    assert.deepEqual(reviewOf(events), { stage: 'approved', by: ['Critic'], findings: [] });
    assert.deepEqual(reviewOf(events.slice(0, 9)).stage, 'checking');
    assert.deepEqual(reviewOf(events.slice(0, 6)).stage, 'none');
    assert.deepEqual(timesOf(events, 99_000), { startedAt: 1000, mergedAt: 14_000, building: 4000, testing: 2000, checking: 6000, merging: 0, held: 0, waitingMerge: 0, waitingTests: 0 });
    assert.equal(progressOf(events.slice(0, 6)), 'Relay is running the tests');
    assert.deepEqual(
      activityOfLog(events).map((entry) => `${entry.step} | ${entry.actors.map((actor) => actor.name).join(', ')} ${entry.text}`),
      ['Build | Relay handed the build to Coder', 'Build | Coder built it · 2 files +6 −0', 'Test | Relay ran npm test · 12 passed', 'Check: Small | Critic approved', 'Merged | Relay added it to the project as abc1234 · 2 files'],
    );
  });

  test('where the time went: a wait for a test slot and for the merge lock is its line while it lasts, a line of its Activity and a part of its times once over; giving way at the merge is said as that', () => {
    const events = list(
      begun,
      ['state', { to: 'building', why: 'build' }],
      started('build'),
      ended(),
      diff(1),
      ['state', { to: 'testing' }],
      ['merge', { step: 'waiting_slot', behind: 'the tests of M2 11' }],
      ['merge', { step: 'waiting_slot', behind: 'the tests of M2 11', ms: 120_000 }],
      ran(0),
      ['state', { to: 'checking' }],
      ['approved', { why: 'not_reviewed' }],
      ['merge', { step: 'started' }],
      ['merge', { step: 'waiting_lock', behind: 'M2 11' }],
    );
    assert.equal(progressOf(events.slice(0, 7)), 'waiting for the tests of M2 11 to finish');
    assert.equal(progressOf(events.slice(0, 8)), 'Relay is running the tests');
    assert.equal(progressOf(events), 'waiting to merge after M2 11');
    const times = timesOf(events, 20_000);
    assert.deepEqual([times.waitingTests, times.waitingMerge], [120_000, 7000]);
    // (a wait cut short by a quit is never ended: it is over once anything else happens to the slice)
    const cut = list(...events.slice(0, 7).map((event) => [event.kind, event.data] as never), ran(0), ['state', { to: 'checking' }]);
    assert.equal(progressOf(cut), 'being checked');
    assert.equal(timesOf(cut, 99_000).waitingTests, 1000);
    const back = list(...events.slice(0, 12).map((event) => [event.kind, event.data] as never), ['merge', { step: 'waiting_lock', behind: 'M2 11', ms: 3000 }], ['merge_step', { name: 'tested', ms: 500 }], ['test', { command: 'npm test', exit: 1, stamp: 'y', merged: true, failures: ['test_a'] }], ['merge', { step: 'gave_way', why: 'tests', files: [], text: '1 failing' }], ['state', { to: 'building', why: 'tests', from: 'merge' }], started('tests', 2));
    assert.equal(progressOf(back), 'fixing what fails on the merged result');
    assert.equal(approvedOf(back), false, 'back in Building it is not on its way into the project');
    assert.equal(triesOf(back).testsFailed, 0, 'a failure on the merged result is no try of its builder\'s');
    const said = activityOfLog(back).map((entry) => `${entry.step} | ${entry.text}`);
    assert.deepEqual(said.filter((line) => /waited|gave way/.test(line)), ['Test | waited 2 min for the tests of M2 11 to finish', 'Merged | waited 3 s to merge, after M2 11', 'Merged | merge: gave way (its merged result failed) · back to building']);
    // (back to Testing, then Checking: its check stands, and it is on its way into the project again)
    const again = list(...back.map((event) => [event.kind, event.data] as never), ended(2), diff(1, 'tests'), ['state', { to: 'testing' }], ran(0), ['state', { to: 'checking' }]);
    assert.equal(approvedOf(again), true);
  });

  test('the app\'s one queue of test slots: first asked, first served; a wait says whom it waits for, with its project when that is another; an engine that stops lets go of all of its own', () => {
    assert.deepEqual([runsAtOnce(0, 11), runsAtOnce(undefined, 12), runsAtOnce(0, 16), runsAtOnce(3, 11), runsAtOnce(40, 11)], [1, 1, 2, 3, 8]);
    const queue = new SlotQueue(() => 1);
    const granted: string[] = [];
    const told: string[] = [];
    queue.take('1:1', 'the tests of M2 11', 'tiktok', () => granted.push('M2 11'), undefined, 'e1');
    queue.take('2:1', 'the tests of Side 08', 'tiktok', () => granted.push('Side 08'), (behind) => told.push(`Side 08 waits for ${behind}`), 'e1');
    queue.take('3:1', 'the baseline of wan-editor', 'wan-editor', () => granted.push('baseline'), (behind) => told.push(`baseline waits for ${behind}`), 'e2');
    assert.deepEqual(granted, ['M2 11']);
    assert.deepEqual(told, ['Side 08 waits for the tests of M2 11', 'baseline waits for the tests of M2 11 in tiktok']);
    queue.give('1:1');
    assert.deepEqual(granted, ['M2 11', 'Side 08']);
    assert.equal(told.at(-1), 'baseline waits for the tests of Side 08 in tiktok');
    queue.drop('e1');
    assert.deepEqual(granted, ['M2 11', 'Side 08', 'baseline']);
    assert.deepEqual(queue.counts, { holding: 1, waiting: 0 });
  });

  test('a milestone may be released when every slice of it is merged', () => {
    assert.equal(milestoneAllMerged(['merged', 'merged']), true);
    assert.equal(milestoneAllMerged(['merged', 'checking']), false);
    assert.equal(milestoneAllMerged([]), false);
  });

  test('the running product refreshed after its merge is an event of its own, "product refreshed", under Merged; a merged slice stays merged', () => {
    const events = list(begun, ['merge', { step: 'merged', commit: 'abc1234def' }], ['state', { to: 'merged' }], ['refreshed', { ok: true, text: 'reloaded the Blender daemons, restarted physics · 12 s', ms: 12_000 }], ['refreshed', { ok: false, text: '`scripts/dev/reload-daemons.sh --rebuild` ended with exit code 1.', ms: 3000 }]);
    assert.equal(stateOf(events), 'merged');
    assert.deepEqual(
      activityOfLog(events).slice(-2).map((entry) => `${entry.step} | ${entry.kind} | ${entry.text}`),
      ['Merged | note | product refreshed: reloaded the Blender daemons, restarted physics · 12 s', 'Merged | failed | product not refreshed: `scripts/dev/reload-daemons.sh --rebuild` ended with exit code 1.'],
    );
  });
});

const steps = (...list: Record<string, unknown>[]) => list;
const verdictOf = (said: string, findings?: Record<string, unknown>[], more: Record<string, unknown> = {}) => ({ relay: { tool: 'verdict', args: { verdict: said, ...(findings ? { findings } : {}) } }, ...more });
const NOT_ASKED = 'what it does now';

/** The project's commands, scripted: each run of the tests takes the next result (the last one repeats); anything else passes. */
class Tests implements CommandRunner {
  readonly calls: { cwd: string; command: string }[] = [];
  results: { code: number | null; tail?: string }[] = [{ code: 0 }];
  /** Runs when a test run begins (a test holds one open here). */
  before: ((cwd: string) => Promise<void>) | undefined;
  /** What a command other than the tests answers, by its text (the product's backup command). */
  others: Record<string, { code: number | null; tail?: string }> = {};
  /** Decides a run's result from where it runs (the merge copy, a build copy), before `results` is asked. */
  decide: ((cwd: string) => { code: number | null; tail?: string } | undefined) | undefined;
  /** How many runs of the tests are under way now, and the most there ever were at once. */
  running = 0;
  most = 0;
  async run(input: { cwd: string; command: string }) {
    this.calls.push({ cwd: input.cwd, command: input.command });
    if (this.others[input.command]) {
      return { timedOut: false, tail: '', ...this.others[input.command] };
    }
    // (what Relay itself asks of Docker about a copy's containers is no run of the tests)
    if (/\bdocker (compose|ps)\b/.test(input.command)) {
      return { code: 0, timedOut: false, tail: '' };
    }
    // (only runs of the tests are counted: an install is no test run)
    const counted = /(^|\s)test(\s|$)/.test(input.command) ? 1 : 0;
    this.running += counted;
    this.most = Math.max(this.most, this.running);
    try {
      await this.before?.(input.cwd);
      const decided = this.decide?.(input.cwd);
      const result = decided ?? (this.results.length > 1 ? (this.results.shift() as { code: number | null; tail?: string }) : this.results[0]);
      return { code: result.code, timedOut: false, tail: result.tail ?? '' };
    } finally {
      this.running -= counted;
    }
  }
}

/**
 * The six-state pipeline, driven through the engine with scripted agents on a real repository (docs/plans/relay-core.md,
 * stage 3). Each case is one of the ways a slice went wrong in the evidence; each ends with the slice Merged, or held
 * with one plain question, and never anything in between.
 */
suite('The new core: the slice pipeline', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let tests: Tests;
  const SPEC = '.relay/milestones/m1/01-parser.md';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const subjects = () => git('log', '--format=%s', 'main').split('\n');
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  const marker = (name: string) => path.join(world.dir, name);
  const record = (specPath = SPEC) => runtime.sliceRecords.get(repo, specPath);
  const events = (specPath = SPEC) => ((slice) => (slice ? runtime.pipeline.log.of(slice.id) : []))(record(specPath));
  // (the merge's own steps and waits are times, not moves: looked at by the tests that are about them)
  const kinds = (specPath = SPEC) => events(specPath).filter((event): boolean => event.kind !== 'merge_step' && !(event.kind === 'merge' && (event.data.step === 'behind' || event.data.step === 'testing')) && !isWait(event)).map((event) => (event.kind === 'state' ? `→${event.data.to}` : event.kind === 'held' ? `held:${event.data.kind}` : event.kind === 'agent_started' ? `${event.data.role}:${event.data.reason ?? event.data.ask ?? ''}` : event.kind === 'test' ? `test:${event.data.cannotStart ? 'cannot start' : event.data.exit}${event.data.merged ? ' (merged)' : ''}` : event.kind === 'verdict' ? `verdict:${event.data.verdict}${event.data.assumed ? ' (assumed)' : ''}` : event.kind === 'merge' ? `merge:${event.data.step}` : event.kind === 'replan' ? `replan:${event.data.step}` : event.kind === 'diff' ? `diff:${event.data.files}` : event.kind));
  const startOn = async () => {
    world.commands = tests;
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
  };
  const build = async (specPath = SPEC) => {
    const started = await runtime.request('slice.start', { specPath, cwd: repo, agentName: 'Lead' });
    assert.equal(started.ok, true, JSON.stringify(started));
    await waitFor('its record', () => !!record(specPath));
  };
  const merged = async (specPath = SPEC, ms = 60000) => {
    await waitFor(`${specPath} to be merged or held for the owner`, () => stateOf(events(specPath)) === 'merged' || heldOf(events(specPath))?.kind === 'owner', ms);
    assert.equal(stateOf(events(specPath)), 'merged', kinds(specPath).join(' '));
    await waitFor('its record to say done', () => record(specPath)?.state === 'done');
  };
  const held = async (kind: string, specPath = SPEC) => {
    await waitFor(`${specPath} to be held (${kind})`, () => heldOf(events(specPath))?.kind === kind || stateOf(events(specPath)) === 'merged');
    assert.equal(heldOf(events(specPath))?.kind, kind, kinds(specPath).join(' '));
  };
  const questions = () => runtime.journal.listSessions().flatMap((session) => runtime.journal.listItems(session.id)).filter((item) => item.kind === 'question' && item.payload.state === 'open');

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    tests = new Tests();
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    // The builder writes a file and simply ends its reply: nothing is reported. The reviewer gives the one verdict field
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'The parser reads a file and prints its lines.', only: NOT_ASKED });
    world.agents.Critic.onDispatch = steps(verdictOf('approve'));
  });
  teardown(async () => {
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('the straight path: built, tested, checked and merged by Relay; the builder reports nothing, and the owner is asked nothing', async () => {
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds(), ['begun', '→building', 'build:build', 'agent_ended', 'copy', 'diff:1', '→testing', 'test:0', '→checking', 'check', 'review:review', 'agent_ended', 'verdict:approve', 'round', 'approved', 'does_now:', 'agent_ended', 'does_now', 'merge:started', 'merge:merged', '→merged']);
    assert.equal(read('a.txt'), 'built\n');
    assert.equal(subjects().length, 2, subjects().join(' | '));
    assert.equal(git('status', '--porcelain'), '');
    const slice = record();
    assert.equal(slice?.state, 'done');
    assert.equal(slice?.doesNow, 'The parser reads a file and prints its lines.');
    assert.equal(slice?.mergeCommit, git('rev-parse', '--short=7', 'HEAD'));
    assert.deepEqual(questions(), [], 'nothing was asked');
    // What the screens read: the view's derived fields, and the Activity, from the list alone
    const view = (await runtime.request('slices.list', { project: repo })) as { ok: true; value: { core?: { state: string; proof: string } }[] };
    assert.equal(view.value[0].core?.state, 'merged');
    assert.match(view.value[0].core?.proof ?? '', /^tests passed · Small check: Critic approved · merged as [0-9a-f]{7}$/);
    // Where it is, as every reader (`get`, `list`, `byId`, `view`) sees it, comes from the same event list even if the
    // raw slices.state column still lags behind: done, nothing under way, its checks approved
    runtime['core'].run("UPDATE slices SET state = 'reviewing' WHERE id = ?", slice?.id ?? '');
    const rawState = runtime['core'].get<{ state: string }>('SELECT state FROM slices WHERE id = ?', slice?.id ?? '')?.state;
    const lagging = runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>);
    assert.deepEqual([rawState, record()?.state, lagging.state, lagging.live, lagging.progress, lagging.core?.review.stage, lagging.detail], ['reviewing', 'done', 'done', null, null, 'approved', `merged into ${slice?.mergedInto ?? 'your branch'} as ${slice?.mergeCommit}`]);
    runtime['core'].run("UPDATE slices SET state = 'done' WHERE id = ?", slice?.id ?? '');
    const activity = (await runtime.request('slice.activity', { project: repo, specPath: SPEC })) as { ok: true; value: { step: string; text: string }[] };
    assert.deepEqual(activity.value.map((entry) => entry.step), ['Build', 'Build', 'Build', 'Test', 'Check: Small', 'Check: Small', 'Check: Small', 'Merged', 'Merged', 'Merged']);
    // Unchanged main skipped re-running tests in the merge copy and recorded retest_skipped
    assert.equal(tests.calls.some((call) => call.cwd === repo || /merge$/.test(call.cwd)), false);
    assert.equal(runtime.git.list(repo).some((action) => action.kind === 'retest_skipped' && action.runId === slice?.runId), true);
  });
  test('a project with its own rule for commit messages (a commit-msg hook that takes only "type(scope): subject"): every commit Relay makes there is one the rule takes; the hook is asked, never run by a commit, and changes nothing', async () => {
    // The project's rule, as tiktok has one: a hook git is set to use, that names the scopes it takes. It also writes
    // in the file it is given, as some do: that must never reach a commit
    const asked = marker('hook-asked');
    fs.mkdirSync(path.join(repo, '.githooks'));
    fs.writeFileSync(
      path.join(repo, '.githooks', 'commit-msg'),
      `#!/bin/sh\necho "$1" >> "${asked}"\nsubject=$(head -n 1 "$1")\necho "written by the hook" >> "$1"\necho "$subject" | grep -Eq '^(feat|fix|chore|docs|test|revert)\\((web|repo|docs)\\): [^ ].{0,60}$' || { echo "commit-check: \\"$subject\\": not 'type(scope): subject' with type feat|fix|chore|docs|test|revert and scope web|repo|docs" >&2; exit 1; }\n`,
      { mode: 0o755 },
    );
    git('config', 'core.hooksPath', '.githooks');
    git('add', '-A');
    execFileSync('git', ['commit', '-q', '--no-verify', '-m', 'chore(repo): add the commit rule'], { cwd: repo });
    fs.rmSync(asked, { force: true });
    await startOn();
    // Another tool leaves a file in the folder: Relay commits it at the merge, under the same rule
    fs.writeFileSync(path.join(repo, 'left-by-another-tool.txt'), 'x\n');
    await build();
    await merged();
    assert.deepEqual(subjects(), ['feat(repo): 01-parser', 'chore(repo): changes made outside Relay', 'chore(repo): add the commit rule', 'start']);
    assert.doesNotMatch(git('log', '--format=%B', 'main'), /written by the hook/);
    // The hook was asked about a file of the message alone, in a folder of its own: never git's own message file
    const files = fs.readFileSync(asked, 'utf8').trim().split('\n');
    assert.ok(files.length >= 2);
    assert.ok(files.every((file) => /relay-msg-[^/]+\/COMMIT_EDITMSG$/.test(file)), files.join(' '));
    // Nothing was refused in the end, so nothing is said of it, and nobody was asked
    assert.equal(events().some((event) => event.kind === 'note' && /rule for commit messages/.test(event.data.text)), false);
    assert.deepEqual(questions(), []);
    assert.equal(git('status', '--porcelain'), '');
  });

  test('a rule that takes no message Relay can write never stops a merge: it is committed all the same, and the slice\'s list says so', async () => {
    fs.mkdirSync(path.join(repo, '.githooks'));
    fs.writeFileSync(path.join(repo, '.githooks', 'commit-msg'), '#!/bin/sh\necho "commit-check: every subject needs a ticket, like ABC-123" >&2\nexit 1\n', { mode: 0o755 });
    git('config', 'core.hooksPath', '.githooks');
    git('add', '-A');
    execFileSync('git', ['commit', '-q', '--no-verify', '-m', 'the rule'], { cwd: repo });
    await startOn();
    await build();
    await merged();
    assert.deepEqual(subjects(), ['feat: 01-parser', 'the rule', 'start']);
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note' && /rule for commit messages/.test(event.data.text)).map((event) => event.data.text), ['the project\'s own rule for commit messages refused "feat: 01-parser" and Relay\'s second wording of it (commit-check: every subject needs a ticket, like ABC-123): it is committed with that message all the same']);
    assert.deepEqual(questions(), []);
  });

  test('the owner\'s data cannot be backed up because the product is not running: there is no live data to protect, so the slice is merged and its list says no backup was taken', async () => {
    // tiktok, 2026-11-30: "Your data could not be backed up: service "db" is not running", held to be tried again for ever
    fs.mkdirSync(path.join(fs.realpathSync(world.dir), 'records'), { recursive: true });
    fs.writeFileSync(path.join(fs.realpathSync(world.dir), 'records', 'run.json'), JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', backup: 'make backup' }));
    tests.others['make backup'] = { code: 1, tail: 'service "db" is not running' };
    await startOn();
    await build();
    await merged();
    assert.equal(tests.calls.filter((call) => call.command === 'make backup' && call.cwd === repo).length, 1, 'tried once, in the project folder');
    assert.equal(kinds().includes('merge:blocked'), false, kinds().join(' '));
    assert.equal(kinds().includes('held:retrying'), false);
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text), ['no backup of your data was taken: the product was not running']);
    assert.deepEqual(questions(), []);
  });

  test('the product runs but the service that holds its data is down (tiktok, Side Requests 09: "service \\"db\\" is not running"): no live data to protect, so it is merged at once, with a quiet note', async () => {
    fs.mkdirSync(path.join(fs.realpathSync(world.dir), 'records'), { recursive: true });
    fs.writeFileSync(path.join(fs.realpathSync(world.dir), 'records', 'run.json'), JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', backup: 'docker compose exec -T db pg_dump -U app app' }));
    tests.others['docker compose exec -T db pg_dump -U app app'] = { code: 1, tail: 'service "db" is not running' };
    world.ports[5199] = { pid: '4242', command: 'node server.js' };
    await startOn();
    await build();
    await merged();
    assert.equal(tests.calls.filter((call) => call.command.includes('pg_dump')).length, 1, 'tried once');
    assert.equal(kinds().includes('held:retrying'), false, kinds().join(' '));
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text), ['no backup of your data was taken: its database (db) was not running']);
    assert.equal(record()?.state, 'done');
    assert.deepEqual([serviceDown('Error: no such service: postgres', undefined), serviceDown('container wan-db-1 is not running', 'docker compose -f x.yml exec -T -u postgres db pg_dumpall'), serviceDown('pg_dump: error: out of disk', 'docker compose exec -T db pg_dump')], ['postgres', 'db', undefined]);
  });

  test('the product is running and its backup fails: the merge is held and tried again by itself, three goes; then it is merged with a loud note, and the owner is never asked', async () => {
    fs.mkdirSync(path.join(fs.realpathSync(world.dir), 'records'), { recursive: true });
    fs.writeFileSync(path.join(fs.realpathSync(world.dir), 'records', 'run.json'), JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', backup: 'make backup' }));
    tests.others['make backup'] = { code: 1, tail: 'pg_dump: error: out of disk' };
    // (something answers at the product's address: it runs, started outside Relay)
    world.ports[5199] = { pid: '4242', command: 'node server.js' };
    await startOn();
    await build();
    await merged();
    assert.equal(tests.calls.filter((call) => call.command === 'make backup').length, 3);
    assert.equal(kinds().filter((kind) => kind === 'merge:blocked').length, 2, kinds().join(' '));
    assert.equal(kinds().filter((kind) => kind === 'held:retrying').length, 2);
    const held = events().find((event): event is LogEvent<'held'> => event.kind === 'held');
    assert.equal(held?.data.text, 'Your data could not be backed up: pg_dump: error: out of disk.');
    assert.equal(held?.data.will, 'Relay tries again by itself.');
    // (each try said once in its Activity, by its hold, in one grammatical line)
    const said = activityOfLog(events()).map((entry) => entry.text).filter((text) => /backed up/i.test(text));
    assert.deepEqual(said.slice(0, 2), ['your data could not be backed up: pg_dump: error: out of disk. Relay tries again by itself.', 'your data could not be backed up: pg_dump: error: out of disk. Relay tries again by itself.']);
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text), ['NO BACKUP OF YOUR DATA WAS TAKEN BEFORE THIS MERGE. Relay tried 3 times and each failed. Your data could not be backed up: pg_dump: error: out of disk. Back it up from the Run page before you use what this slice changed']);
    assert.deepEqual(questions(), []);
    assert.equal(record()?.state, 'done');
  });

  test('a merge lands while the product runs: its refresh rule runs once in the project folder, and the slice\'s list says "product refreshed" after it is merged', async () => {
    // (wan-editor, 2026-11-30: the daemons kept the old code until someone restarted them by hand)
    fs.mkdirSync(path.join(fs.realpathSync(world.dir), 'records'), { recursive: true });
    fs.writeFileSync(path.join(fs.realpathSync(world.dir), 'records', 'run.json'), JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', refresh: [{ when: '*', run: 'make reload', what: 'reloaded the daemons' }] }));
    world.ports[5199] = { pid: '4242', command: 'node server.js' };
    world.refreshTiming = { settleMs: 30, answerMs: 5 };
    await startOn();
    await build();
    await merged();
    await waitFor('the refresh', () => events().some((event) => event.kind === 'refreshed'));
    assert.deepEqual(tests.calls.filter((call) => call.command === 'make reload').map((call) => call.cwd), [repo]);
    const refreshed = events().find((event): event is LogEvent<'refreshed'> => event.kind === 'refreshed');
    assert.equal(refreshed?.data.ok, true);
    assert.match(refreshed?.data.text ?? '', /^reloaded the daemons · \d+ s$/);
    assert.deepEqual(kinds().slice(-2), ['→merged', 'refreshed']);
    assert.match(runtime.product.view(repo).refresh?.line ?? '', /^Refreshed after 01 merged: reloaded the daemons · \d+ s$/);
    assert.deepEqual(questions(), []);
  });

  test('the builder changes nothing: asked again once, then Lead re-plans once, and it is built from the new plan', async () => {
    const count = marker('coder-count');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED, nth: { file: count, is: [3, 4, 5, 6] } }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => kind !== 'copy').slice(0, 13), ['begun', '→building', 'build:build', 'agent_ended', 'diff:0', 'build:nochange', 'agent_ended', 'diff:0', 'replan:asked', 'replan:done', '→building', 'build:replanned', 'agent_ended']);
    assert.match(String(events().find((event) => event.kind === 'agent_started' && event.data.reason === 'nochange')?.data && (events().find((event) => event.kind === 'agent_started' && event.data.reason === 'nochange') as LogEvent<'agent_started'>).data.brief), /^You changed nothing:/);
    // Lead was asked in the slice's own chat, in plain words, and the owner was asked nothing
    const lead = runtime.orchestration.getRun(record()?.runId as string)?.coordinatorSessionId as string;
    assert.match(String(runtime.journal.listItems(lead).find((item) => item.kind === 'user_message')?.payload.text), /cannot be finished as it is planned: its builder was asked 2 times and changed nothing/);
    assert.deepEqual(questions(), []);
  });

  test('the builder never changes anything: after the re-plan, one plain question; "Try again" carries on from where it is', async () => {
    const count = marker('coder-count');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED, nth: { file: count, is: [5, 6, 7] } }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await held('owner');
    assert.equal(kinds().filter((kind) => kind === 'diff:0').length, 4);
    assert.equal(kinds().filter((kind) => kind === 'replan:asked').length, 1, 'Lead re-plans once, never twice');
    const asked = questions();
    assert.equal(asked.length, 1);
    assert.match(String(asked[0].payload.title), /^Relay asked Coder to build "01-parser" 2 times, and had Lead re-plan it in between, and nothing in the project was changed\./);
    assert.match(String(asked[0].payload.title), /What Relay tried first:\n- Asked Coder to build it, 2 times: nothing was changed\.\n- Had Lead re-plan it once\./);
    assert.doesNotMatch(String(asked[0].payload.title), /git|branch|commit|worktree/i, 'never a git or code question');
    // Today's screens: it shows as failed, with what holds it, and it no longer takes a place among the builds under way
    await waitFor('its record to say failed', () => record()?.state === 'failed');
    assert.equal(runtime.activeSpecs().length, 0);
    const view = runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>);
    assert.equal(view.core?.held?.kind, 'owner');
    assert.equal(view.core?.state, 'building', 'it is where it is: failed is not a state');
    // The owner's answer: tried again, from where it is
    const answered = await runtime.request('session.answer', { sessionId: asked[0].sessionId, questionId: asked[0].itemId, answer: { optionId: 'again' } });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await waitFor('it to carry on', () => heldOf(events())?.kind !== 'owner', 3000).catch(() => assert.fail(`${kinds().join(' ')} | ${JSON.stringify(world.logged.filter((line) => line.level === 'warn').slice(-5))}`));
    assert.equal(kinds().includes('retried'), true);
    await merged();
    assert.equal(subjects().length, 2);
  });

  test('the tests fail twice, then pass: the end of the output goes back to the builder each time, and no reviewer sees it until they pass', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: parser\n' }, { code: 1, tail: '1 failing: parser again\n' }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(test|build|review|→)/.test(kind)), ['→building', 'build:build', '→testing', 'test:1', '→building', 'build:tests', '→testing', 'test:1', '→building', 'build:tests', '→testing', 'test:0', '→checking', 'review:review', '→merged']);
    const fix = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.reason === 'tests');
    assert.match(fix[0].data.brief ?? '', /1 failing: parser\n/);
    assert.match(fix[1].data.brief ?? '', /1 failing: parser again\n/);
    assert.equal(runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).core?.tries.testsFailed, 2);
    assert.deepEqual(questions(), []);
  });

  test('the tests fail three times: one plain question, with what Relay tried; the owner\'s Try again gives the builder three more', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    tests.results = [{ code: 0 }, { code: 1, tail: 'fails\n' }, { code: 1, tail: 'fails\n' }, { code: 1, tail: 'fails\n' }, { code: 0 }];
    // (a project whose tests run in containers)
    fs.writeFileSync(path.join(repo, 'docker-compose.yml'), 'services:\n  db:\n    image: postgres:16\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'its containers');
    await startOn();
    await build();
    await held('owner');
    assert.equal(kinds().filter((kind) => kind === 'test:1').length, 3);
    // While it waits for the owner, what its tests left running in its copy's own containers is taken down
    const copy = runtime.worktrees?.list().find((worktree) => worktree.state === 'ready' && /slice/.test(worktree.branch))?.path as string;
    await waitFor('the held slice\'s containers to be taken down', () => tests.calls.some((call) => call.command === composeDownCommand(composeNameOf(copy), copy)));
    assert.match(String(questions()[0].payload.title), /^"01-parser" is built, but the project's tests still fail on it after 3 tries by Coder, and they pass on the project without it\./);
    const failure = runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).failure;
    // (what failed, as the builder is given it: here the run's whole output is one line)
    assert.equal(failure?.output, 'The output:\n\nfails');
    assert.equal(failure?.tried.length, 2);
    // (the Board's Try again: the same as answering the question)
    assert.deepEqual((await runtime.request('slice.retry', { project: repo, specPath: SPEC })) as unknown, { ok: true, value: { did: 'merge' } });
    await merged();
    assert.deepEqual(questions(), [], 'its question was closed with it');
  });

  test('the test command cannot start: the recipe\'s fault, not the slice\'s. It waits for the baseline and carries on by itself when that passes', async () => {
    tests.results = [{ code: 0 }, { code: 127, tail: 'sh: npm: command not found\n' }];
    await startOn();
    await build();
    await held('baseline');
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'failed', 'the baseline was run again, and says so');
    assert.deepEqual(kinds().filter((kind) => /^(test|build|held)/.test(kind)), ['build:build', 'test:cannot start', 'held:baseline'], kinds().join(' '));
    assert.equal(record()?.state, 'checking', 'it is where it is, not failed');
    // (its line is the one a slice waiting to start has; what holds it, whole, is its event list's)
    assert.equal(runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).detail, 'waiting until the project can be built: see Relay’s note');
    assert.match(runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).core?.held?.text ?? '', /^Waiting for the baseline\. The project's tests could not be run in its copy: `npm test` could not start\./);
    assert.deepEqual(questions(), [], 'nobody is asked about a slice for what is the project\'s set-up');
    assert.equal(fs.existsSync(path.join(path.dirname(repo), 'records', 'rules.md')), false, 'no test command was looked for or written from inside a slice');
    // The project's set-up is put right (here: the command runs again), and the baseline passes
    tests.results = [{ code: 0 }];
    await runtime.newCore.runBaseline(repo);
    await merged();
    assert.equal(kinds().includes('released'), true);
    assert.equal(kinds().some((kind) => kind === 'build:tests'), false, 'its builder was never sent to fix it');
  });

  test('the test command cannot start in the slice\'s copy only, though the baseline passes: after 3 tries the owner is asked, with named buttons, not held for ever', async () => {
    await startOn();
    // (it starts on the project itself, and never in the slice's copy)
    tests.decide = (cwd) => (/\/baseline$/.test(cwd) ? { code: 0 } : { code: 127, tail: 'sh: npm: command not found\n' });
    await build();
    await held('owner');
    assert.equal(kinds().filter((kind) => kind === 'test:cannot start').length, 3, kinds().join(' '));
    const [question] = questions();
    assert.match(String(question?.payload.title), /could not start in "[^"]+"'s copy, 3 times/);
    assert.deepEqual((question?.payload.options as { label: string }[]).map((option) => option.label), ['Let Lead look at it', 'Stop this slice']);
  });

  test('a failure the project shows without the slice is the recipe\'s too: main is tested again before the builder is asked', async () => {
    await startOn();
    // (main moved since the baseline was proven: another tool committed there)
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b, broken by another tool\n');
    git('commit', '-q', '-am', 'by another tool');
    tests.results = [{ code: 1, tail: 'b is broken\n' }, { code: 1, tail: 'b is broken\n' }];
    await build();
    await held('baseline');
    assert.deepEqual(kinds().filter((kind) => /^(test|build|held)/.test(kind)), ['build:build', 'test:1', 'held:baseline']);
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'failed');
    tests.results = [{ code: 0 }];
    await runtime.newCore.runBaseline(repo);
    await merged();
  });

  test('the slice that fixes a failing baseline is never held for that baseline: its failing test goes back to its builder', async () => {
    await startOn();
    tests.results = [{ code: 1, tail: 'main is broken\n' }];
    await runtime.newCore.runBaseline(repo);
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'failed');
    // ("Ask Lead to fix it": this slice is the one let build)
    runtime.newCore.exempt(repo, SPEC);
    tests.results = [{ code: 1, tail: 'still broken\n' }, { code: 0 }];
    await build();
    await waitFor('its builder to be given the failure', () => kinds().includes('build:tests') || kinds().includes('held:baseline'));
    assert.equal(kinds().includes('held:baseline'), false, kinds().join(' '));
    assert.equal(kinds().includes('build:tests'), true, kinds().join(' '));
    // Merged, its own passing tests are the passing baseline: the failed one is not waited on, nor run a second time
    const baselineRuns = () => tests.calls.filter((call) => /\/baseline$/.test(call.cwd)).length;
    const before = baselineRuns();
    await merged();
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
    assert.equal(runtime.newCore.baselineOf(repo)?.commit, git('rev-parse', '--short=7', 'main'));
    assert.equal(baselineRuns(), before, 'adopted from the merge, not run again');
  });

  test('the slice that fixes the set-up, whose tests cannot start in its copy: its builder is given it back, and the owner is asked in the end; never held for the baseline', async () => {
    await startOn();
    tests.results = [{ code: 127, tail: 'sh: npm: command not found\n' }];
    await runtime.newCore.runBaseline(repo);
    runtime.newCore.exempt(repo, SPEC);
    await build();
    await held('owner');
    assert.equal(kinds().includes('held:baseline'), false, kinds().join(' '));
    assert.equal(kinds().includes('build:tests'), true, kinds().join(' '));
    // (here its builder changed nothing when given it back, so the no-change rule asked first; either way, bounded)
    assert.equal(questions().length, 1);
  });

  test('a reviewer gives no verdict: asked once more for just the verdict, then replaced once; an agent\'s wording never fails a slice', async () => {
    const count = marker('critic-count');
    world.agents.Critic.onDispatch = steps({ say: 'Looks fine to me, approved!', nth: { file: count, is: [1, 2] } }, verdictOf('approve', undefined, { nth: { file: count, is: [3] } }));
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(review|verdict)/.test(kind)), ['review:review', 'review:verdict', 'review:fallback', 'verdict:approve']);
    const asks = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'review');
    assert.deepEqual(asks.map((event) => event.data.why ?? 'verdict'), ['no_verdict', 'no_verdict', 'verdict']);
    assert.equal(asks[0].data.sessionId, asks[1].data.sessionId, 'asked again in the chat that read the work');
    assert.notEqual(asks[1].data.sessionId, asks[2].data.sessionId, 'the fallback is another chat');
    assert.deepEqual(questions(), []);
  });

  test('an agent silent in the middle of its reply is not left there: Relay ends that go, says so in the list, and gives the step again', async () => {
    // (tiktok, 2026-11-30: a real reviewer waited 45 minutes on a test run of its own that never ended; Relay's health
    // look noted "an agent has been in the middle of a reply without doing anything", and the slice sat in Checking)
    const count = marker('critic-silent');
    world.pipelineTiming = { ...world.pipelineTiming, silentMs: 600, tickMs: 40 };
    world.agents.Critic.onDispatch = steps({ say: 'Waiting for my test run to finish.', nth: { file: count, is: [1] } }, { hang: true, nth: { file: count, is: [1] } }, verdictOf('approve', undefined, { nth: { file: count, is: [2, 3] } }));
    await startOn();
    await build();
    await merged();
    const asks = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'review');
    assert.deepEqual(asks.map((event) => event.data.why ?? 'verdict'), ['silent', 'verdict']);
    const said = events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text);
    assert.equal(said.filter((text) => /^Critic was in the middle of a reply and had done nothing for 1 minutes: Relay ended that go, and gives the step again$/.test(text)).length, 1, said.join(' | '));
    assert.deepEqual(kinds().filter((kind) => /^verdict/.test(kind)), ['verdict:approve']);
    assert.deepEqual(questions(), [], 'nothing is asked of the owner');
  });

  test('an agent that waits on the owner in the middle of its reply is not silent: its go is not ended, however long the owner takes', async () => {
    world.permissions = 'ask';
    world.pipelineTiming = { ...world.pipelineTiming, silentMs: 600, tickMs: 40 };
    world.agents.Coder.onDispatch = steps({ permission: { id: 'p1', title: 'Run the migration', kind: 'execute' }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await waitFor('its builder to ask', () => questions().length === 1);
    // (well past the silence Relay allows an agent that is merely stuck)
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(events().some((event) => event.kind === 'agent_ended'), false, kinds().join(' '));
    assert.equal(events().some((event) => event.kind === 'note' && /had done nothing/.test(event.data.text)), false);
    const asked = questions()[0];
    const answered = await runtime.request('session.answer', { sessionId: asked.sessionId, questionId: asked.itemId, answer: { optionId: 'allow' } });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await waitFor('its build to end', () => events().some((event) => event.kind === 'agent_ended' && event.data.role === 'build'));
    assert.deepEqual(events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build').map((event) => event.data.ok), [true], kinds().join(' '));
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length, 1, 'the build was given once');
  });

  test('a reviewer that never gives a verdict is no objection for a small check: said plainly in its proof, and it is merged', async () => {
    world.agents.Critic.onDispatch = steps({ say: 'I think it is fine.' });
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(review|verdict)/.test(kind)), ['review:review', 'review:verdict', 'review:fallback', 'verdict:approve (assumed)']);
    assert.match(runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).core?.proof ?? '', /Small check: Critic gave no verdict/);
  });

  test('approve with small fixes: the findings go to the builder once, the tests run again, and it is merged with no second check', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    world.agents.Critic.onDispatch = steps(verdictOf('approve_with_fixes', [{ text: 'Name the constant.', severity: 'small', file: 'a.txt', line: 1 }]));
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(test|build|review|verdict|round|approved|→)/.test(kind)), ['→building', 'build:build', '→testing', 'test:0', '→checking', 'review:review', 'verdict:approve_with_fixes', 'round', '→building', 'build:small', '→testing', 'test:0', '→checking', 'approved', '→merged']);
    assert.match((events().find((event) => event.kind === 'agent_started' && event.data.reason === 'small') as LogEvent<'agent_started'>).data.brief ?? '', /1\. \[Small\] a\.txt:1: Name the constant\. \(from Critic\)/);
  });

  suite('the small fixes after an approval, on the Fast model tier', () => {
    const FAST = { runner: 'Fake', runnerKind: 'generic', model: 'fake-fast', why: 'Coder runs on Fake · fake-fast from the Fast tier (small fixes after an approval), at low effort.', tag: 'Fast tier', effort: 'low' };
    const asked: Array<{ agent: string; step?: string; tier?: string }> = [];
    const coderChats = () => runtime.orchestration.listRunDispatches(record()?.runId as string).filter((dispatch) => dispatch.agentName === 'Coder').map((dispatch) => dispatch.sessionId);
    const brief = (reason: string) => (events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.reason === reason).at(-1) as LogEvent<'agent_started'>).data.brief ?? '';
    const withFixes = () => {
      world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
      world.agents.Critic.onDispatch = steps(verdictOf('approve_with_fixes', [{ text: 'Name the constant.', severity: 'small', file: 'a.txt', line: 1 }]));
    };
    const routing = (fast: typeof FAST | undefined) => {
      asked.length = 0;
      world.routeFor = (agentName, need) => {
        const step = (need as { step?: string }).step;
        asked.push({ agent: agentName, ...(step ? { step } : {}), ...(need.tier ? { tier: need.tier } : {}) });
        return step === 'fix' ? fast : undefined;
      };
    };

    test('unconfigured tiers or a pinned builder (no Fast route for a fix): the fixes go on in the builder\'s own chat, on its own route; no other turn is asked about a fix', async () => {
      withFixes();
      routing(undefined);
      await startOn();
      await build();
      await merged();
      const [built, fixed] = coderChats();
      assert.equal(fixed, built, 'the same chat');
      assert.equal(runtime.journal.getSession(fixed as string)?.runner?.route, undefined, 'on the builder\'s own route');
      assert.doesNotMatch(brief('small'), /fresh session/);
      assert.deepEqual(asked.filter((entry) => entry.step), [{ agent: 'Coder', step: 'fix' }], 'only the small-fix turn asks for the Fast tier');
      assert.ok(asked.filter((entry) => entry.agent === 'Critic').every((entry) => !entry.step), 'a check is never asked as a fix');
    });

    test('the Fast route on the builder\'s own AI tool: the same chat goes on, switched to the Fast model, with the fix points in front of it', async () => {
      world.fakeArgs = ['--options'];
      withFixes();
      routing(FAST);
      await startOn();
      await build();
      await merged();
      const [built, fixed] = coderChats();
      assert.equal(fixed, built, 'the same chat');
      const runner = runtime.journal.getSession(fixed as string)?.runner ?? {};
      assert.deepEqual(runner.chosen, { model: 'fake-fast' });
      assert.equal(runner.fixOn, 'fake-fast');
      assert.match(brief('small'), /1\. \[Small\] a\.txt:1: Name the constant\./);
      assert.doesNotMatch(brief('small'), /fresh session/);
    });

    test('the Fast route where the builder\'s chat cannot go on: a fresh chat on it, told the plan and the work so far, kept to the Fast pool; a later tests turn leaves it', async () => {
      withFixes();
      // (the tests fail once after the small fixes: a tests turn is never moved to Fast)
      let run = 0;
      tests.decide = (cwd) => (/slice/.test(cwd) && !/[\\/]merge$/.test(cwd) ? ((run += 1) === 2 ? { code: 1, tail: 'failed\n' } : { code: 0 }) : undefined);
      routing(FAST);
      await startOn();
      await build();
      await merged();
      const [built, fixed, after] = coderChats();
      assert.notEqual(fixed, built, 'a fresh chat');
      const runner = runtime.journal.getSession(fixed as string)?.runner ?? {};
      assert.deepEqual([(runner.route as typeof FAST).runner, (runner.route as typeof FAST).model], ['Fake', 'fake-fast']);
      assert.deepEqual(runner.routeNeed, { step: 'fix' }, 'a usage limit carries it on in the Fast pool');
      const said = brief('small');
      assert.match(said, /1\. \[Small\] a\.txt:1: Name the constant\./);
      assert.match(said, /You start this in a fresh session/);
      assert.match(said, /git diff --stat/);
      assert.deepEqual(kinds().filter((kind) => /^build/.test(kind)), ['build:build', 'build:small', 'build:tests']);
      assert.ok(after && after !== fixed, 'the tests turn does not go on in the Fast chat');
      assert.equal(runtime.journal.getSession(after as string)?.runner?.route, undefined, 'it is on the builder\'s own route');
      assert.match(brief('tests'), /You start this in a fresh session/);
    });
  });

  test('changes needed twice: the builder fixes, the same reviewer looks again at its own findings, then Lead re-plans once and it is built again', async () => {
    const count = marker('critic-count');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    world.agents.Critic.onDispatch = steps(verdictOf('changes_needed', [{ text: 'It loses the last line.', severity: 'must' }], { nth: { file: count, is: [1, 2] } }), verdictOf('approve', undefined, { nth: { file: count, is: [3] } }));
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(build|review|verdict|replan)/.test(kind)), ['build:build', 'review:review', 'verdict:changes_needed', 'build:review', 'review:review', 'verdict:changes_needed', 'replan:asked', 'replan:done', 'build:replanned', 'review:review', 'verdict:approve']);
    const looks = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'review');
    assert.match(looks[1].data.brief ?? '', /^Look again at your own points only/);
    assert.match(looks[1].data.brief ?? '', /It loses the last line\./);
    assert.deepEqual(questions(), []);
  });

  test('its check is never satisfied: after its rounds and one re-plan, the one question, in plain words with the reviewer\'s own plain sentence and never its finding; "Build it again from a new plan" has Lead re-plan it first', async () => {
    const count = marker('critic-count');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    const finding = { text: 'High: `instagram_ticket` caches one ticket per uid in self._ig_tickets for 120s (backend/app/client.py lines 81, 84).', severity: 'must' };
    const asks = (plain?: string) => ({ relay: { tool: 'verdict', args: { verdict: 'changes_needed', findings: [finding], ...(plain ? { plain } : {}) } } });
    world.agents.Critic.onDispatch = steps({ ...asks('Fresh reads can fail for two minutes after every sign-in.'), nth: { file: count, is: [1, 2, 3, 4] } }, verdictOf('approve', undefined, { nth: { file: count, is: [5] } }));
    await startOn();
    await build();
    await held('owner');
    assert.equal(kinds().filter((kind) => kind === 'replan:done').length, 1);
    const asked = questions();
    assert.equal(asked.length, 1);
    const title = String(asked[0].payload.title);
    assert.equal(title.split('\n')[0], '"01-parser" was built, checked 4 times and re-planned once, and its Critic check is still not satisfied: fresh reads can fail for two minutes after every sign-in. Build it again from a new plan, or stop it?');
    assert.doesNotMatch(title, /instagram_ticket|_ig_tickets|client\.py|lines? \d|`/, 'the finding is never quoted to the owner');
    assert.deepEqual((asked[0].payload.options as { id: string; label: string }[]).map((option) => option.label), ['Build it again from a new plan', 'Stop this slice']);
    // The finding itself is where it was: in the slice's list
    assert.equal(events().filter((event): event is LogEvent<'verdict'> => event.kind === 'verdict').at(-1)?.data.findings[0].text, finding.text);
    // The owner's go-ahead: Lead re-plans it, it is built again, and this time its check is satisfied
    const answered = await runtime.request('session.answer', { sessionId: asked[0].sessionId, questionId: asked[0].itemId, answer: { optionId: 'again' } });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await merged();
    const after = kinds().slice(kinds().lastIndexOf('retried'));
    assert.deepEqual(after.filter((kind) => /^(retried|replan|build|review|verdict)/.test(kind)), ['retried', 'replan:asked', 'replan:done', 'build:replanned', 'review:review', 'verdict:approve']);
    assert.deepEqual(questions(), []);
  });

  test('the one question\'s sentence is the reviewer\'s only when it is plain: with none, or with one that names code, the fixed words are said', () => {
    assert.equal(plainSentence('A second account\'s pause is ignored, so its reads go on while it should rest.'), 'A second account\'s pause is ignored, so its reads go on while it should rest');
    for (const code of ['`sp.ticket` is issued with the wrong revision', 'The cache in self._ig_tickets is kept for 120s', 'backend/app/security/outbound_gate.py still passes a lambda', 'installation_current was deleted', 'OutboundCallGate never compares the ticket', 'instagramTicket caches one ticket', 'See lines 81 and 84', 'It calls refresh() twice', 'client.py keeps a raw client', '', 'Bad.']) {
      assert.equal(plainSentence(code), undefined, code);
    }
    const begun = { seq: 1, at: 1, kind: 'begun', data: { runId: 'r', title: 'The gate' } } as unknown as LogEvent;
    const list = (...kinds: [string, Record<string, unknown>][]) => [begun, ...kinds.map(([kind, data], index) => ({ seq: index + 2, at: index + 2, kind, data }) as unknown as LogEvent)];
    const verdict = (agent: string, plain?: string) => ['verdict', { round: 2, key: agent, agent, verdict: 'changes_needed', findings: [{ text: 'x_y is wrong', severity: 'must' }], ...(plain ? { plain } : {}) }] as [string, Record<string, unknown>];
    const round = ['round', { round: 2, outcome: 'changes' }] as [string, Record<string, unknown>];
    assert.equal(checkQuestion(list(verdict('Security'), round, verdict('Security', 'self._cache is stale'), round), 'The gate').text, '"The gate" was built, checked twice, and its Security check is still not satisfied: it still finds problems it wants fixed. Build it again from a new plan, or stop it?');
    assert.equal(checkQuestion(list(round, verdict('Security'), verdict('Reviewer', 'Old sign-ins are still accepted.'), round), 'The gate').text, '"The gate" was built, checked twice, and its Security and Reviewer checks are still not satisfied: old sign-ins are still accepted. Build it again from a new plan, or stop it?');
  });

  test('a clash at the merge: the lock is given back first, its builder settles it in its own copy as a step of the pipeline, and the slice is still merged; the owner is asked nothing', async () => {
    // (the builder settles a clash by writing the file whole, without git's markers, and ending its reply: Relay finishes the merge)
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    let changed = false;
    tests.before = async () => {
      if (!changed) {
        changed = true;
        fs.writeFileSync(path.join(repo, 'a.txt'), 'changed outside Relay\n');
      }
    };
    // Whenever its builder is given a step, nothing holds the merge lock
    const held: { reason: string; lock: number; queue: number }[] = [];
    runtime.pipeline.crashAt = (point) => {
      if (point === 'builder_started') {
        // (the step is about to be written: what it is for is the state it entered)
        const open = { data: { reason: events().filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1)?.data.why } };
        held.push({ reason: open?.data.reason ?? '', lock: runtime.orchestrator.landing.size, queue: (runtime as unknown as { mergeQueue: unknown[] }).mergeQueue.length });
      }
      return false;
    };
    await build();
    await merged();
    assert.deepEqual(subjects(), ['feat: 01-parser', 'chore: changes made outside Relay', 'start']);
    assert.match(read('a.txt'), /^built by /);
    assert.deepEqual(kinds().filter((kind) => /^(merge|→|build)/.test(kind)), ['→building', 'build:build', '→testing', '→checking', 'merge:started', 'merge:clash', 'merge:gave_way', '→building', 'build:clash', '→testing', '→checking', 'merge:started', 'merge:merged', '→merged']);
    assert.deepEqual(held.find((one) => one.reason === 'clash'), { reason: 'clash', lock: 0, queue: 0 }, 'the lock was given back before its builder was asked to settle the clash');
    // No separate task under the lock: its builder's own step, in its own chat, with the files named
    assert.equal(runtime.orchestration.listTasks(record()?.runId as string).some((task) => task.title.startsWith('Settle a clash')), false);
    const step = events().find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.reason === 'clash');
    assert.match(step?.data.brief ?? '', /both changed a\.txt/);
    assert.match(step?.data.brief ?? '', /Then end your reply\./);
    assert.doesNotMatch(step?.data.brief ?? '', /report_done/);
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text.replace(/[0-9a-f]{7}/, 'COMMIT')), ['1 file was changed outside Relay and committed as COMMIT: a.txt.', 'it changes a.txt, which work merged before it changed too: Coder settled the clash in its own copy']);
    assert.deepEqual(questions(), []);
  });

  for (const point of ['builder_started', 'agent_ended', 'measured', 'tests_ran', 'reviewer_started', 'verdicts_in', 'merge_started', 'merge_ended']) {
    test(`a crash at "${point}", then advance: the step is done again safely, the slice ends Merged, and there is one commit on main`, async () => {
      await startOn();
      let crashed = 0;
      runtime.pipeline.crashAt = (at) => at === point && crashed++ === 0;
      await build();
      await waitFor('the crash', () => crashed > 0);
      await runtime.pipeline.quiet();
      await runtime.pipeline.advance((record() as NonNullable<ReturnType<typeof record>>).id);
      await merged();
      assert.deepEqual(subjects(), ['feat: 01-parser', 'start'], 'one commit on main');
      const tasks = runtime.orchestration.listTasks(record()?.runId as string);
      assert.equal(tasks.filter((task) => task.role === 'build').length, 1, 'the builder was not started twice');
      assert.equal(tasks.filter((task) => task.role === 'review').length, 1, 'the reviewer was not started twice');
      assert.equal(kinds().filter((kind) => kind === '→merged').length, 1);
      assert.equal(kinds().filter((kind) => kind === 'merge:merged').length, 1);
    });
  }

  test('Relay is restarted while the builder works: its step is given again at the next start, and the slice is merged', async () => {
    const count = marker('coder-count');
    world.agents.Coder.onDispatch = steps({ wait: 60000, nth: { file: count, is: [1] }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await waitFor('the builder to be at work', () => fs.existsSync(count));
    await runtime.shutdown();
    runtime = await world.start();
    await merged();
    assert.equal(events().some((event) => event.kind === 'agent_ended' && !event.data.ok), true, 'the go that was cut off is on record');
    assert.deepEqual(subjects(), ['feat: 01-parser', 'start']);
  });

  test('Relay is killed while the builder works, and carries on at the next start (the product\'s way): the builder is told to simply end its reply, and a report it makes all the same wakes nobody', async () => {
    // (what a real builder did, 2026-11-29: told "report with report_done" after the restart, it did, and Lead was woken for a reply with nothing to do)
    const count = marker('coder-count');
    world.continueAfterRestart = true;
    world.agents.Coder.onDispatch = steps({ wait: 60000, nth: { file: count, is: [1] }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    world.agents.Coder.onMail = steps({ write: { path: 'a.txt', text: 'built\n' } }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'Built the parser.', doesNow: 'The parser reads a file.' } } });
    await startOn();
    await build();
    await waitFor('the builder to be at work', () => fs.existsSync(count));
    await runtime.shutdown();
    runtime = await world.start();
    await merged();
    assert.deepEqual(subjects(), ['feat: 01-parser', 'start']);
    const run = runtime.orchestration.getRun(record()?.runId as string);
    const builder = runtime.orchestration.listRunDispatches(run?.id as string)[0].sessionId as string;
    const told = runtime.journal.listItems(builder).filter((item) => item.kind === 'user_message').map((item) => String(item.payload.text));
    assert.equal(kinds().includes('copy'), true, 'how its copy was made ready is still said, though Relay restarted since it was made');
    assert.match(told[1], /^\[restart\] You were cut off/);
    assert.match(told[1], /simply end your reply/);
    assert.doesNotMatch(told[1], /report_done/);
    // Lead's chat, which is in charge of the job, was sent nothing and made no reply
    const lead = run?.coordinatorSessionId as string;
    assert.deepEqual(runtime.orchestration.inbox(lead).filter((message) => message.type === 'worker_done'), []);
    assert.deepEqual(runtime.journal.listTurns(lead), []);
    assert.equal(record()?.doesNow, 'The parser reads a file.');
    assert.deepEqual(questions(), []);
  });

  test('the builder runs out of allowance mid-build: the step goes to what it runs on next, in the same copy', async () => {
    const count = marker('coder-count');
    world.agents.Coder.onDispatch = steps({ say: 'You have hit your usage limit.', nth: { file: count, is: [1] }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, nth: { file: count, is: [2, 3] }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    world.nextRouteFor = () => ({ runner: 'Other Tool', runnerKind: 'generic', model: 'x', why: 'Coder is out of usage on its first choice, so this runs on Other Tool.', tag: 'fallback', sameTool: false });
    await startOn();
    await build();
    await merged();
    const goes = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build');
    assert.deepEqual(goes.map((event) => event.data.why ?? 'ended'), ['out_of_usage', 'ended']);
    assert.notEqual(goes[0].data.sessionId, goes[1].data.sessionId);
    assert.equal((runtime.journal.getSession(goes[1].data.sessionId as string)?.runner?.route as { runner?: string } | undefined)?.runner, 'Other Tool');
    assert.equal(runtime.worktrees?.list().length, 1, 'one copy, for both goes');
  });

  test('two slices side by side: each in its own copy, both merged, one commit each', async () => {
    const OTHER = '.relay/milestones/m1/02-other.md';
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, only: '01-parser\\.md' }, { write: { path: 'c.txt', text: 'other\n' }, only: '02-other\\.md' }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await build(OTHER);
    assert.equal(runtime.activeSpecs().length, 2);
    await merged();
    await merged(OTHER);
    assert.deepEqual(subjects().sort(), ['feat: 01-parser', 'feat: 02-other', 'start']);
    assert.equal(read('a.txt'), 'built\n');
    assert.equal(read('c.txt'), 'other\n');
    assert.equal(runtime.activeSpecs().length, 0);
    // The one merged second found main had moved on since its copy started: the other slice, by its number and commit
    const [first, second] = [SPEC, OTHER].sort((a, b) => (record(a)?.mergedAt ?? 0) - (record(b)?.mergedAt ?? 0));
    const behind = events(second).find((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'behind');
    assert.equal(events(first).some((event) => event.kind === 'merge' && event.data.step === 'behind'), false, 'main had not moved for the first');
    assert.deepEqual(behind?.data.slices?.map((slice) => [slice.tag, slice.commit]), [[first === SPEC ? '01' : '02', record(first)?.mergeCommit]]);
    assert.equal(behind?.data.commits, 1);
    assert.equal(behind?.data.base, runtime.worktrees?.get(runtime.orchestration.getRun(record(second)?.runId as string)?.worktreeId as string)?.baseCommit);
  });

  test('the owner stops a slice: it is held as stopped, its work kept; stopped is not a state', async () => {
    const count = marker('coder-count');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, nth: { file: count, is: [1] } }, { wait: 60000 });
    await startOn();
    await build();
    await waitFor('the builder to be at work', () => fs.existsSync(count) && runtime.worktrees?.list().some((copy) => fs.existsSync(path.join(copy.path, 'a.txt')) && fs.readFileSync(path.join(copy.path, 'a.txt'), 'utf8') === 'built\n') === true);
    const stopped = (await runtime.request('slice.stop', { project: repo, specPath: SPEC })) as { ok: boolean; value: { problem: string | null } };
    assert.equal(stopped.value.problem, null);
    await waitFor('its record to say stopped', () => record()?.state === 'stopped');
    assert.equal(heldOf(events())?.kind, 'stopped');
    assert.equal(stateOf(events()), 'building');
    assert.equal(runtime.worktrees?.list().filter((copy) => copy.state === 'ready').length, 1, 'its copy, with its work, is kept');
  });

  // What the first run with real agents showed, or left to be closed (docs/plans/relay-core.md, "Proved with a real agent")

  test('the tests run on the merged result are in the slice\'s list: its Activity says them under Merged, and they are no try of its builder\'s', async () => {
    await startOn();
    // Advance main once the slice copy starts testing so merged-result tests run
    let moved = false;
    tests.before = async (cwd) => {
      if (!moved && /slice/.test(cwd)) {
        moved = true;
        fs.writeFileSync(path.join(repo, 'other.txt'), 'moved main\n');
        git('add', 'other.txt');
        git('commit', '-q', '-m', 'main moved');
      }
    };
    await build();
    await merged();
    const runs = events().filter((event): event is LogEvent<'test'> => event.kind === 'test');
    assert.deepEqual(runs.map((event) => !!event.data.merged), [false, true]);
    assert.equal(runs[1].seq > (events().find((event) => event.kind === 'merge' && event.data.step === 'started') as LogEvent).seq, true);
    assert.equal(triesOf(events()).testsFailed, 0);
    const activity = (await runtime.request('slice.activity', { project: repo, specPath: SPEC })) as { ok: true; value: { step: string; text: string }[] };
    assert.deepEqual(activity.value.filter((entry) => entry.step === 'Merged').map((entry) => entry.text.replace(/[0-9a-f]{7}/, 'COMMIT')), ['said what it does now: The parser reads a file and prints its lines.', 'began the merge: approved by Critic in round 1', 'found main had moved on: 01 started from COMMIT; 1 commit since', 'ran npm test on the merged result · passed', 'added it to the project as COMMIT']);
  });

  test('a merged result that fails once and passes when run again on the same tree is a flaky test: it is merged, with a note naming it, and no agent is called', async () => {
    // (the baseline, its copy, then the merged result: fails once, passes on the second run of the same tree)
    tests.results = [{ code: 0 }, { code: 0 }, { code: 1, tail: '1 failing: once merged\n' }, { code: 0 }];
    await startOn();
    let moved = false;
    tests.before = async (cwd) => {
      if (!moved && /slice/.test(cwd)) {
        moved = true;
        fs.writeFileSync(path.join(repo, 'other.txt'), 'moved main\n');
        git('add', 'other.txt');
        git('commit', '-q', '-m', 'main moved');
      }
    };
    await build();
    await merged();
    const runs = events().filter((event): event is LogEvent<'test'> => event.kind === 'test');
    assert.deepEqual(runs.map((event) => `${event.data.exit}${event.data.merged ? ' merged' : ''}${event.data.rerun ? ' again' : ''}`), ['0', '1 merged', '0 merged again']);
    assert.equal(runs[1].data.stamp, runs[2].data.stamp, 'run again on exactly the same tree');
    assert.equal(triesOf(events()).testsFailed, 0, 'a failure on the merged result is no try of its builder\'s');
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text), ['flaky: the tests failed, then passed when run again on the same files (on the merged result)']);
    assert.deepEqual(kinds().filter((kind) => /^(merge|build)/.test(kind)), ['build:build', 'merge:started', 'merge:merged'], 'it did not give way, and its builder was not called');
    assert.deepEqual(events().filter((event): event is LogEvent<'merge_step'> => event.kind === 'merge_step').map((event) => event.data.name), ['tidied', 'combined', 'tested', 'moved'], 'the merge\'s own steps are on record, with their times');
    assert.deepEqual(questions(), []);
  });

  test('A\'s merged result fails twice: A gives the merge lock back at once and goes back to building in its own copy, B (approved, waiting) merges straight away, and A, fixed, joins the back of the queue and merges after B', async () => {
    const OTHER = '.relay/milestones/m1/02-other.md';
    // A builds a.txt; B, a little later, c.txt. Given A back from the merge, its builder fixes a.txt
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'A fixed\n' }, only: 'merged into main since' },
      { write: { path: 'a.txt', text: 'A\n' }, only: '01-parser\\.md', unless: NOT_ASKED },
      { wait: 300, only: '02-other\\.md', unless: NOT_ASKED },
      { write: { path: 'c.txt', text: 'B\n' }, only: '02-other\\.md', unless: NOT_ASKED },
      { say: 'It reads a file.', only: NOT_ASKED },
    );
    await startOn();
    // A's merged result fails (twice, on the same tree) for as long as it holds A's first try; nothing else ever fails
    const inMerge = (cwd: string) => /[\\/]merge$/.test(cwd);
    const aIs = (cwd: string) => (fs.existsSync(path.join(cwd, 'a.txt')) ? fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8') : '');
    tests.decide = (cwd) => (inMerge(cwd) && aIs(cwd) === 'A\n' ? { code: 1, tail: '1 failing: test_a\n' } : { code: 0 });
    // (A's first merge waits for B to be queued behind it, so B is seen to wait for the lock and then take it at once;
    // advance main once A begins testing so A runs merged-result tests even before B merges)
    let moved = false;
    tests.before = async (cwd) => {
      if (!moved && /slice/.test(cwd) && aIs(cwd) === 'A\n') {
        moved = true;
        fs.writeFileSync(path.join(repo, 'other.txt'), 'moved main\n');
        git('add', 'other.txt');
        git('commit', '-q', '-m', 'main moved');
      }
      if (inMerge(cwd) && aIs(cwd) === 'A\n') {
        await waitFor('B to wait for the merge lock', () => events(OTHER).some((event) => event.kind === 'merge' && event.data.step === 'waiting_lock'));
      }
    };
    const lockAt: { reason: string; lock: string[] }[] = [];
    runtime.pipeline.crashAt = (point, sliceId) => {
      if (point === 'builder_started' && sliceId === record()?.id) {
        // (the step is about to be written: what it is for is the state it entered)
        const open = { data: { reason: events().filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1)?.data.why } };
        lockAt.push({ reason: open?.data.reason ?? '', lock: [...runtime.orchestrator.landing] });
      }
      return false;
    };
    await build();
    await waitFor('A to be built', () => events().some((event) => event.kind === 'diff'));
    await build(OTHER);
    await merged(OTHER);
    await merged();
    // B went in first, then A: one commit each, A's fixed
    assert.deepEqual(subjects(), ['feat: 01-parser', 'feat: 02-other', 'main moved', 'start']);
    assert.equal(read('a.txt'), 'A fixed\n');
    assert.equal(read('c.txt'), 'B\n');
    // A: failed on the merged result twice (run again on the same tree), gave way, built again in its copy, merged
    assert.deepEqual(kinds().filter((kind) => /^(test|merge|→|build)/.test(kind)), ['→building', 'build:build', '→testing', 'test:0', '→checking', 'merge:started', 'test:1 (merged)', 'test:1 (merged)', 'merge:gave_way', '→building', 'build:tests', '→testing', 'test:0', '→checking', 'merge:started', 'test:0 (merged)', 'merge:merged', '→merged']);
    const gave = events().find((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'gave_way');
    assert.equal(gave?.data.why, 'tests');
    // (A did not hold the merge lock while its builder worked; B may have, merging meanwhile)
    const whileFixing = lockAt.find((one) => one.reason === 'tests');
    assert.ok(whileFixing, JSON.stringify(lockAt));
    assert.equal(whileFixing.lock.includes(record()?.runId as string), false, 'A gave the merge lock back before its builder was asked');
    assert.equal(whileFixing.lock.every((runId) => runId === record(OTHER)?.runId), true, JSON.stringify(whileFixing));
    // Its builder was given the failing test by name, with main brought into its copy first (B's file is there)
    const fix = events().find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.reason === 'tests');
    assert.match(fix?.data.brief ?? '', /run twice there and failed both times/);
    assert.match(fix?.data.brief ?? '', /1 failing: test_a/);
    // B waited for the lock behind A ("m1 01"), and took it as soon as A gave way: before A's builder was even started
    const bWait = events(OTHER).filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'waiting_lock');
    assert.deepEqual(bWait.map((event) => [event.data.behind, typeof event.data.ms]), [['m1 01', 'undefined'], ['m1 01', 'number']]);
    assert.ok(bWait[1].at <= (fix as LogEvent).at, 'B had the lock before A\'s builder was given its step');
    // (A, fixed, came back to the merge after B had taken the lock: B is in main before A)
    const bMerged = events(OTHER).find((event) => event.kind === 'merge' && event.data.step === 'merged') as LogEvent;
    const aMerged = events().find((event) => event.kind === 'merge' && event.data.step === 'merged') as LogEvent;
    assert.ok(bMerged.at < aMerged.at);
    // Said in A's Activity as it was
    const activity = (await runtime.request('slice.activity', { project: repo, specPath: SPEC })) as { ok: true; value: { step: string; text: string }[] };
    assert.equal(activity.value.some((entry) => entry.text === 'merge: gave way (its merged result failed) · back to building'), true, activity.value.map((entry) => entry.text).join('\n'));
    assert.deepEqual(questions(), []);
  });

  test('test slots: with one slot on this computer, no two of Relay\'s test runs ever overlap, across slices and with another project\'s run; the slice that waits says so in its line and its list', async () => {
    const slots = new LocalTestSlots(1);
    world.testSlots = slots;
    const OTHER = '.relay/milestones/m1/02-other.md';
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, only: '01-parser\\.md', unless: NOT_ASKED }, { write: { path: 'c.txt', text: 'other\n' }, only: '02-other\\.md', unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    // Each run of the tests takes a moment, so two that could overlap would
    tests.before = () => new Promise((resolve) => setTimeout(resolve, 60));
    // Another project's engine holds the one slot while this one builds (as the main process's queue would)
    const other = slots.for('tiktok');
    const release = await other.take('the tests of M2 11');
    await build();
    await waitFor('the slice to wait for the other project\'s run', () => events().some((event) => event.kind === 'merge' && event.data.step === 'waiting_slot'));
    assert.equal(progressOf(events()), 'waiting for the tests of M2 11 in tiktok to finish');
    const view = (await runtime.request('slices.list', { project: repo })) as { ok: true; value: { specPath: string; core?: { line: string } }[] };
    assert.equal(view.value.find((one) => one.specPath === SPEC)?.core?.line, 'waiting for the tests of M2 11 in tiktok to finish');
    assert.equal(tests.running, 0, 'nothing of this project ran while the other held the slot');
    await new Promise((resolve) => setTimeout(resolve, 120));
    release();
    await build(OTHER);
    await merged();
    await merged(OTHER);
    assert.equal(tests.most, 1, 'never two of Relay\'s test runs at once');
    const waits = events().filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'waiting_slot');
    assert.equal(waits[0].data.behind, 'the tests of M2 11 in tiktok');
    assert.ok((waits.find((event) => event.data.ms !== undefined)?.data.ms ?? 0) >= 90, JSON.stringify(waits));
    assert.ok(timesOf(events(), Date.now()).waitingTests >= 90);
    assert.deepEqual(slots.counts, { holding: 0, waiting: 0 }, 'every slot was given back');
  });

  test('a reviewer that changes files during its check: they are put back as they were when the tests passed, said in the list, and its verdict stands', async () => {
    // (Critic is not read only here, as an agent of the owner's own may not be: nothing but the pipeline puts its edits back)
    world.agents.Critic.onDispatch = steps({ write: { path: 'a.txt', text: 'tidied by the reviewer\n' } }, { write: { path: 'extra.txt', text: 'a file the reviewer added\n' } }, verdictOf('approve'));
    await startOn();
    await build();
    await merged();
    assert.equal(read('a.txt'), 'built\n', 'what was tested is what was merged');
    assert.equal(fs.existsSync(path.join(repo, 'extra.txt')), false);
    const note = events().find((event): event is LogEvent<'note'> => event.kind === 'note' && /during its check/.test(event.data.text));
    assert.equal(note?.data.text, '2 files were changed in its copy during its check (a.txt, extra.txt): put back as they were when the tests passed. A check only looks');
    assert.deepEqual(kinds().filter((kind) => /^verdict/.test(kind)), ['verdict:approve']);
    assert.equal(git('show', '--name-only', '--format=', 'HEAD'), 'a.txt');
    assert.deepEqual(questions(), []);
  });

  test('a builder asks Lead something and ends its reply to wait: it is still at its step, the answer wakes it, and it is not given the build a second time', async () => {
    // (the wait for an answer is longer than an idle agent is given: an agent that waits for an answer is not idle)
    world.agents.Coder.onDispatch = steps({ relay: { tool: 'ask', args: { question: 'Tabs or spaces?' } }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    world.agents.Coder.onMail = steps({ write: { path: 'a.txt', text: 'built\n' } });
    world.agents.Lead.onMail = steps({ wait: 400 }, { relay: { tool: 'reply', args: { messageId: '$message', body: 'Spaces.' } } });
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(build|agent_ended|held)/.test(kind)).slice(0, 2), ['build:build', 'agent_ended']);
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length, 1, 'the build was given once');
    assert.equal(events().some((event) => event.kind === 'agent_ended' && !event.data.ok), false, 'nobody was given up on');
    assert.equal(read('a.txt'), 'built\n');
    assert.deepEqual(questions(), []);
  });

  test('a builder asks Lead something and Lead gives no answer: Relay answers in its place, the builder decides and carries on, and the owner is asked nothing', async () => {
    world.agents.Coder.onDispatch = steps({ relay: { tool: 'ask', args: { question: 'Tabs or spaces?' } }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    world.agents.Coder.onMail = steps({ write: { path: 'a.txt', text: 'built\n' } });
    world.agents.Lead.onMail = steps({ say: 'A good question.' });
    await startOn();
    await build();
    await merged();
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length, 1, 'the build was given once');
    const builder = runtime.orchestration.listRunDispatches(record()?.runId as string)[0].sessionId as string;
    const told = runtime.journal.listItems(builder).filter((item) => item.kind === 'user_message').map((item) => String(item.payload.text));
    assert.match(told[1], /Nobody could answer your question in time\. Decide it yourself/);
    assert.deepEqual(questions(), []);
  });

  test('what it does now, when its builder says nothing: the plan\'s own outcome, never its title', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED });
    world.slicePlan = () => ({ title: 'The parser', outcome: 'You can open a file and read it line by line.', lanes: [], reviewers: ['Critic'] });
    await startOn();
    await build();
    await merged();
    const said = events().find((event): event is LogEvent<'does_now'> => event.kind === 'does_now');
    assert.deepEqual(said?.data, { text: 'You can open a file and read it line by line.', from: 'plan' });
    assert.equal(record()?.doesNow, 'You can open a file and read it line by line.');
  });

  test('a reviewer whose turn fails with a usage-limit error: classified as out_of_usage, skips the verdict nudge and moves straight to its fallback', async () => {
    const count = marker('critic-limit');
    world.agents.Critic.onDispatch = steps(
      { fail: "Internal error: You've hit your weekly limit · resets Dec 4 at 5pm (Europe/London)", nth: { file: count, is: [1] } },
      { ...verdictOf('approve'), nth: { file: count, is: [2, 3] } },
    );
    world.nextRouteFor = () => ({ runner: 'Other Tool', runnerKind: 'generic', model: 'fallback-model', why: 'Claude Code · opus ran out of usage, so Critic carries on on Other Tool · fallback-model.', tag: 'opus ran out of usage', sameTool: false, room: true, from: { runner: 'Claude Code', model: 'opus' } });
    await startOn();
    await build();
    await merged();
    const asks = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'review');
    assert.deepEqual(asks.map((event) => event.data.ask), ['review', 'fallback'], 'skips the verdict nudge on a usage-limit failure');
    const ended = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'review');
    assert.deepEqual(ended.map((event) => event.data.why ?? 'ended'), ['out_of_usage', 'ended']);
    assert.deepEqual(questions(), []);
  });

  test('a reviewer that cannot start: skips verdict, never fabricates a usage-limit fallback note, and holds even a small slice with the real start failure', async () => {
    // Non-isolatable Antigravity (fake agent command) with always-proceed triggers holdToReadOnly runner_start_failed
    fs.writeFileSync(path.join(world.dir, 'antigravity-settings.json'), JSON.stringify({ toolPermission: 'always-proceed' }));
    world.settings = { Critic: { access: 'read' } };
    world.routeFor = (agentName) => (agentName === 'Critic' ? { runner: 'Antigravity', runnerKind: 'antigravity', model: 'gemini-4-neon', why: 'Critic runs on Antigravity.', tag: 'on Antigravity' } : undefined);
    world.nextRouteFor = (session, tried) =>
      tried?.length
        ? undefined
        : { runner: 'Antigravity', runnerKind: 'antigravity', model: 'claude-opus-5-5', why: 'Antigravity · gemini-4-neon ran out of usage, so Critic carries on on Antigravity · claude-opus-5-5.', tag: 'gemini-4-neon ran out of usage', sameTool: false, room: true, from: { runner: 'Antigravity', model: 'gemini-4-neon' } };
    await startOn();
    await build();
    await waitFor('slice held because reviewer could not start', () => record()?.state === 'failed');
    const asks = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'review');
    assert.deepEqual(asks.map((event) => event.data.ask), ['review', 'fallback'], 'never sends a verdict nudge to a chat that failed to start');
    const held = events().find((event): event is LogEvent<'held'> => event.kind === 'held');
    assert.ok(held, 'small slice is held instead of silently auto-approved');
    assert.match(held.data.text, /its check could not start:/);
    assert.match(held.data.text, /cannot be kept read-only/);
    assert.doesNotMatch(held.data.text, /said neither yes nor no/);
    // No reviewer session ever received a fake "ran out of usage" route notice
    const routeNotices = runtime.journal
      .listSessions()
      .filter((session) => session.agentName === 'Critic')
      .flatMap((session) => runtime.journal.listItems(session.id))
      .filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'route')
      .map((item) => String(item.payload.text ?? ''));
    assert.equal(routeNotices.some((text) => /ran out of usage/i.test(text)), false, JSON.stringify(routeNotices));
  });

  test('fallbackFor ignores room: false and checking() holds for usage instead of silently auto-approving when reviewer attempts all hit usage limits', async () => {
    world.agents.Critic.onDispatch = steps({ fail: "Internal error: You've hit your weekly limit" });
    world.nextRouteFor = () => ({ runner: 'Other Tool', runnerKind: 'generic', model: 'exhausted-model', why: 'exhausted', tag: 'exhausted', sameTool: false, room: false, from: { runner: 'Claude Code', model: 'opus' } });
    await startOn();
    await build();
    await waitFor('slice held for usage', () => heldOf(events())?.kind === 'usage');
    assert.equal(events().some((event) => event.kind === 'verdict' && event.data.assumed), false, 'never auto-approves on out_of_usage');
    // newCoreToggleProblem blocks turning new core off while a pipeline slice is in flight
    assert.ok(runtime.newCoreToggleProblem(repo, false), 'blocks disabling new core while slice is in flight');
    // And putBack sets slices.state to planned
    const sid = record()?.id as string;
    assert.equal(await runtime.pipeline.putBack(sid), null);
    assert.equal(runtime.newCoreToggleProblem(repo, false), undefined, 'allows disabling once put back to planned');
    assert.equal(runtime.sliceRecords.byId(sid)?.state as string, 'planned');
  });

  test('declined only triggers on an initial build with zero diff; an initial build that already modified files or whose diff fails holds non-destructively', async () => {
    // 1. Genuine unbuilt initial decline (0 diff) -> declined: true with Put it back to Planned / Build it again
    world.agents.Coder.onDispatch = steps({
      relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Not built, on purpose: missing API credentials. Ask the owner first.' } },
    });
    await startOn();
    await build();
    await held('owner');
    assert.equal(events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended').at(-1)?.data.why, 'declined');
    assert.equal(heldOf(events())?.declined, true);
    assert.deepEqual((questions()[0].payload.options as { label: string }[]).map((option) => option.label), ['Put it back to Planned', 'Build it again']);
    assert.equal(await runtime.pipeline.putBack(record()?.id as string), null);

    // 2. Initial build that already changed files before reporting failed -> never declined, keeps work, full multi-sentence summary
    const OTHER = '.relay/milestones/m1/02-other.md';
    const count = marker('partial-count');
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'partial work\n' }, nth: { file: count, is: [1] }, unless: NOT_ASKED },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Blocked halfway through parsing. Second sentence: missing fixture schema prevents finishing validation.' } }, nth: { file: count, is: [1] }, unless: NOT_ASKED },
      { write: { path: 'a.txt', text: 'finished work\n' }, nth: { file: count, is: [2] }, unless: NOT_ASKED },
      { say: 'The parser finishes reading files.', only: NOT_ASKED },
    );
    await build(OTHER);
    await held('owner', OTHER);
    const heldEvent = heldOf(events(OTHER));
    assert.equal(heldEvent?.declined, undefined);
    assert.equal(events(OTHER).filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended').at(-1)?.data.why, 'reported_failed');
    assert.doesNotMatch(heldEvent?.text ?? '', /did not build/i);
    assert.match(heldEvent?.text ?? '', /Blocked halfway through parsing\. Second sentence: missing fixture schema prevents finishing validation/);
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(record(OTHER)?.runId as string)?.worktreeId as string);
    assert.equal(fs.readFileSync(path.join(copy?.path as string, 'a.txt'), 'utf8'), 'partial work\n', 'worktree changes are preserved');
    const asked = questions().find((item) => (item.payload.coreHold as { sliceId?: string } | undefined)?.sliceId === record(OTHER)?.id);
    assert.deepEqual((asked?.payload.options as { label: string }[]).map((option) => option.label), ['Try again', 'Stop this slice']);
    // Try again carries on without claiming it was previously declined on purpose
    await runtime.request('session.answer', { sessionId: asked?.sessionId, questionId: asked?.itemId, answer: { optionId: 'again' } });
    await merged(OTHER);
    const secondBuild = events(OTHER).filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build')[1];
    assert.doesNotMatch(secondBuild.data.brief ?? '', /Last time you did not build this, on purpose/);
    assert.equal(read('a.txt'), 'finished work\n');

    // 3. When worktrees.diff fails on an existing ready copy, fail safe (never classify as declined: true)
    const THIRD = '.relay/milestones/m1/03-diff-err.md';
    const worktrees = runtime.worktrees as NonNullable<typeof runtime.worktrees>;
    const origDiff = worktrees.diff.bind(worktrees);
    worktrees.diff = async () => ({ ok: false, reason: 'conflict', detail: 'snapshot failed' });
    world.agents.Coder.onDispatch = steps({
      relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Stopped unexpectedly. Second sentence: diff could not be measured.' } },
    });
    try {
      await build(THIRD);
      await held('owner', THIRD);
    } finally {
      worktrees.diff = origDiff;
    }
    assert.equal(heldOf(events(THIRD))?.declined, undefined, 'diff error fails safe without offering Put it back to Planned');
    assert.equal(events(THIRD).filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended').at(-1)?.data.why, 'reported_failed');
  });

  test('builder reports failed on failing tests: Relay reruns tests automatically once on unchanged files and carries on when a flaky test passes; modified files skip rerun and hold non-destructively', async () => {
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built\n' }, unless: `${NOT_ASKED}|tests failed on what you left` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Unrelated flaky test failed in another suite. My changes to a.txt are complete.' } }, only: 'tests failed on what you left' },
      { say: 'The parser reads lines.', only: NOT_ASKED },
    );
    // baseline passes, initial slice test fails (flaky), auto-rerun passes, merged test passes
    tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: unrelated_flaky_test\n' }, { code: 0 }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    const runs = events().filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged);
    assert.deepEqual(runs.map((event) => [event.data.exit, !!event.data.rerun]), [[1, false], [0, true]]);
    assert.equal(events().some((event) => event.kind === 'note' && /^flaky:/.test(event.data.text)), true);
    assert.deepEqual(questions(), [], 'resolved automatically without bothering the owner');

    // When the builder modified files before reporting failed during a tests step, do not falsely rerun as unchanged files
    const OTHER = '.relay/milestones/m1/02-other.md';
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'first edit\n' }, unless: `${NOT_ASKED}|tests failed on what you left` },
      { write: { path: 'a.txt', text: 'partial fix\n' }, only: 'tests failed on what you left' },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Modified parser partially. Second sentence: still blocked on missing config.' } }, only: 'tests failed on what you left' },
    );
    tests.results = [{ code: 1, tail: '1 failing: test_parser\n' }];
    await build(OTHER);
    await held('owner', OTHER);
    const otherRuns = events(OTHER).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged);
    assert.equal(otherRuns.length, 1, 'no same-files rerun when builder modified files');
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(record(OTHER)?.runId as string)?.worktreeId as string);
    assert.equal(fs.readFileSync(path.join(copy?.path as string, 'a.txt'), 'utf8'), 'partial fix\n', 'modified worktree file is preserved');
  });

  test('builder reports failed once on tests and rerun still fails: holds immediately with full multi-sentence summary and sends failure + report to Lead on replan', async () => {
    const longDetail = 'Root cause in sentence two: ' + 'token buffer overflows when trailing newline is missing '.repeat(12) + 'final detail.';
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built\n' }, unless: `${NOT_ASKED}|tests failed on what you left|rewritten by Lead` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: `Parser test still fails after investigation. ${longDetail}` } }, only: 'tests failed on what you left' },
      { write: { path: 'a.txt', text: 'built from replan\n' }, only: 'rewritten by Lead', unless: NOT_ASKED },
      { say: 'The parser handles trailing newlines.', only: NOT_ASKED },
    );
    tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: test_parser\n' }, { code: 1, tail: '1 failing: test_parser\n' }, { code: 0 }];
    await startOn();
    await build();
    await held('owner');
    // Only 2 builder turns happened (initial build + 1 tests attempt); rerun failure held immediately without build#3
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length, 2);
    assert.equal(events().filter((event) => event.kind === 'note' && /reported it could not fix the failing tests/.test(event.data.text)).length, 1, 'no duplicate note');
    const heldEvent = heldOf(events());
    assert.equal(heldEvent?.declined, undefined);
    assert.equal(heldEvent?.again, 'replan');
    assert.doesNotMatch(heldEvent?.text ?? '', /did not build/i);
    assert.match(heldEvent?.text ?? '', /Parser test still fails after investigation\. Root cause in sentence two:/);
    assert.ok((heldEvent?.text ?? '').length > 350, `expected multi-sentence summary preserved past 240 chars, got: ${heldEvent?.text}`);
    assert.ok((heldEvent?.text ?? '').length < 780, `expected summary capped around 600 chars, got length ${(heldEvent?.text ?? '').length}`);
    assert.match(heldEvent?.text ?? '', /…/);
    const [question] = questions();
    assert.deepEqual((question.payload.options as { label: string }[]).map((option) => option.label), ['Let Lead look at it', 'Stop this slice']);
    assert.match(String(question.payload.title), /Parser test still fails after investigation\. Root cause in sentence two:/);
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(record()?.runId as string)?.worktreeId as string);
    assert.equal(fs.readFileSync(path.join(copy?.path as string, 'a.txt'), 'utf8'), 'built\n', 'worktree work is preserved');

    // Clicking "Let Lead look at it" forwards both the failing test output and the builder's reported summary to Lead
    const leadId = runtime.orchestration.getRun(record()?.runId as string)?.coordinatorSessionId as string;
    const send = runtime.sessions.send.bind(runtime.sessions);
    runtime.sessions.send = ((sessionId, message) =>
      send(sessionId, /Re-plan the slice so it can be finished/.test(message.text) ? { ...message, text: `${message.text}\n\n${JSON.stringify({ steps: [{ say: 'Updated plan after checking the failure.' }] })}` } : message)) as typeof runtime.sessions.send;
    await runtime.request('session.answer', { sessionId: question.sessionId, questionId: question.itemId, answer: { optionId: 'again' } });
    await merged();
    const leadPrompt = String(runtime.journal.listItems(leadId).filter((item) => item.kind === 'user_message').at(-1)?.payload.text ?? '');
    assert.match(leadPrompt, /What Coder reported:\nParser test still fails after investigation\. Root cause in sentence two:/);
    assert.match(leadPrompt, /What fails:\n\n[\s\S]*1 failing: test_parser/);
    assert.equal(read('a.txt'), 'built from replan\n');
  });

  test('builder reports failed during review or small fixes: preserves worktree changes and holds non-destructively', async () => {
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built\n' }, unless: `${NOT_ASKED}|The check asks for changes|small fixes` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Cannot satisfy the review finding as written. Second sentence: the requested signature conflicts with the public contract.' } }, only: 'The check asks for changes' },
    );
    world.agents.Critic.onDispatch = steps(verdictOf('changes_needed', [{ text: 'Change the public return type.', severity: 'must', file: 'a.txt', line: 1 }]));
    await startOn();
    await build();
    await held('owner');
    const heldEvent = heldOf(events());
    assert.equal(heldEvent?.declined, undefined);
    assert.equal(heldEvent?.again, 'replan');
    assert.doesNotMatch(heldEvent?.text ?? '', /did not build/i);
    assert.match(heldEvent?.text ?? '', /Cannot satisfy the review finding as written\. Second sentence: the requested signature conflicts with the public contract/);
    assert.deepEqual((questions()[0].payload.options as { label: string }[]).map((option) => option.label), ['Let Lead look at it', 'Stop this slice']);
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(record()?.runId as string)?.worktreeId as string);
    assert.equal(fs.readFileSync(path.join(copy?.path as string, 'a.txt'), 'utf8'), 'built\n', 'built file stays intact');

    // Also cover `small` fixes reporting failed
    const OTHER = '.relay/milestones/m1/02-other.md';
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'b.txt', text: 'built small\n' }, unless: `${NOT_ASKED}|small fixes` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Small fix is ambiguous. Second sentence: renaming breaks exported symbol used elsewhere.' } }, only: 'small fixes' },
    );
    world.agents.Critic.onDispatch = steps(verdictOf('approve_with_fixes', [{ text: 'Rename export.', severity: 'small', file: 'b.txt', line: 1 }]));
    await build(OTHER);
    await held('owner', OTHER);
    const smallHeld = heldOf(events(OTHER));
    assert.equal(smallHeld?.declined, undefined);
    assert.equal(smallHeld?.again, 'replan');
    assert.match(smallHeld?.text ?? '', /Small fix is ambiguous\. Second sentence: renaming breaks exported symbol used elsewhere/);
  });

  test('builder reports failed while settling a merge clash: preserves worktree changes, holds non-destructively, and Try again re-syncs main if needed', async () => {
    const count = marker('clash-count');
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built by slice\n' }, unless: `${NOT_ASKED}|Settle each clash` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Cannot merge both edits automatically. Second sentence: main rewrote the same config structure incompatibly.' } }, only: 'Settle each clash', nth: { file: count, is: [1] } },
      { write: { path: 'a.txt', text: 'settled together\n' }, only: 'Settle each clash', nth: { file: count, is: [2] } },
      { say: 'It reads a file.', only: NOT_ASKED },
    );
    await startOn();
    let changed = false;
    tests.before = async () => {
      if (!changed) {
        changed = true;
        fs.writeFileSync(path.join(repo, 'a.txt'), 'changed on main\n');
      }
    };
    await build();
    await held('owner');
    const heldEvent = heldOf(events());
    assert.equal(heldEvent?.declined, undefined);
    assert.doesNotMatch(heldEvent?.text ?? '', /did not build/i);
    assert.match(heldEvent?.text ?? '', /Cannot merge both edits automatically\. Second sentence: main rewrote the same config structure incompatibly/);
    const [question] = questions();
    assert.deepEqual((question.payload.options as { label: string }[]).map((option) => option.label), ['Try again', 'Stop this slice']);
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(record()?.runId as string)?.worktreeId as string);
    assert.ok(copy && fs.existsSync(path.join(copy.path, 'a.txt')), 'worktree copy and file are kept');
    // Simulate a builder that ran `git merge --abort` before reporting failed; Try again re-runs backInCopy before starting builder
    execFileSync('git', ['merge', '--abort'], { cwd: copy.path, stdio: 'ignore' });
    await runtime.request('session.answer', { sessionId: question.sessionId, questionId: question.itemId, answer: { optionId: 'again' } });
    await merged();
    assert.equal(read('a.txt'), 'settled together\n');
  });

  test('new-core Pipeline keeps UIDesigner-only required paths in ui tier, opens fresh routed sessions on Round 2, and retains UIDesigner when escalated to risky', async () => {
    world.agents.UIDesigner = { onDispatch: steps(verdictOf('approve')) };
    world.agents.Security = { onDispatch: steps(verdictOf('approve')) };
    world.requiredReviewers = (files) => [
      ...(files.some((file) => file.startsWith('webview/')) ? [{ agent: 'UIDesigner', reason: 'pack "ui-kit" requires UIDesigner' }] : []),
      ...(files.some((file) => file.includes('settings')) ? [{ agent: 'Security', reason: 'pack "security" requires Security' }] : []),
    ];
    const routed: Array<{ agent: string; tier?: string; round?: number }> = [];
    world.routeFor = (agentName, need) => {
      routed.push({ agent: agentName, tier: need.tier, round: need.round });
      return undefined;
    };
    const criticSeen = marker('core-r2-critic');
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'webview/app/Button.test.tsx', text: 'test $dispatch\n' }, unless: NOT_ASKED },
      { say: 'Button renders cleanly.', only: NOT_ASKED },
    );
    world.agents.Critic.onDispatch = steps(
      { ...verdictOf('changes_needed', [{ text: 'Add label check.', severity: 'must', file: 'webview/app/Button.test.tsx', line: 1 }]), unless: 'Look again at your own points only' },
      { ...verdictOf('approve'), only: 'Look again at your own points only', nth: { file: criticSeen, is: [1] } },
    );
    await startOn();
    await build();
    await merged();

    const checkEvents = events().filter((event): event is LogEvent<'check'> => event.kind === 'check');
    assert.equal(checkEvents[0].data.tier, 'ui');
    assert.deepEqual(checkEvents[0].data.seats.map((seat) => seat.agent).sort(), ['Critic', 'UIDesigner']);
    assert.deepEqual(
      routed.filter((entry) => entry.agent === 'Critic'),
      [
        { agent: 'Critic', tier: 'ui', round: 1 },
        { agent: 'Critic', tier: 'ui', round: 2 },
      ],
    );
    // Round 2 Critic runs in a fresh session rather than reusing Round 1's session
    const criticDispatches = runtime.orchestration.listRunDispatches(record()?.runId as string).filter((dispatch) => dispatch.agentName === 'Critic');
    assert.equal(criticDispatches.length, 2);
    assert.notEqual(criticDispatches[0].sessionId, criticDispatches[1].sessionId);

    // Risky UI slice (e.g. webview/app/settings.tsx) still retains UIDesigner alongside Security + second opinion
    const RISKY_SPEC = '.relay/milestones/m1/02-settings-ui.md';
    routed.length = 0;
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'webview/app/settings.tsx', text: 'export const Settings = () => null;\n' }, unless: NOT_ASKED },
      { say: 'Settings screen renders.', only: NOT_ASKED },
    );
    world.agents.Critic.onDispatch = steps(verdictOf('approve'));
    await build(RISKY_SPEC);
    await merged(RISKY_SPEC);
    const riskyCheck = events(RISKY_SPEC).filter((event): event is LogEvent<'check'> => event.kind === 'check')[0];
    assert.equal(riskyCheck.data.tier, 'risky');
    assert.deepEqual(
      riskyCheck.data.seats.map((seat) => `${seat.agent}${seat.shard ? ` (${seat.shard})` : ''}`).sort(),
      ['Critic', 'Critic (second opinion)', 'Security', 'UIDesigner'],
    );
  });

  test('buildBrief instructs builders to run fast targeted self-checks before ending their turn while leaving the full suite to Relay', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: test_a\n' }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    const briefs = events()
      .filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build')
      .map((event) => event.data.brief ?? '');
    assert.equal(briefs.length, 2);
    for (const brief of briefs) {
      assert.match(brief, /full test suite/i);
      assert.match(brief, /Do not run the whole suite yourself/i);
      assert.match(brief, /before ending your turn, run fast targeted checks/i);
      assert.match(brief, /type-check, lint, and the specific test files/i);
    }

    // Also verify no-tests projects get targeted check guidance
    const OTHER = '.relay/milestones/m1/02-other.md';
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch' }));
    git('add', '-A');
    git('commit', '-q', '-m', 'no tests script');
    await runtime.newCore.runBaseline(repo);
    assert.equal(runtime.newCore.testCommand(repo), 'none');
    world.agents.Coder.onDispatch = steps({ write: { path: 'b.txt', text: 'built other\n' }, unless: NOT_ASKED }, { say: 'It writes b.', only: NOT_ASKED });
    tests.results = [{ code: 0 }];
    await build(OTHER);
    await merged(OTHER);
    const noTestsBrief = events(OTHER).find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build')?.data.brief ?? '';
    assert.match(noTestsBrief, /Before ending your turn, run fast targeted checks \(type-check, lint/i);
  });

  test('post-review test failures get a fresh retry budget after a closed review round without prematurely halting on LIMITS.tests', async () => {
    const count = marker('review-round-count');
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'try $dispatch\n' }, unless: NOT_ASKED },
      { say: 'The parser works.', only: NOT_ASKED },
    );
    world.agents.Critic.onDispatch = steps(
      { ...verdictOf('changes_needed', [{ text: 'Handle edge case.', severity: 'must', file: 'a.txt', line: 1 }]), nth: { file: count, is: [1] } },
      { ...verdictOf('approve'), nth: { file: count, is: [2] } },
    );
    // Baseline passes, 2 initial build failures + pass, round 1 changes_needed, then 1 post-review test failure + pass, then merged pass
    tests.results = [{ code: 0 }, { code: 1, tail: 'early 1\n' }, { code: 1, tail: 'early 2\n' }, { code: 0 }, { code: 1, tail: 'post-review 1\n' }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    assert.deepEqual(questions(), []);
    const failedRuns = events().filter((event) => event.kind === 'test' && !event.data.merged && event.data.exit !== 0);
    assert.equal(failedRuns.length, 3, 'two early failures plus one post-review failure were all retried cleanly');
    assert.equal(triesOf(events()).testsFailed, 1, 'triesOf counts only the single failure since the closed review round');
  });

  test('the review brief is pre-packed: the diff stat, the whole unified diff, the plan\'s acceptance checks and the passing test proof', async () => {
    const page = recordPath(repo, SPEC);
    fs.mkdirSync(path.dirname(page), { recursive: true });
    fs.writeFileSync(page, '# Parser\n\n## Outcome\n\nIt parses.\n\n## Acceptance\n\n- [ ] It reads every line (proof: tests | id: lines)\n- [ ] It prints them\n\n## Tasks\n\n- [ ] Write it\n');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { write: { path: 'c.txt', text: 'brand new\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await merged();
    const brief = events().find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'review')?.data.brief ?? '';
    assert.match(brief, /What changed \(`git diff --stat`\):\n\n```\n a\.txt \| 2 \+-/);
    assert.match(brief, / c\.txt \(new file\)/);
    assert.match(brief, /```diff\ndiff --git a\/a\.txt b\/a\.txt[\s\S]*-original\n\+built\n/);
    assert.match(brief, /\+brand new\n/, 'a new file not yet added is in the diff too');
    assert.doesNotMatch(brief, /cut short/);
    assert.match(brief, /Its acceptance checks:\n- \[ \] It reads every line \(proof: tests \| id: lines\)\n- \[ \] It prints them/);
    assert.doesNotMatch(brief, /Write it/, 'only the acceptance list, not the tasks');
    assert.match(brief, /Open surrounding files only when the diff alone cannot settle a point/);
    assert.match(brief, /they passed \(`[^`]+`/);
  });

  test('heavy retries start fresh and compact: after a check asks for changes the builder gets a new chat with the diff stat and the points; small fixes and failing tests go on in the warm chat', async () => {
    const count = marker('critic-count');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    world.agents.Critic.onDispatch = steps(verdictOf('changes_needed', [{ text: 'It loses the last line.', severity: 'must', file: 'a.txt', line: 1 }], { nth: { file: count, is: [1] } }), verdictOf('approve_with_fixes', [{ text: 'Name the constant.', severity: 'small' }], { nth: { file: count, is: [2] } }));
    tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: parser\n' }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    const goes = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build');
    assert.deepEqual(goes.map((event) => event.data.reason), ['build', 'tests', 'review', 'small']);
    const sessions = runtime.orchestration.listRunDispatches(record()?.runId as string).filter((dispatch) => goes.some((event) => event.data.taskId === dispatch.taskId)).map((dispatch) => ({ reason: goes.find((event) => event.data.taskId === dispatch.taskId)?.data.reason, sessionId: dispatch.sessionId }));
    const of = (reason: string) => sessions.find((one) => one.reason === reason)?.sessionId;
    assert.ok(of('build'));
    assert.equal(of('tests'), of('build'), 'failing tests are fixed in the warm chat');
    assert.notEqual(of('review'), of('build'), 'changes a check asks for start a fresh chat');
    assert.equal(of('small'), of('review'), 'small fixes go on in the warm chat');
    const review = goes[2].data.brief ?? '';
    assert.match(review, /1\. \[Must\] a\.txt:1: It loses the last line\./);
    assert.match(review, /You start this in a fresh session/);
    assert.match(review, /`git diff --stat` against where it began\):\n\n```\n a\.txt \| 2 \+-/);
    assert.match(review, /The slice's plan is at /);
    assert.doesNotMatch(goes[1].data.brief ?? '', /fresh session/);
    assert.doesNotMatch(goes[3].data.brief ?? '', /fresh session/);
    assert.deepEqual(questions(), []);
  });

  test('a clash retry starts fresh and compact: a new chat, the clash files, and a stat of its own side only, never the files main brought in', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    let changed = false;
    tests.before = async () => {
      if (!changed) {
        changed = true;
        fs.writeFileSync(path.join(repo, 'a.txt'), 'changed outside Relay\n');
        fs.writeFileSync(path.join(repo, 'b.txt'), 'main moved b too\n');
      }
    };
    await build();
    await merged();
    const goes = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build');
    assert.deepEqual(goes.map((event) => event.data.reason), ['build', 'clash']);
    const dispatches = runtime.orchestration.listRunDispatches(record()?.runId as string);
    const sessionOf = (taskId: string) => dispatches.find((dispatch) => dispatch.taskId === taskId)?.sessionId;
    assert.ok(sessionOf(goes[0].data.taskId));
    assert.notEqual(sessionOf(goes[1].data.taskId), sessionOf(goes[0].data.taskId), 'a clash starts a fresh chat');
    const brief = goes[1].data.brief ?? '';
    assert.match(brief, /both changed a\.txt/);
    assert.match(brief, /You start this in a fresh session/);
    assert.match(brief, /Your own work, as committed before main was brought in[^\n]*\n\n```\n a\.txt \| 2 \+-\n 1 file changed/);
    assert.doesNotMatch(brief, /b\.txt/, 'what main brought in is not listed as its work');
    assert.deepEqual(questions(), []);
  });
});

suite('The new core: a review diff packed for its brief', () => {
  const part = (file: string, lines: number) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,${lines} @@\n${Array.from({ length: lines }, (_, index) => `+line ${index} of ${file}`).join('\n')}\n`;

  test('a small diff is given whole', () => {
    const parts = [part('a.ts', 3), part('b.ts', 2)];
    assert.deepEqual(capDiff(parts), { diff: parts.join(''), truncated: false });
  });

  test('a diff above 16 KB is cut short safely: each file capped, never above the limit, with what is left out said', () => {
    const parts = Array.from({ length: 40 }, (_, index) => part(`f${index}.ts`, 400));
    assert.ok(parts.join('').length > DIFF_INLINE_MAX);
    const { diff, truncated } = capDiff(parts);
    assert.equal(truncated, true);
    assert.ok(diff.length <= DIFF_INLINE_MAX + 200, `${diff.length}`);
    assert.match(diff, /^diff --git a\/f0\.ts b\/f0\.ts\n/);
    assert.match(diff, /\.\.\. \(\d+ more lines of this file: read it in your folder\)\n/);
    assert.match(diff, /\.\.\. \(\d+ more files left out: see the stat above and read them in your folder\)\n$/);
  });

  test('a stat of hundreds of files is capped, with how many are left out, and its summary line kept', () => {
    const lines = Array.from({ length: 200 }, (_, index) => ` src/f${index}.ts | 2 +-`);
    const capped = capStat([...lines, ' 200 files changed, 200 insertions(+), 200 deletions(-)'].join('\n')).split('\n');
    assert.equal(capped.length, STAT_MAX_FILES + 2);
    assert.equal(capped[STAT_MAX_FILES], ' ... and 140 more files');
    assert.equal(capped.at(-1), ' 200 files changed, 200 insertions(+), 200 deletions(-)');
    assert.equal(capStat(' a.txt | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n'), ' a.txt | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)');
  });
});
