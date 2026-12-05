import * as assert from 'node:assert/strict';
import { capDiff, capStat, DIFF_INLINE_MAX, STAT_MAX_FILES } from './pipeline';
import { runsAtOnce, SlotQueue } from './testSlots';
import { activityOfLog, afterChanges, afterNoChange, afterTestsFailed, approvedOf, heldOf, milestoneAllMerged, nextAsk, noVerdictIs, outcomeOf, progressOf, proofOf, restartsOf, reviewOf, shownAs, stateOf, timesOf, triesOf, type LogData, type LogEvent, type LogKind } from './sliceLog';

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
