import * as assert from 'node:assert/strict';
import { DISMISS } from '../../shared/needs';
import type { OwnAnswer } from '../sessions/SessionManager';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import { buildDashboard } from './dashboard';

suite('Every card in Needs you can be dismissed', () => {
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
    world.ticking = true;
  });
  teardown(() => world.shutdown());

  const asked = (runtime: Runtime) => buildDashboard(runtime.journal, runtime.orchestration, [], { recent: 12 }).needsYou.map((need) => [need.sessionId, need.kind]);
  const chat = (runtime: Runtime, id: string, ...states: ('idle' | 'working' | 'failed' | 'interrupted')[]) => {
    runtime.journal.createSession({ id, agentName: 'Coder', runnerKind: 'fake' });
    for (const state of states) {
      runtime.journal.setSessionState(id, state);
    }
  };

  test('a question dismissed by the owner is cancelled, and its agent is told plainly that the owner dismissed it', () => {
    const runtime = world.open();
    chat(runtime, 'c', 'idle');
    const told: OwnAnswer[][] = [];
    runtime.sessions.onOwnAnswers((_sessionId, answers) => void told.push(answers));
    const question = runtime.sessions.askUser('c', { title: 'Which colour?', options: [{ id: 'red', label: 'Red' }] });
    assert.ok(question.ok);
    assert.deepEqual(asked(runtime), [['c', 'answer']]);
    const done = runtime.dismissNeed({ sessionId: 'c', questionId: question.value.itemId }, 'owner');
    assert.equal(done.ok, true);
    assert.deepEqual(asked(runtime), []);
    assert.deepEqual([runtime.journal.getItem('c', question.value.itemId)?.payload.state, runtime.journal.getItem('c', question.value.itemId)?.payload.dismissed], ['cancelled', true]);
    assert.deepEqual(told.map((answers) => answers.map((entry) => entry.answer)), [[DISMISS.answer]]);
    assert.equal(DISMISS.answer, 'The owner dismissed this question.');
  });

  test('a chat that has a problem, or was cut off, dismissed is left as it is, with one quiet line', () => {
    const runtime = world.open();
    chat(runtime, 'broken', 'idle', 'working', 'failed');
    chat(runtime, 'cut', 'idle', 'working', 'interrupted');
    assert.deepEqual(asked(runtime).sort(), [['broken', 'failed'], ['cut', 'cut_off']]);
    assert.equal(runtime.dismissNeed({ sessionId: 'broken' }, 'owner').ok, true);
    assert.equal(runtime.dismissNeed({ sessionId: 'cut' }, 'lead').ok, true, 'Lead may dismiss a problem or a cut-off chat');
    assert.deepEqual(asked(runtime), []);
    assert.deepEqual(runtime.journal.listItems('broken').filter((item) => item.kind === 'notice').map((item) => item.payload.text), [DISMISS.dismissed]);
    assert.equal(runtime.dismissNeed({ sessionId: 'broken' }, 'owner').ok, false, 'nothing left to dismiss');
  });

  test('Lead never dismisses a question or a decision for the owner', () => {
    const runtime = world.open();
    chat(runtime, 'c', 'idle');
    const question = runtime.sessions.askUser('c', { title: 'Ship it?', options: [{ id: 'yes', label: 'Yes' }] });
    assert.ok(question.ok);
    const refused = runtime.dismissNeed({ sessionId: 'c', questionId: question.value.itemId }, 'lead');
    assert.deepEqual([refused.ok, !refused.ok && refused.detail], [false, DISMISS.ownersOnly]);
    assert.equal(runtime.dismissNeed({ sessionId: 'c', gateId: 'g' }, 'lead').ok, false);
    assert.deepEqual(asked(runtime), [['c', 'answer']]);
  });
});
