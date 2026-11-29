import * as assert from 'node:assert/strict';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { callTool } from '../orchestration/tools';
import { StoreCore } from '../store/StoreCore';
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
const report = (summary: string, verdict?: 'approved' | 'changes_needed') => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary, ...(verdict ? { verdict } : {}) } } });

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
  /**
   * The machinery that is left, started as the engine started it: by its command, among the workflows there are. (It
   * is kept for a workflow that was under way when Relay was updated; nothing the owner can reach starts one.)
   */
  const startWorkflow = (engine: Runtime, sessionId: string, command: string, request: string): Outcome<{ runId: string; name: string }> => {
    const workflow = world.workflows.find((candidate) => candidate.command.toLowerCase() === command.toLowerCase());
    return workflow ? engine.workflows.start(sessionId, workflow, request.trim()) : { ok: false, reason: 'not_found', detail: `there is no workflow /${command}` };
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
    // (no screen and no request starts a workflow any more: the slice pipeline is the only workflow, decision 7)
    assert.deepEqual(await runtime.request('workflows.list' as never, { sessionId: lead.id }), { ok: false, error: { code: 'unknown_request', issues: [] } });
    assert.deepEqual(await runtime.request('workflow.start' as never, { sessionId: lead.id, command: 'feature', request: 'x' }), { ok: false, error: { code: 'unknown_request', issues: [] } });
    const started = value(startWorkflow(runtime, lead.id, 'feature', 'add dark mode') as Outcome<{ runId: string; name: string }>);
    assert.equal(started.name, 'Feature');
    // What was typed shows as the user's own message; no agent was sent it
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'user_message').map((item) => item.payload.text), ['/feature add dark mode']);
    assert.equal(runtime.journal.listTurns(lead.id).length, 0);
    // A second workflow cannot be started on top of it
    assert.equal((startWorkflow(runtime, lead.id, 'feature', 'x')).ok, false);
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
    assert.equal((startWorkflow(runtime, lead.id, 'nope', '')).ok, false);
  });

  test('a stage whose gate does not pass sends the work back to the stage it names; when its tries run out the user decides, and can stop', async () => {
    world.agents.Critic.onDispatch = [report('The tests are thin.\nVERDICT: CHANGES NEEDED')];
    world.workflows = [{ ...feature, stages: feature.stages.slice(1) }];
    runtime = await world.start();
    const lead = await open();
    const started = value(startWorkflow(runtime, lead.id, 'feature', '') as Outcome<{ runId: string }>);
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

  test('a workflow cut off by a restart is carried on from the stage it was in: the same agent finishes the same task, and the later stages follow', async () => {
    const two: WorkflowDef = { ...feature, stages: [{ ...feature.stages[0], gate: { kind: 'none' } }, feature.stages[2]] };
    world.workflows = [two];
    world.agents.Coder.onDispatch = [{ say: 'starting' }, { wait: 30000 }];
    world.agents.Coder.onMail = [report('planned after the restart')];
    world.agents.Critic.onDispatch = [report('Fine.\nVERDICT: APPROVED')];
    const first = await world.start();
    runtime = first;
    const lead = await open();
    const { runId } = value(startWorkflow(first, lead.id, 'feature', 'x') as Outcome<{ runId: string }>);
    await waitFor('the first stage to be under way', () => {
      const [dispatch] = first.orchestration.listRunDispatches(runId);
      return dispatch?.state === 'ready' && first.journal.listItems(dispatch.sessionId as string).length >= 2;
    });
    const [dispatch] = first.orchestration.listRunDispatches(runId);
    const saved = first.journal.getSession(lead.id)?.runner?.workflow as { stage: string; waiting: { kind: string; id: string } };
    assert.deepEqual([saved.stage, saved.waiting.kind, saved.waiting.id], ['Plan', 'task', dispatch.taskId]);
    await first.shutdown();
    // Closing the window does not end the workflow: where it was is still saved
    const raw = new StoreCore({ path: world.storePath });
    assert.match(String(raw.get<{ runner: string }>('SELECT runner_json AS runner FROM sessions WHERE id = ?', lead.id)?.runner), /"workflow":\{"command":"feature"/);
    // Nothing was ended by the close: the stage's agent is still "working" on a reply still "running", exactly as a crash leaves it
    assert.deepEqual([raw.get<{ state: string }>('SELECT state FROM sessions WHERE id = ?', dispatch.sessionId)?.state, raw.get<{ state: string }>('SELECT state FROM dispatches WHERE id = ?', dispatch.id)?.state, raw.get<{ state: string }>('SELECT state FROM tasks WHERE id = ?', dispatch.taskId)?.state, raw.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE type <> 'dispatch'")?.n], ['working', 'ready', 'dispatched', 0]);
    raw.close();

    world.continueAfterRestart = true;
    runtime = await world.start();
    await waitFor('the workflow to end', () => !runtime.journal.getSession(lead.id)?.runner?.workflow);
    await settle(lead);
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.payload.noticeKind === 'workflow').map((item) => item.payload.text), ['The workflow "Feature" was cut off when the window closed. Relay is carrying it on from the stage "Plan".']);
    // The same attempt finished the first stage (nobody was given it twice), and the review followed
    const attempts = runtime.orchestration.listRunDispatches(runId);
    assert.deepEqual(attempts.map((attempt) => [attempt.agentName, attempt.state, attempt.id === dispatch.id]), [['Coder', 'succeeded', true], ['Critic', 'succeeded', false]]);
    assert.match(runtime.orchestration.listTasks(runId)[1].spec, /What the earlier stages reported:\n\nPlan:\nplanned after the restart/);
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => message.subject), ['Workflow finished: Feature']);
  });

  test('with carrying on turned off, a workflow cut off by a restart says so in its chat and can be started again', async () => {
    world.agents.Coder.onDispatch = [{ say: 'starting' }, { wait: 30000 }];
    const first = await world.start();
    runtime = first;
    const lead = await open();
    value(startWorkflow(first, lead.id, 'feature', 'x') as Outcome<unknown>);
    await waitFor('the first stage to be under way', () => first.orchestration.listRuns().some((run) => first.orchestration.listRunDispatches(run.id).length === 1));
    await first.shutdown();
    runtime = await world.start();
    assert.equal(runtime.journal.getSession(lead.id)?.runner?.workflow, undefined);
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.payload.noticeKind === 'workflow').map((item) => item.payload.text), ['The workflow "Feature" was cut off at the stage "Plan" when the window closed. Type /feature again to start it over; what was already done is still in the files.']);
    assert.equal((startWorkflow(runtime, lead.id, 'feature', 'x')).ok, true);
  });

  test('a sign-off stage has its agent draft a spec, a reviewer object once, one revision, and the user decide what is still open; then the spec is marked as agreed', async () => {
    const spec: WorkflowDef = { name: 'Spec', command: 'spec', stages: [{ name: 'Agree the spec', agent: 'Coder', gate: { kind: 'none' }, maxRounds: 3, loop: 'signoff', critic: 'Critic', instructions: 'Write the spec for the request.' }] };
    world.workflows = [spec];
    world.agents.Coder.onDispatch = [report('Drafted it.\nSPEC: .relay/specs/dark-mode.md')];
    world.agents.Critic.onDispatch = [report('Item 2 cannot be tested as written.', 'changes_needed')];
    runtime = await world.start();
    const lead = await open();
    const { runId } = value(startWorkflow(runtime, lead.id, 'spec', 'dark mode') as Outcome<{ runId: string }>);
    // Drafted, objected to, revised once: what is still open is the user's to decide
    await waitFor('the question', () => !!openCard(lead.id));
    assert.match(String(openCard(lead.id)?.payload.title), /^Spec: the spec at \.relay\/specs\/dark-mode\.md was revised once after Critic asked for changes:\n\nItem 2 cannot be tested as written\.\n\nAgree it as it stands now\?$/);
    assert.deepEqual(runtime.orchestration.listTasks(runId).map((task) => task.title), ['Spec: Agree the spec', 'Sign off: .relay/specs/dark-mode.md', 'Spec: Agree the spec: revise']);
    assert.deepEqual(world.agreed, []);
    // The reviewer only looks: it is held to read only, whatever it is usually allowed
    const reviewer = runtime.journal.getSession(runtime.orchestration.listRunDispatches(runId)[1].sessionId as string);
    assert.deepEqual([reviewer?.agentName, reviewer?.runner?.lookOnly, reviewer?.runner?.access], ['Critic', true, 'read']);
    await answer(lead.id, 'go');
    await waitFor('the workflow to end', () => !runtime.journal.getSession(lead.id)?.runner?.workflow);
    await settle(lead);
    assert.deepEqual(world.agreed, ['.relay/specs/dark-mode.md']);
    assert.match(runtime.orchestration.inbox(lead.id).at(-1)?.body ?? '', /The spec at \.relay\/specs\/dark-mode\.md is agreed, after one revision \(Critic had asked for changes\)\./);
  });

  test('a spec the reviewer approves as drafted is agreed without asking anyone', async () => {
    world.workflows = [{ name: 'Spec', command: 'spec', stages: [{ name: 'Agree the spec', agent: 'Coder', gate: { kind: 'none' }, maxRounds: 3, loop: 'signoff', critic: 'Critic', instructions: 'Write the spec.' }] }];
    world.agents.Coder.onDispatch = [report('SPEC: .relay/specs/a.md')];
    world.agents.Critic.onDispatch = [report('Ready to build.', 'approved')];
    runtime = await world.start();
    const lead = await open();
    const { runId } = value(startWorkflow(runtime, lead.id, 'spec', '') as Outcome<{ runId: string }>);
    await waitFor('the workflow to end', () => !runtime.journal.getSession(lead.id)?.runner?.workflow);
    await settle(lead);
    assert.deepEqual([world.agreed, runtime.orchestration.listTasks(runId).length, runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question').length], [['.relay/specs/a.md'], 2, 0]);
  });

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
