import * as assert from 'node:assert/strict';
import { nowLine } from '../../shared/core';
import { activityOfLog, nowSaid, stepCountOf, stepsOf, timesOf, type LogData, type LogEvent, type LogKind } from './sliceLog';

/**
 * The "Now:" line and the step timeline (docs/design/mockups/slice-timeline.html), read from an event list shaped like
 * tiktok's M2 09 on 30 Nov as the build records it: built three times, checked twice, then a merge that found main had
 * moved on, a clash Coder settled, and the merged result failing its tests once.
 */
const DAY = Date.UTC(2026, 10, 30);
const at = (clock: string) => {
  const [h, m, s] = clock.split(':').map(Number);
  return DAY + ((h * 60 + m) * 60 + (s ?? 0)) * 1000;
};
type Step = { [K in LogKind]: [string, K, LogData[K]] }[LogKind];
const list = (...steps: Step[]): LogEvent[] => steps.map(([clock, kind, data], index) => ({ sliceId: '09', seq: index + 1, at: at(clock), kind, data }) as LogEvent);

const CLASH = 'backend/tests/integration/test_worker_runtime.py';
const LANES = Array.from({ length: 14 }, (_, n) => `backend/app/f${n}.py`);
const build = (n: number, reason: LogData['agent_started']['reason']): LogData['agent_started'] => ({ role: 'build', step: `build#${n}`, taskId: `b${n}`, agent: 'Coder', reason });
const built = (n: number): LogData['agent_ended'] => ({ role: 'build', step: `build#${n}`, taskId: `b${n}`, agent: 'Coder', ok: true });
const review = (round: number): LogData['agent_started'] => ({ role: 'review', step: `review#1.${round}.Security/.1`, taskId: `r${round}`, agent: 'Security', round, key: 'Security/', ask: 'review' });
const reviewed = (round: number): LogData['agent_ended'] => ({ role: 'review', step: `review#1.${round}.Security/.1`, taskId: `r${round}`, agent: 'Security', ok: true, round, key: 'Security/' });
const settle: LogData['agent_started'] = { role: 'merge', step: 'clash#1', taskId: 'c1', agent: 'Coder', reason: 'clash' };
const repair: LogData['agent_started'] = { role: 'merge', step: 'repair#1', taskId: 'f1', agent: 'Coder', reason: 'repair' };

