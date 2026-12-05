import * as assert from 'node:assert/strict';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { callTool } from './tools';
import { TestWorld } from '../testing/harness';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const report = (summary: string, verdict?: 'approved' | 'changes_needed') => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary, ...(verdict ? { verdict } : {}) } } });

suite('Consulting and steering', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Lead'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, report('did it')];
  });
  teardown(() => world.shutdown());

  test('an agent can ask another a quick question: it returns at once, the other only looks, and the answer arrives as a message', async () => {
    world.agents.Critic.onDispatch = [{ echoPrompt: true }, report('It is read in src/ingest.ts, line 40.')];
    runtime = await world.start();
    const lead = await open();
    const asked = await callTool(runtime.tools, lead.id, 'consult', { agent: 'Critic', question: 'Where is the file size limit read?' });
    assert.match(asked.text, /Critic is looking into it\. The answer arrives as a message/);
    await runtime.orchestrator.quiet();
    await waitFor('the answer', () => runtime.orchestration.inbox(lead.id).length === 1);
    await runtime.sessions.settled(lead.id);
    const [mail] = runtime.orchestration.inbox(lead.id);
    assert.deepEqual([mail.subject, mail.body], ['Critic answered your question', 'It is read in src/ingest.ts, line 40.']);
    // The one asked was told to answer and do no work, and was held to read only
    const run = runtime.orchestration.listRuns().at(-1);
    const helper = runtime.journal.getSession(runtime.orchestration.listRunDispatches(run?.id as string)[0].sessionId as string);
    assert.deepEqual([helper?.agentName, helper?.runner?.lookOnly, helper?.runner?.access], ['Critic', true, 'read']);
    assert.match(String(runtime.journal.listItems(helper?.id as string).filter((item) => item.kind === 'assistant_message').map((item) => item.payload.text).join('')), /Lead asks you a question\. Look at whatever you need to answer it well\. Do not change any file and do not start any work: only answer\.\n\nWhere is the file size limit read\?/);
    // Asked only to answer, it cannot pass the question on or start work through others; and the question's own short job is closed
    assert.match((await callTool(runtime.tools, helper?.id as string, 'consult', { agent: 'Coder', question: 'And you?' })).text, /^Refused: you were asked to look and answer, so you cannot use consult\./);
    assert.match((await callTool(runtime.tools, helper?.id as string, 'review_loop_start', { title: 'x', spec: 'y', builder: 'Coder', reviewers: [] })).text, /^Refused: you (were asked to look and answer|have no tool named)/);
    assert.equal(runtime.orchestration.getRun(run?.id as string)?.state, 'completed');
    assert.equal(run?.objective, 'A question for Critic');
  });

  test('a question still being answered when the window closes is answered after the restart, to the one who asked', async () => {
    world.agents.Critic.onDispatch = [{ say: 'looking' }, { wait: 30000 }];
    world.agents.Critic.onMail = [report('It is read in src/ingest.ts, line 40.')];
    const first = await world.start();
    runtime = first;
    const lead = await open();
    await callTool(first.tools, lead.id, 'consult', { agent: 'Critic', question: 'Where is the size limit read?' });
    await waitFor('the answer to be under way', () => {
      const run = first.orchestration.listRuns().at(-1);
      const [dispatch] = run ? first.orchestration.listRunDispatches(run.id) : [];
      return dispatch?.state === 'ready' && first.journal.listItems(dispatch.sessionId as string).length >= 2;
    });
    const runId = first.orchestration.listRuns().at(-1)?.id as string;
    await first.shutdown();
    world.continueAfterRestart = true;
    runtime = await world.start();
    await waitFor('the answer', () => runtime.orchestration.inbox(lead.id).length === 1);
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
    const [mail] = runtime.orchestration.inbox(lead.id);
    assert.deepEqual([mail.subject, mail.body, runtime.orchestration.getRun(runId)?.state], ['Critic answered your question', 'It is read in src/ingest.ts, line 40.', 'completed']);
  });

  test('a task that must only look is never given to a chat that may change files: a new, read-only chat is opened for it', async () => {
    world.agents.Critic.onDispatch = [report('done')];
    runtime = await world.start();
    const lead = await open();
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'reuse' })) as { runId: string };
    const run = runtime.orchestration.getRun(runId) as NonNullable<ReturnType<typeof runtime.orchestration.getRun>>;
    const first = value(runtime.orchestrator.startTask(run, { title: 'work', spec: 'do it', role: 'other', agent: 'Critic' }));
    const done = await first.ended;
    assert.equal(done.kind, 'reported');
    const writer = done.kind === 'reported' ? done.sessionId : '';
    assert.equal(runtime.journal.getSession(writer)?.runner?.lookOnly, undefined);
    const second = value(runtime.orchestrator.startTask(run, { title: 'look', spec: 'only look', role: 'other', agent: 'Critic', sessionId: writer, lookOnly: true }));
    const looked = await second.ended;
    const reader = looked.kind === 'reported' ? looked.sessionId : '';
    assert.notEqual(reader, writer);
    assert.deepEqual([runtime.journal.getSession(reader)?.runner?.lookOnly, runtime.journal.getSession(reader)?.runner?.access], [true, 'read']);
    // A chat that is itself read only may be given another look-only task, even before its last reply has quite ended
    const third = value(runtime.orchestrator.startTask(run, { title: 'look again', spec: 'only look', role: 'other', agent: 'Critic', sessionId: reader, lookOnly: true }));
    const again = await third.ended;
    assert.equal(again.kind === 'reported' ? again.sessionId : '', reader);
    await runtime.orchestrator.quiet();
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

  test('an AI tool that can be steered takes the message into the reply it is on: nothing is stopped, and the message shows in that reply', async () => {
    world.fakeArgs = ['--steers'];
    runtime = await world.start();
    const chat = await open('Coder');
    value(runtime.sessions.send(chat.id, { source: 'user', text: JSON.stringify({ steps: [{ say: 'working' }, { wait: 30000 }, { say: 'done' }] }) }));
    await waitFor('the reply to be under way', () => runtime.journal.listTurns(chat.id)[0]?.state === 'running' && runtime.journal.listItems(chat.id).length >= 2);
    value(await runtime.request('session.interrupt', { sessionId: chat.id, text: 'Use the other file.' }) as Outcome<unknown>);
    await runtime.sessions.settled(chat.id);
    const turns = runtime.journal.listTurns(chat.id);
    assert.deepEqual(turns.map((turn) => [turn.state, turn.stopReason]), [['ended', 'end_turn']], 'one reply, never stopped');
    const said = runtime.journal.listItems(chat.id).filter((item) => item.kind === 'user_message' && item.turnId === turns[0].id).map((item) => item.payload.text);
    assert.deepEqual(said.slice(1), ['Use the other file.'], 'the message is in the reply it steered');
    assert.match(JSON.stringify(runtime.journal.listItems(chat.id).filter((item) => item.kind === 'assistant_message').map((item) => item.payload.text)), /steered: Use the other file\..*done/s);
    // Steering only when the tool says it can: the capability is recorded with the chat
    assert.equal((runtime.journal.getSession(chat.id)?.runner?.capabilities as { steer?: boolean } | undefined)?.steer, true);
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
