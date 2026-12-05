import * as assert from 'node:assert/strict';
import type { RelayActions } from '../runtime/orchestration/relayActions';
import { callTool } from '../runtime/orchestration/tools';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import type { PlanMilestone } from '../shared/contracts/plan';
import type { Session } from '../shared/contracts/journal';
import { agentTools } from './agentTools';
import { RELAY_TOOLS_NOTE } from './runtimeDeps';
import { traceActions } from './traceActions';

const P = '/proj';
const milestone = (id: string) => ({ id, title: `Title ${id}`, status: 'active', done: 0, total: 0, summary: [], slices: [] }) as unknown as PlanMilestone;
const plan = { get: () => ({ milestones: [milestone('M13'), milestone('M14')] }) } as never;

suite('Lead records a question, its answer and a decision on a milestone', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  let lead: Session;

  setup(async () => {
    world = new TestWorld();
    runtime = await world.start();
    lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic' });
    runtime.relayActions = traceActions(runtime, plan, () => P) as RelayActions;
  });
  teardown(() => world.shutdown());

  const call = async (name: string, args: Record<string, unknown>) => callTool(runtime.tools, lead.id, name, args);
  const today = () => new Date(runtime['core'].clock.now()).toISOString().slice(0, 10);

  test('tool-investigation: a question with a task returns its id, its id and answer end it, and an unknown milestone or id is refused with the ones there are', async () => {
    const run = runtime.orchestrator.runCreate(lead.id, { objective: 'Look into it' });
    assert.ok(run.ok);
    const task = runtime.orchestrator.taskCreate(lead.id, { runId: String((run as { value: Record<string, unknown> }).value.runId), title: 'Why slow?', spec: 'Find out why it is slow.' });
    assert.ok(task.ok, JSON.stringify(task));
    const taskId = String((task as { value: Record<string, unknown> }).value.taskId);

    const begun = await call('investigation_save', { milestone: 'M13', question: 'Why is it slow?', mode: 'look', task: taskId });
    assert.equal(begun.isError, false, begun.text);
    assert.match(begun.text, /The question is M13\/i1\./);
    const asked = runtime.sliceRecords.trace.of(P, 'M13').investigations;
    assert.deepEqual(asked.map((one) => [one.id, one.question, one.state, one.askedIn]), [['M13/i1', 'Why is it slow?', 'running', lead.id]]);

    const ended = await call('investigation_save', { milestone: 'M13', id: 'M13/i1', answer: 'The index was missing.', short_answer: 'A missing index.' });
    assert.equal(ended.isError, false, ended.text);
    const answered = runtime.sliceRecords.trace.of(P, 'M13').investigations[0];
    assert.deepEqual([answered.state, answered.answer, answered.shortAnswer], ['answered', 'The index was missing.', 'A missing index.']);

    assert.match((await call('investigation_save', { milestone: 'M99', question: 'Why is it slow?' })).text, /there is no milestone "M99"\. Milestones: M13, M14/);
    assert.match((await call('investigation_save', { milestone: 'M13', id: 'M13/i7', answer: 'x' })).text, /there is no question "M13\/i7" in M13\. Its questions: M13\/i1/);
    assert.match((await call('investigation_save', { milestone: 'M13', question: 'Is it right?', task: 'nope' })).text, /there is no task "nope"/);
  });

  test('tool-decision: a decision is dated today when no date is given, its id changes it, and a from_investigation that does not exist is refused', async () => {
    const added = await call('decision_save', { milestone: 'M13', sentence: 'Keep the store in SQLite.', reason: 'It is already there.' });
    assert.equal(added.isError, false, added.text);
    assert.match(added.text, /Recorded the decision M13\/d1\./);
    assert.deepEqual(runtime.sliceRecords.trace.of(P, 'M13').decisions.map((one) => [one.id, one.date]), [['M13/d1', today()]]);

    const changed = await call('decision_save', { milestone: 'M13', id: 'M13/d1', sentence: 'Keep the store in SQLite, one file.', reason: 'Simpler.', date: '2026-12-01' });
    assert.equal(changed.isError, false, changed.text);
    assert.deepEqual(runtime.sliceRecords.trace.of(P, 'M13').decisions.map((one) => [one.id, one.date, one.sentence, one.reason]), [['M13/d1', '2026-12-01', 'Keep the store in SQLite, one file.', 'Simpler.']]);

    assert.match((await call('decision_save', { milestone: 'M13', sentence: 'Use it.', reason: 'Because.', from_investigation: 'M13/i4' })).text, /there is no question "M13\/i4"\. M13's questions: none/);
    assert.match((await call('decision_save', { milestone: 'M13', sentence: 'Use it.', reason: 'Because.', from_investigation: 'M13/d1' })).text, /there is no question "M13\/d1"/);
    assert.match((await call('decision_save', { milestone: 'M13', id: 'M13/d5', sentence: 'Use it.', reason: 'Because.' })).text, /there is no decision "M13\/d5" in M13\. Its decisions: M13\/d1/);
    assert.equal(runtime.sliceRecords.trace.of(P, 'M13').decisions.length, 1);
  });

  test('tool-read: roadmap_item for a milestone lists its decisions and its questions with their ids', async () => {
    const trace = runtime.sliceRecords.trace;
    const question = trace.ask({ project: P, milestone: 'M13', question: 'Does X fit?', mode: 'spike' });
    trace.answer(P, question, { answer: 'Yes, with a shim.', shortAnswer: 'Yes.' });
    trace.ask({ project: P, milestone: 'M13', question: 'Why slow?', mode: 'look' });
    trace.decide({ project: P, milestone: 'M13', decidedOn: '2026-12-02', sentence: 'Use X.', reason: 'It fits.', investigationId: question });
    const tools = agentTools(runtime, plan, () => P, undefined, undefined, async () => null);
    const text = (await tools.item({ sessionId: lead.id, agent: 'Lead', chat: 'Project' }, { milestone: 'M13' })).said ?? '';
    assert.match(text, /Its decisions, newest first:\n- M13\/d1 \(2026-12-02\): Use X\. Why: It fits\. \(from M13\/i1\)/);
    assert.match(text, /What was looked into for it, in the order asked:\n- M13\/i1 \(spike\): Does X fit\? Answer: Yes\.\n- M13\/i2 \(look\): Why slow\? Not answered yet\./);
    assert.doesNotMatch((await tools.item({ sessionId: lead.id, agent: 'Lead', chat: 'Project' }, { milestone: 'M14' })).said ?? '', /decisions|looked into/);
  });

  test('tool-told: the standing tools paragraph names both tools', () => {
    assert.match(RELAY_TOOLS_NOTE, /investigation_save/);
    assert.match(RELAY_TOOLS_NOTE, /decision_save/);
  });
});