/** Up to the merge: 16:10 to 17:20, as recorded. */
const BEFORE: Step[] = [
  ['16:10:17', 'begun', { runId: 'run', title: 'Instagram hub, stories, presence, and post-likers in the worker', builder: 'Coder', spec: 'Build it', specPath: '.relay/milestones/worker-split/09-instagram-worker-loops-and-jobs.md', lanes: LANES, reviewers: ['Security'], base: 'eb4e45d0000' }],
  ['16:10:17', 'state', { to: 'building', why: 'build' }],
  ['16:10:17', 'agent_started', build(1, 'build')],
  ['16:29:03', 'agent_ended', built(1)],
  ['16:29:03', 'copy', { ms: 119, steps: [{ name: 'checkout', ms: 101 }, { name: 'packages', ms: 1, how: 'already there' }], spare: true }],
  ['16:29:03', 'diff', { reason: 'build', files: 14, added: 2918, removed: 66, paths: LANES }],
  ['16:29:03', 'state', { to: 'testing' }],
  ['16:30:13', 'test', { command: 'make test', exit: 0, stamp: 'a', passed: 205, failed: 0 }],
  ['16:30:13', 'state', { to: 'checking' }],
  ['16:30:14', 'check', { round: 1, tier: 'normal', why: '14 files changed', seats: [{ agent: 'Security', shard: '', reason: 'named in its plan' }] }],
  ['16:30:14', 'agent_started', review(1)],
  ['16:36:54', 'agent_ended', reviewed(1)],
  ['16:36:54', 'verdict', { round: 1, key: 'Security/', agent: 'Security', verdict: 'changes_needed', plain: 'Pausing the Instagram hub while a post-likers scan is running can abruptly kill a background job slot', findings: [{ text: 'a job slot is killed', severity: 'must', file: 'backend/app/collector/instagram_post_likers.py', line: 334 }, { text: 'a hint is passed', severity: 'small' }, { text: 'workers refresh', severity: 'small' }] }],
  ['16:36:54', 'round', { round: 1, outcome: 'changes' }],
  ['16:36:54', 'state', { to: 'building', why: 'review' }],
  ['16:36:54', 'agent_started', build(2, 'review')],
  ['16:47:40', 'agent_ended', built(2)],
  ['16:47:40', 'diff', { reason: 'review', files: 5, added: 150, removed: 117, paths: LANES.slice(0, 5) }],
  ['16:47:40', 'state', { to: 'testing' }],
  ['17:03:17', 'test', { command: 'make test', exit: 2, stamp: 'b', passed: 205, failed: 3 }],
  ['17:03:21', 'state', { to: 'building', why: 'tests' }],
  ['17:03:22', 'agent_started', build(3, 'tests')],
  ['17:18:18', 'agent_ended', built(3)],
  ['17:18:18', 'diff', { reason: 'tests', files: 2, added: 53, removed: 39, paths: LANES.slice(0, 2) }],
  ['17:18:18', 'state', { to: 'testing' }],
  ['17:19:46', 'test', { command: 'make test', exit: 0, stamp: 'c', passed: 205, failed: 0 }],
  ['17:19:46', 'state', { to: 'checking' }],
  ['17:19:46', 'check', { round: 2, tier: 'normal', why: '14 files changed', seats: [{ agent: 'Security', shard: '', reason: 'named in its plan' }] }],
  ['17:19:46', 'agent_started', review(2)],
  ['17:20:36', 'agent_ended', reviewed(2)],
  ['17:20:36', 'verdict', { round: 2, key: 'Security/', agent: 'Security', verdict: 'approve', findings: [] }],
  ['17:20:36', 'round', { round: 2, outcome: 'approve' }],
  ['17:20:36', 'approved', { why: 'approve' }],
  ['17:20:36', 'does_now', { text: 'Instagram jobs run inside the dedicated worker.', from: 'builder' }],
  ['17:20:36', 'merge', { step: 'started' }],
];
/** a, 17:22:40: main had moved on (13 and 07 merged since it started), and a clash Coder is settling. */
const A: Step[] = [
  ...BEFORE,
  ['17:20:37', 'merge', { step: 'behind', base: 'eb4e45d0000', commits: 2, slices: [{ tag: '13', title: 'TikTok', commit: '4c90ff3', at: at('16:15:44') }, { tag: '07', title: 'Collector', commit: 'f888679', at: at('17:14:48') }] }],
  ['17:20:37', 'merge', { step: 'clash', files: [CLASH], with: ['07'] }],
  ['17:20:37', 'agent_started', settle],
];
/** b, 17:24:00: the clash settled, the tests running on the merged result. */
const B: Step[] = [...A, ['17:23:01', 'agent_ended', { ...settle, ok: true }], ['17:23:01', 'merge', { step: 'settled', files: [CLASH] }], ['17:23:01', 'merge', { step: 'testing', command: 'make test' }]];
/** c, 17:28: the merged result failed its tests (the backend's), and Coder is fixing it. */
const C: Step[] = [...B, ['17:24:08', 'test', { command: 'make test', exit: 2, stamp: 'd', passed: 219, failed: 0, merged: true, failures: ['backend/tests/integration/test_worker_runtime.py::test_sigterm_during_start'], tail: 'make: *** [test] Error 1' }], ['17:24:09', 'agent_started', repair]];
/** d: fixed, tested again and merged. */
const D: Step[] = [
  ...C,
  ['17:31:00', 'agent_ended', { ...repair, ok: true, said: 'The signal handlers were installed too late; they are now installed first.' }],
  ['17:31:00', 'merge', { step: 'testing', command: 'make test' }],
  ['17:33:00', 'test', { command: 'make test', exit: 0, stamp: 'e', passed: 219, failed: 0, merged: true }],
  ['17:33:30', 'merge', { step: 'merged', commit: 'a0d5568', into: 'main' }],
  ['17:33:30', 'state', { to: 'merged' }],
];

const line = (steps: Step[], clock: string) => ((said) => (said ? nowLine(said, at(clock)) : null))(nowSaid(list(...steps)));

