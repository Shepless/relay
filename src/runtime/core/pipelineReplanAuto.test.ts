import * as assert from 'node:assert/strict';
import { askOwner } from './steps/holds';
import { activityOfLog, nowSaid, progressOf, type LogData, type LogEvent, type LogKind } from './sliceLog';
import type { At, PipelineHost } from './pipelineTypes';

type Step = { [K in LogKind]: [K, LogData[K]] }[LogKind];
const list = (...steps: Step[]): LogEvent[] => steps.map(([kind, data], index) => ({ sliceId: 's', seq: index + 1, at: 1000 + index, kind, data }) as LogEvent);
const BEGUN: Step = ['begun', { runId: 'run', title: 'T', builder: 'Coder', spec: 'x', specPath: 'p.md', lanes: [], reviewers: [], base: 'b' }];
const WHY = 'its tests still fail and its builder could not find why';

/** A host that records what the slice was handed to: Lead (askReplan) or the owner (the question). */
function hostOf(events: LogEvent[]) {
  const calls: string[] = [];
  const host = {
    log: { of: () => events },
    askReplan: async (_at: At, why: string) => (calls.push(`lead:${why}`), false),
    deps: { log: { info: () => undefined }, newCore: {}, sessions: { askUser: () => (calls.push('owner'), { ok: false }) }, journal: { openQuestions: () => [] } },
    at: () => undefined,
    add: () => undefined,
  } as unknown as PipelineHost;
  const at = { sliceId: 's', run: { coordinatorSessionId: 'chat' }, begun: { data: {} }, events } as unknown as At;
  return { host, at, calls };
}

suite('A slice that cannot settle goes to Lead by itself', () => {
  test('the owner\'s only choice is "let Lead re-plan": Lead is asked, with the why, and the owner is not', async () => {
    const { host, at, calls } = hostOf(list(BEGUN));
    await askOwner(host, at, 'q', [], { again: 'replan', label: 'Let Lead look at it', why: WHY });
    assert.deepEqual(calls, [`lead:${WHY}`]);
  });

  test('after one re-plan it waits for the owner as before, and is not re-planned again', async () => {
    const { host, at, calls } = hostOf(list(BEGUN, ['replan', { step: 'asked', why: WHY, by: 'relay' }], ['replan', { step: 'done', why: WHY, by: 'relay' }]));
    await askOwner(host, at, 'q', [], { again: 'replan', label: 'Let Lead look at it', why: WHY });
    assert.deepEqual(calls, ['owner']);
  });

  test('a question that is the owner\'s (no re-plan to choose) goes to the owner', async () => {
    const { host, at, calls } = hostOf(list(BEGUN));
    await askOwner(host, at, 'q', []);
    await askOwner(host, at, 'q', [], { declined: true });
    assert.deepEqual(calls, ['owner', 'owner']);
  });

  test('while Lead re-plans, the status line says why', () => {
    const now = nowSaid(list(BEGUN, ['state', { to: 'building', why: 'build' }], ['replan', { step: 'asked', why: WHY, by: 'relay' }]));
    assert.equal(now?.text, `Lead is re-planning it: ${WHY}`);
  });

  test('while Lead re-plans from the tests\' step (the state is still testing), the status line and the progress line say so', () => {
    const events = list(BEGUN, ['state', { to: 'testing', why: 'built' }], ['replan', { step: 'asked', why: WHY, by: 'relay' }]);
    assert.equal(nowSaid(events)?.text, `Lead is re-planning it: ${WHY}`);
    assert.equal(progressOf(events), `Lead is re-planning it: ${WHY}`);
    assert.equal(nowSaid([...events, ...list(['replan', { step: 'done', why: WHY, by: 'relay' }]).map((event) => ({ ...event, seq: 9 }))])?.text, 'running the tests');
  });

  test('the list says what Relay did by itself, and why; an owner\'s re-plan stays as it was', () => {
    const said = (by: 'relay' | 'owner') => JSON.stringify(activityOfLog(list(BEGUN, ['state', { to: 'building', why: 'build' }], ['replan', { step: 'asked', why: WHY, by }], ['replan', { step: 'done', why: WHY, by }])));
    assert.ok(said('relay').includes(`re-planned it by itself: ${WHY}`));
    assert.ok(!said('owner').includes('by itself'));
    assert.ok(said('owner').includes('re-planned it'));
  });
});
