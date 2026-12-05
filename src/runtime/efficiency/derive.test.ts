import * as assert from 'node:assert/strict';
import type { LogData, LogEvent, LogKind } from '../core/sliceLog';
import { deriveUsage } from './derive';

function list(...events: { [K in LogKind]: [K, LogData[K]] }[LogKind][]): LogEvent[] {
  return events.map(([kind, data], index) => ({ sliceId: 's', seq: index + 1, at: (index + 1) * 60_000, kind, data }) as LogEvent);
}
const begun: ['begun', LogData['begun']] = ['begun', { runId: 'r', title: 'Tags', builder: 'Coder', spec: 'x', specPath: 'p', lanes: [], reviewers: [] }];
const build = (reason: LogData['agent_started']['reason'], n: number): ['agent_started', LogData['agent_started']] => ['agent_started', { role: 'build', step: `build#${n}`, taskId: `t${n}`, agent: 'Coder', reason }];
const to = (state: LogData['state']['to']): ['state', LogData['state']] => ['state', { to: state }];
const verdict = (findings: LogData['verdict']['findings']): ['verdict', LogData['verdict']] => ['verdict', { round: 1, key: 'k', agent: 'Critic', verdict: 'changes_needed', findings }];

suite('derive-rules', () => {
  const events = list(
    begun, to('building'), build('build', 1), to('testing'), to('checking'),
    verdict([{ text: 'off by one', severity: 'must', kind: 'bug' }, { text: 'old note', severity: 'small' }]),
    to('building'), build('review', 2), to('testing'), to('checking'),
    ['merge', { step: 'started' }], to('merged'),
  );
  const result = deriveUsage(events, 20 * 60_000);

  test('gives tries with windows and outcomes from the next build start', () => {
    assert.equal(result.tries.length, 2);
    assert.deepEqual(result.tries.map((t) => t.outcome), ['sent_back', 'merged']);
    assert.equal(result.tries[0].endedAt, result.tries[1].startedAt);
    assert.equal(result.retries, 1);
  });
  test('maps reasons to outcomes', () => {
    const outcomes = (reason: LogData['agent_started']['reason']) => deriveUsage(list(begun, to('building'), build('build', 1), build(reason, 2)), 9e6).tries.map((t) => t.outcome);
    assert.deepEqual(outcomes('tests'), ['failed_tests', null]);
    assert.deepEqual(outcomes('small'), ['sent_back', null]);
    for (const reason of ['nochange', 'replanned', 'clash', 'build'] as const) {
      assert.deepEqual(outcomes(reason), ['again', null]);
    }
  });
  test('gives minutes per step, their sum and held beside it', () => {
    const sum = result.stepMinutes.build + result.stepMinutes.test + result.stepMinutes.review + result.stepMinutes.merge;
    assert.equal(result.minutes, sum);
    assert.ok(result.stepMinutes.build > 0 && result.stepMinutes.review > 0);
    assert.equal(result.heldMinutes, 0);
  });
  test('gives each finding its try and kind or none', () => {
    assert.deepEqual(result.findings, [{ try: 1, kind: 'bug', text: 'off by one' }, { try: 1, kind: null, text: 'old note' }]);
  });
});