suite('The "Now:" line and the step timeline, from the event list (slice-timeline.html)', () => {
  test('a: the merge found main had moved on and a clash, and Coder is settling it', () => {
    const now = line(A, '17:22:40');
    assert.deepEqual(now, { head: 'Now:', text: 'Merging · main moved on (07 and 13 merged) · Coder is settling a clash in test_worker_runtime.py', time: '· 2 min', title: `Merging · main moved on (07 and 13 merged) · Coder is settling a clash in ${CLASH} · 2 min` });
  });

  test('b: the clash is settled and the tests run on the merged result; the time counts from when they began', () => {
    assert.deepEqual(line(B, '17:24:00'), { head: 'Now:', text: 'Merging · testing the merged result', time: '· 1 min', title: 'Merging · testing the merged result (make test) · 1 min' });
  });

  test('c: the merged result failed its tests (the part that failed, from the failing tests\' names) and Coder is fixing it: said as something gone wrong', () => {
    const said = nowSaid(list(...C));
    assert.equal(said?.bad, true);
    assert.equal(said?.count, 2, 'its second round of merging');
    assert.deepEqual(line(C, '17:28:00'), { head: 'Now:', text: 'Merging · the merged result failed its tests (backend) · Coder is fixing it', time: '· 3 min', title: 'Merging · the merged result failed its tests (backend) · Coder is fixing it · 3 min' });
  });

  test('d: merged, the line says how long it took from its plan, and how long merging took and what made it long', () => {
    assert.deepEqual(line(D, '18:00:00'), { head: 'Merged', text: 'Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run', time: null, title: 'Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run' });
  });

  test('merging is counted on its own, not inside checking', () => {
    const times = timesOf(list(...D), at('18:00:00'));
    assert.equal(times.merging, at('17:33:30') - at('17:20:36'));
    assert.equal(times.checking, at('16:36:54') - at('16:30:13') + (at('17:20:36') - at('17:19:46')));
  });

  test('the step count: each step\'s goes in the go it is on; Merging counts its rounds, a round starting again after the tests failed on the merged result', () => {
    const events = list(...C);
    assert.deepEqual((['build', 'test', 'check', 'merge'] as const).map((step) => stepCountOf(events, step)), [3, 3, 2, 2]);
    assert.equal(stepCountOf(list(...A)), 1, 'a clash is no round of its own');
    assert.equal(nowSaid(list(...BEFORE.slice(0, 22)))?.count, 3, 'Build ·3: its third try');
    assert.equal(nowSaid(list(...BEFORE.slice(0, 22)))?.text, 'Coder is fixing the failing tests');
    assert.equal(nowSaid(list(...BEFORE.slice(0, 19)))?.count, 2, 'Test ·2: the second run, under way');
  });

  test('the timeline: one group a step, said in a line; the step it is in is open with what is under way and what comes next; folded once merged', () => {
    const groups = stepsOf(activityOfLog(list(...A)), { events: list(...A), now: at('17:22:40'), checks: 5 });
    assert.deepEqual(groups.map((group) => [group.name, group.sum, group.now]), [
      ['Build', '44 min · 3 tries', false],
      ['Test', '18 min · 3 runs, 1 failed', false],
      ['Check', '8 min · round 2 approved by Security', false],
      ['Merging', '2 min so far', true],
    ]);
    const build = groups[0];
    assert.deepEqual(build.goes.map((go) => [go.head, go.why, go.took]), [['Try 1', null, at('16:29:03') - at('16:10:17')], ['Try 2', 'sent back by Check, round 1', at('16:47:40') - at('16:36:54')], ['Try 3', 'sent back by Test, run 2', at('17:18:18') - at('17:03:22')]]);
    assert.deepEqual(groups[2].goes.map((go) => [go.head, go.why]), [['Round 1', 'Normal check: 14 files changed'], ['Round 2', null]]);
    const merging = groups[3].goes.flatMap((go) => go.entries).map((entry) => `${entry.actors[0].name} ${entry.text}${entry.live ? ' (under way)' : ''}${entry.ahead ? ' (next)' : ''}`);
    assert.deepEqual(merging, [
      'Coder said what it does now: Instagram jobs run inside the dedicated worker.',
      'Relay began the merge: approved by Security in round 2',
      'Relay found main had moved on: 09 started from eb4e45d; since then 13 merged (4c90ff3) and 07 (f888679)',
      `Relay found a clash: 09 and 07 both changed ${CLASH}`,
      'Coder is settling the clash in its own copy (under way)',
      'Relay then: the tests on the merged result (next)',
      'Relay then: added to main (next)',
    ]);
    // c: its second round, under its own head; the run that failed says so with its part, and unfolds the failing test by name first
    const c = stepsOf(activityOfLog(list(...C)), { events: list(...C), now: at('17:28:00') }).at(-1);
    assert.deepEqual(c?.goes.map((go) => go.head), ['Round 1', 'Round 2']);
    const failed = c?.goes[0].entries.find((entry) => entry.kind === 'failed');
    assert.equal(failed?.text, 'ran make test on the merged result · 1 failed, 219 passed (exit code 2): the backend’s tests');
    assert.equal(failed?.took, at('17:24:08') - at('17:23:01'));
    assert.match(failed?.detail?.text ?? '', /^What failed:\n- `backend\/tests\/integration\/test_worker_runtime\.py::test_sigterm_during_start`/);
    assert.deepEqual(c?.goes[0].entries.find((entry) => /settled/.test(entry.text))?.detail?.files?.map((file) => file.path), [CLASH]);
    // d: every step folded, the merge's line keeps what made it long
    const d = stepsOf(activityOfLog(list(...D)), { events: list(...D), now: at('18:00:00'), checks: 5 });
    assert.deepEqual(d.map((group) => [group.name, group.sum, group.now]).at(-1), ['Merged', '13 min · a clash and one failed test run', false]);
    assert.equal(d.some((group) => group.now), false);
    assert.equal(d.flatMap((group) => group.goes).flatMap((go) => go.entries).some((entry) => entry.live || entry.ahead), false);
  });

  test('the running product refreshed after the merge (refresh-after-merge\'s "refreshed"): said under Merged, the slice still merged', () => {
    const refreshed = list(...D, ['18:01:00', 'refreshed', { ok: true, text: 'restarted physics · 12 s', ms: 12_000 }]);
    const merged = stepsOf(activityOfLog(refreshed), { events: refreshed, now: at('18:02:00'), checks: 5 }).at(-1);
    assert.equal(merged?.name, 'Merged');
    assert.equal(merged?.goes.flatMap((go) => go.entries).at(-1)?.text, 'product refreshed: restarted physics · 12 s');
    assert.deepEqual(line([...D, ['18:01:00', 'refreshed', { ok: true, text: 'restarted physics · 12 s', ms: 12_000 }]], '18:02:00'), line(D, '18:02:00'));
    const failed = list(...D, ['18:01:00', 'refreshed', { ok: false, text: 'A generation job was still running.', ms: 3_000 }]);
    const entry = stepsOf(activityOfLog(failed), { events: failed, now: at('18:02:00') }).at(-1)?.goes.flatMap((go) => go.entries).at(-1);
    assert.deepEqual([entry?.kind, entry?.text], ['failed', 'product not refreshed: a generation job was still running.']);
  });

  test('a run that failed with no failing test counted (exit 2, "0 failed") reads as failed, and says no test could be named', () => {
    const events = list(...B, ['17:24:08', 'test', { command: 'make test', exit: 2, stamp: 'd', passed: 219, failed: 0, merged: true, tail: 'make: *** [test] Error 1' }]);
    const failed = activityOfLog(events).filter((entry) => entry.kind === 'failed').at(-1);
    assert.equal(failed?.text, 'ran make test on the merged result · failed (exit code 2)');
    assert.match(failed?.detail?.text ?? '', /^The failing test could not be named\./);
    assert.equal(nowSaid(events)?.text, 'the merged result failed its tests');
  });

  test('every line of the old Activity is in the timeline, under one of its steps', () => {
    const entries = activityOfLog(list(...D));
    const shown = stepsOf(entries, { events: list(...D), now: at('18:00:00') }).flatMap((group) => group.goes.flatMap((go) => go.entries));
    assert.equal(shown.length, entries.length);
  });

  test('a slice of the old path (no event list): its Activity grouped by its own step names, the headings it had kept as the heads of its goes', () => {
    const entry = (step: string, n: number, text: string, kind: 'handover' | 'added' = 'handover') => ({ at: n, step, try: n > 2 ? 2 : 1, kind, actors: [{ name: 'Relay', sessionId: null }], parts: [{ words: text }], text, detail: null, links: {} });
    const groups = stepsOf([entry('Plan', 1, 'took the plan'), entry('Build', 2, 'built it'), entry('Build', 3, 'built it again'), entry('Check: Small', 4, 'checked it'), entry('Merged', 5, 'added it', 'added')]);
    assert.deepEqual(groups.map((group) => [group.name, group.now, group.goes.map((go) => go.head)]), [['Plan', false, [null]], ['Build', false, [null, 'Build · try 2']], ['Check', false, ['Check: Small']], ['Merged', false, [null]]]);
  });

  test('a wait for the merge lock, a test slot, or giving way (recorded by the merge queue) is said in the one place', () => {
    const waiting = list(...BEFORE, ['17:20:40', 'merge', { step: 'waiting_lock' }]);
    assert.equal(nowSaid(waiting)?.text, 'waiting for the merge lock');
    assert.equal(activityOfLog(waiting).at(-1)?.text, 'is waiting for the merge lock');
    const went = list(...BEFORE, ['17:20:40', 'merge', { step: 'waiting_slot' }], ['17:21:30', 'merge', { step: 'waiting_slot', ms: 50_000 }], ['17:21:40', 'merge', { step: 'gave_way', text: '08 is being merged first' }], ['17:22:00', 'merge', { step: 'testing', command: 'make test' }]);
    assert.deepEqual(activityOfLog(went).filter((entry) => !entry.ahead).slice(-3).map((entry) => entry.text), ['waited 50 s for a test slot', 'gave way to another slice: 08 is being merged first', 'is running make test on the merged result']);
  });
});
