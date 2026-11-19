import * as assert from 'node:assert/strict';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import type { WorkflowDef } from './Workflows';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const report = (summary: string) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary } } });

suite('Workflows and steering', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Lead'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  const feature: WorkflowDef = {
    name: 'Feature',
    command: 'feature',
    description: 'Plan, build, review',
    stages: [
      { name: 'Plan', agent: 'Coder', gate: { kind: 'you' }, maxRounds: 3, instructions: 'Write a plan for the request.' },
      { name: 'Build', agent: 'Coder', gate: { kind: 'none' }, maxRounds: 3, instructions: 'Build what the plan says.' },
      { name: 'Review', agent: 'Critic', gate: { kind: 'verdict' }, onFail: 'Build', maxRounds: 1, instructions: 'Review the build.' },
    ],
  };
  const openCard = (sessionId: string) => runtime.journal.listItems(sessionId).find((item) => item.kind === 'question' && item.payload.state === 'open');
  const answer = async (sessionId: string, optionId: string) => {
    await waitFor('a card to answer', () => !!openCard(sessionId));
    value(runtime.sessions.answer(sessionId, openCard(sessionId)?.itemId as string, { optionId }));
  };
  const settle = async (lead: Session) => {
    await runtime.workflows.quiet();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
  };

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.workflows = [feature];
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, report('did it')];
  });
  teardown(() => world.shutdown());

  test('a workflow started with its command runs its stages in order, each by its agent; a gate asks the user; the agent in charge hears once, at the end', async () => {
    world.agents.Critic.onDispatch = [report('Looks right.\nVERDICT: APPROVED')];
    runtime = await world.start();
    const lead = await open();
    assert.deepEqual(value(await runtime.request('workflows.list', { sessionId: lead.id }) as Outcome<unknown>), [{ command: 'feature', name: 'Feature', description: 'Plan, build, review', stages: ['Plan', 'Build', 'Review'] }]);
    const started = value(await runtime.request('workflow.start', { sessionId: lead.id, command: 'feature', request: 'add dark mode' }) as Outcome<{ runId: string; name: string }>);
    assert.equal(started.name, 'Feature');
    // What was typed shows as the user's own message; no agent was sent it
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'user_message').map((item) => item.payload.text), ['/feature add dark mode']);
    assert.equal(runtime.journal.listTurns(lead.id).length, 0);
    // A second workflow cannot be started on top of it
    assert.equal((await runtime.request('workflow.start', { sessionId: lead.id, command: 'feature', request: 'x' })).ok, false);
    // The first stage ends at a gate that is the user's: nothing moves on until they say so
    await waitFor('the plan to be done', () => !!openCard(lead.id));
    assert.match(String(openCard(lead.id)?.payload.title), /^Feature: "Plan" is done\.\n\ndid it\n\nCarry on\?$/);
    assert.deepEqual(runtime.orchestration.listTasks(started.runId).map((task) => task.title), ['Feature: Plan']);
    await answer(lead.id, 'go');
    await waitFor('the workflow to end', () => !runtime.journal.getSession(lead.id)?.runner?.workflow);
    await settle(lead);
    const tasks = runtime.orchestration.listTasks(started.runId);
    assert.deepEqual(tasks.map((task) => [task.title, task.state]), [['Feature: Plan', 'completed'], ['Feature: Build', 'completed'], ['Feature: Review', 'completed']]);
    assert.deepEqual(runtime.orchestration.listRunDispatches(started.runId).map((dispatch) => dispatch.agentName), ['Coder', 'Coder', 'Critic']);
    // Each stage is told what was asked for, what to do, and what the stages before it reported
    assert.match(tasks[1].spec, /This is the stage "Build" of the workflow "Feature"\.\n\nWhat was asked for:\n\nadd dark mode\n\nBuild what the plan says\.\n\nWhat the earlier stages reported:\n\nPlan:\ndid it/);
    assert.match(tasks[2].spec, /End the summary of your report with a line that says "VERDICT: APPROVED"/);
    // The agent in charge hears once, with what each stage reported
    const mail = runtime.orchestration.inbox(lead.id);
    assert.deepEqual(mail.map((message) => message.subject), ['Workflow finished: Feature']);
    assert.match(mail[0].body, /Stages done:\n\nPlan:\ndid it\n\nBuild:\ndid it\n\nReview:\nLooks right\.\nVERDICT: APPROVED/);
    assert.equal((await runtime.request('workflow.start', { sessionId: lead.id, command: 'nope', request: '' })).ok, false);
  });

  test('a stage whose gate does not pass sends the work back to the stage it names; when its tries run out the user decides, and can stop', async () => {
    world.agents.Critic.onDispatch = [report('The tests are thin.\nVERDICT: CHANGES NEEDED')];
    world.workflows = [{ ...feature, stages: feature.stages.slice(1) }];
    runtime = await world.start();
    const lead = await open();
    const started = value(await runtime.request('workflow.start', { sessionId: lead.id, command: 'feature', request: '' }) as Outcome<{ runId: string }>);
    // Review allows one try: it fails, and the user is asked what now
    await waitFor('the question', () => !!openCard(lead.id));
    assert.match(String(openCard(lead.id)?.payload.title), /^Feature: "Review" has not passed after 1 try\.\n\nThe tests are thin\.\nVERDICT: CHANGES NEEDED\n\nWhat now\?$/);
    // "Try again" goes back to Build, as the stage says, with what must change
    await answer(lead.id, 'again');
    await waitFor('a second build', () => runtime.orchestration.listTasks(started.runId).filter((task) => task.title === 'Feature: Build').length === 2);
    await waitFor('the question again', () => !!openCard(lead.id));
    assert.match(runtime.orchestration.listTasks(started.runId).filter((task) => task.title === 'Feature: Build')[1].spec, /This stage is being done again\. What must change:\n\nThe tests are thin\./);
    await answer(lead.id, 'stop');
    await waitFor('the workflow to end', () => !runtime.journal.getSession(lead.id)?.runner?.workflow);
    await settle(lead);
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => message.subject), ['Workflow stopped: Feature']);
  });

  test('a workflow cut off by a restart says so in its chat and can be started again', async () => {
    world.agents.Coder.onDispatch = [{ say: 'starting' }, { wait: 30000 }];
    const first = await world.start();
    runtime = first;
    const lead = await open();
    value(await first.request('workflow.start', { sessionId: lead.id, command: 'feature', request: 'x' }) as Outcome<unknown>);
    await waitFor('the first stage to be under way', () => first.orchestration.listRuns().some((run) => first.orchestration.listRunDispatches(run.id).length === 1));
    assert.equal((first.journal.getSession(lead.id)?.runner?.workflow as { stage: string }).stage, 'Plan');
    await first.shutdown();
    runtime = await world.start();
    assert.equal(runtime.journal.getSession(lead.id)?.runner?.workflow, undefined);
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.payload.noticeKind === 'workflow').map((item) => item.payload.text), ['The workflow "Feature" was cut off at the stage "Plan" when the window closed. Type /feature again to start it over; what was already done is still in the files.']);
  });

  test('interrupting a working agent stops its reply where it is and gives it the message next; it is not treated as stopped', async () => {
    runtime = await world.start();
    const chat = await open('Coder');
    value(runtime.sessions.send(chat.id, { source: 'user', text: JSON.stringify({ steps: [{ say: 'working' }, { wait: 30000 }] }) }));
    await waitFor('the reply to be under way', () => runtime.journal.listTurns(chat.id)[0]?.state === 'running' && runtime.journal.listItems(chat.id).length >= 2);
    value(await runtime.request('session.interrupt', { sessionId: chat.id, text: 'Use the other file.' }) as Outcome<unknown>);
    await runtime.sessions.settled(chat.id);
    const turns = runtime.journal.listTurns(chat.id);
    assert.deepEqual(turns.map((turn) => [turn.state, turn.stopReason]), [['stopped', 'steered'], ['ended', 'end_turn']]);
    assert.equal(runtime.journal.listItems(chat.id).filter((item) => item.kind === 'user_message').at(-1)?.payload.text, 'Use the other file.');
    // Nothing is left held back: the next message goes straight through
    value(runtime.sessions.send(chat.id, { source: 'user', text: 'And then?' }));
    await runtime.sessions.settled(chat.id);
    assert.deepEqual(runtime.journal.listTurns(chat.id).map((turn) => turn.state), ['stopped', 'ended', 'ended']);
    // An agent that is not working is simply sent the message
    value(await runtime.request('session.interrupt', { sessionId: chat.id, text: 'One more.' }) as Outcome<unknown>);
    await runtime.sessions.settled(chat.id);
    assert.deepEqual(runtime.journal.listTurns(chat.id).map((turn) => turn.state), ['stopped', 'ended', 'ended', 'ended']);
  });

  test('a helper interrupted mid-task keeps its task: the job is not told it was stopped', async () => {
    world.agents.Coder.onDispatch = [{ say: 'starting' }, { wait: 30000 }];
    runtime = await world.start();
    const lead = await open();
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'steer a helper' })) as { runId: string };
    const { taskId } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'long work', spec: 'do it' })) as { taskId: string };
    const { dispatchId } = value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' })) as { dispatchId: string };
    await waitFor('the helper to be mid-reply', () => runtime.orchestration.getDispatch(dispatchId)?.state === 'ready' && runtime.journal.listItems(runtime.orchestration.getDispatch(dispatchId)?.sessionId as string).length >= 2);
    const helper = runtime.orchestration.getDispatch(dispatchId)?.sessionId as string;
    value(await runtime.request('session.interrupt', { sessionId: helper, text: 'Skip the README.' }) as Outcome<unknown>);
    await runtime.sessions.settled(helper);
    await runtime.orchestrator.quiet();
    assert.deepEqual(runtime.journal.listTurns(helper).map((turn) => [turn.state, turn.stopReason])[0], ['stopped', 'steered']);
    // It was told what the interruption was, and to carry on with its task and report
    assert.match(String(runtime.journal.listItems(helper).filter((item) => item.kind === 'user_message').at(-1)?.payload.text), /^Skip the README\.\n\n\(From Relay: the user interrupted your work with the message above\. Take it into account and carry on with the task you were given/);
    // The attempt is still the one under way: not stopped, its task not handed back, the agent in charge not told of a stop
    assert.deepEqual([runtime.orchestration.getDispatch(dispatchId)?.state, runtime.orchestration.getTask(taskId)?.state], ['ready', 'dispatched']);
    assert.equal(runtime.orchestration.inbox(lead.id).some((message) => /stopped by the user/.test(message.subject)), false);
  });
});
