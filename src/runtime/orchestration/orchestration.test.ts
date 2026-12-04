// test-seconds: 3
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import type { Session } from '../../shared/contracts/journal';
import { NodeProcessInspector } from '../processes/ProcessSpawner';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { recordsRoot } from '../records';
import { TestWorld } from '../testing/harness';
import { callTool, describeTools } from './tools';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
const alive = (pid: number) => new NodeProcessInspector().inspect(pid) !== undefined;
async function waitFor(what: string, check: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const report = (outcome: 'succeeded' | 'failed', summary = 'did the task') => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome, summary, files: ['a.ts'] } } });

suite('Orchestration', function () {
  this.timeout(40000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName: string): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  const said = (session: Session) =>
    runtime.journal
      .listItems(session.id)
      .filter((item) => item.kind === 'assistant_message')
      .map((item) => String(item.payload.text));
  /** A run with one ready task, made directly (no runner involved). */
  const runWithTask = (lead: Session, title = 'build it') => {
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'ship' })) as { runId: string };
    const { taskId } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title, spec: 'the spec', role: 'build' })) as { taskId: string };
    return { runId, taskId };
  };
  const dispatchesOf = (runId: string) => runtime.orchestration.listRunDispatches(runId);
  const worker = (dispatchId: string) => runtime.journal.getSession(runtime.orchestration.getDispatch(dispatchId)?.sessionId as string) as Session;

  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
  });
  teardown(() => world.shutdown());

  test('a coordinator starts two workers, ends its turn, is woken by each report, and settles the run', async () => {
    world.agents.Coder.onDispatch = [{ wait: 100 }, report('succeeded', 'did $task')];
    // (the second worker takes clearly longer, so the coordinator is woken while it is still working)
    world.agents.Critic.onDispatch = [{ wait: 1200 }, report('succeeded', 'did $task')];
    world.agents.Lead.onMail = [{ relay: { tool: 'run_finish', args: { runId: '$run', outcome: 'completed' } } }];
    runtime = await world.start();
    // (a chat in charge of building a slice: only there are builds started by hand)
    runtime.tools.buildsSlice = () => true;
    const lead = await open('Lead');
    runtime.sessions.send(lead.id, {
      source: 'user',
      text: script(
        { relay: { tool: 'run_create', args: { objective: 'two things' }, save: 'run' } },
        { relay: { tool: 'task_create', args: { runId: '$run.runId', title: 'first', spec: 'do the first thing', role: 'build' }, save: 'a' } },
        { relay: { tool: 'task_create', args: { runId: '$run.runId', title: 'second', spec: 'do the second thing', role: 'build' }, save: 'b' } },
        { relay: { tool: 'worker_start', args: { taskId: '$a.taskId', agent: 'Coder' } } },
        { relay: { tool: 'worker_start', args: { taskId: '$b.taskId', agent: 'Critic' } } },
      ),
    });
    await waitFor('the run to settle', () => runtime.orchestration.listRuns()[0]?.state === 'completed');
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);

    const [run] = runtime.orchestration.listRuns();
    const tasks = runtime.orchestration.listTasks(run.id);
    const dispatches = dispatchesOf(run.id);
    assert.deepEqual(tasks.map((task) => [task.title, task.state, task.result?.summary]), [
      ['first', 'completed', `did ${tasks[0].id}`],
      ['second', 'completed', `did ${tasks[1].id}`],
    ]);
    assert.deepEqual(dispatches.map((dispatch) => [dispatch.attempt, dispatch.agentName, dispatch.state, dispatch.outcome]), [
      [1, 'Coder', 'succeeded', 'succeeded'],
      [1, 'Critic', 'succeeded', 'succeeded'],
    ]);

    // The coordinator's first turn ended while both workers were still working: no call waited for them
    const turns = runtime.journal.listTurns(lead.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state]), [
      ['user', 'ended'],
      ['mail', 'ended'],
      ['mail', 'ended'],
    ]);
    // (a helper reports before its reply ends: its reply is waited for before it is looked at)
    await Promise.all(dispatches.map((dispatch) => runtime.sessions.settled(dispatch.sessionId as string)));
    const workerTurns = dispatches.map((dispatch) => runtime.journal.listTurns(dispatch.sessionId as string)[0]);
    assert.deepEqual(workerTurns.map((turn) => [turn.source, turn.state]), [
      ['dispatch', 'ended'],
      ['dispatch', 'ended'],
    ]);
    for (const turn of workerTurns) {
      assert.ok((turns[0].endedAt as number) < (turn.endedAt as number), 'the coordinator\'s turn ended before the worker\'s');
    }
    const leadSaid = said(lead);
    assert.match(leadSaid[0], /worker_start: \{"dispatchId":"[^"]+","taskId":"[^"]+","state":"starting"/);
    // Woken once per report: the first time the run could not be finished yet, the second time it could
    assert.match(leadSaid[1], /^run_finish: Refused: the run is not finished: 1 worker is still working, 1 task is not completed\./);
    assert.match(leadSaid[2], /^run_finish: \{"runId":"[^"]+","state":"completed"\}/);

    const mail = runtime.orchestration.inbox(lead.id);
    assert.deepEqual(mail.map((message) => [message.type, message.deliveredAt !== null]), [
      ['worker_done', true],
      ['worker_done', true],
    ]);
    // Each worker is a nested session of the coordinator, shown in its chat under the turn that started it
    for (const dispatch of dispatches) {
      const session = worker(dispatch.id);
      assert.deepEqual([session.parentSessionId, session.dispatchId, session.agentName], [lead.id, dispatch.id, dispatch.agentName]);
    }
    assert.deepEqual(
      // (in whichever order the two runners came up)
      runtime.journal
        .listItems(lead.id)
        .filter((item) => item.payload.noticeKind === 'worker')
        .map((item) => [item.payload.dispatchId, item.payload.workerSessionId, item.payload.title])
        .sort((x, y) => String(x[2]).localeCompare(String(y[2]))),
      dispatches.map((dispatch, index) => [dispatch.id, dispatch.sessionId, index === 0 ? 'first' : 'second']),
    );
  });

  test('a worker that ends without reporting raises one escalation; a failed report never becomes a completed task', async () => {
    world.agents.Coder.onDispatch = [{ say: 'I looked around and stopped.' }];
    world.agents.Critic.onDispatch = [report('failed', 'the tests do not pass')];
    runtime = await world.start();
    const lead = await open('Lead');
    const silent = runWithTask(lead, 'silent');
    value(runtime.orchestrator.workerStart(lead.id, { taskId: silent.taskId, agent: 'Coder' }));
    const { taskId: failingTask } = value(runtime.orchestrator.taskCreate(lead.id, { runId: silent.runId, title: 'failing', spec: 's' })) as { taskId: string };
    value(runtime.orchestrator.workerStart(lead.id, { taskId: failingTask, agent: 'Critic' }));
    await waitFor('both to end', () => runtime.orchestration.inbox(lead.id).length === 2);
    await runtime.orchestrator.quiet();

    const [quiet, failed] = dispatchesOf(silent.runId);
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => [message.type, message.payload?.dispatchId, message.payload?.reason ?? message.payload?.outcome]).sort(), [
      ['escalation', quiet.id, 'no_report'],
      ['worker_done', failed.id, 'failed'],
    ].sort());
    // Not reported is not done: the dispatch is still open and its task still dispatched
    assert.deepEqual([quiet.state, quiet.outcome, runtime.orchestration.getTask(silent.taskId)?.state], ['ready', null, 'dispatched']);
    assert.deepEqual([failed.state, failed.outcome, runtime.orchestration.getTask(failingTask)?.state], ['failed', 'failed', 'failed']);

    // The same rows answer every view: nothing about the failed task reads as succeeded
    const view = await runtime.request('run.get', { runId: silent.runId });
    assert.equal(view.ok, true);
    if (view.ok) {
      assert.deepEqual(view.value.tasks.map((task) => task.state), ['dispatched', 'failed']);
      assert.deepEqual(view.value.dispatches.map((dispatch) => dispatch.state), ['ready', 'failed']);
    }
    value(runtime.orchestrator.workerStop(lead.id, { dispatchId: quiet.id }));
    await runtime.orchestrator.quiet();
    assert.deepEqual([runtime.orchestration.getDispatch(quiet.id)?.state, runtime.orchestration.getTask(silent.taskId)?.state], ['stopped', 'ready']);
    const completed = runtime.orchestrator.runFinish(lead.id, { runId: silent.runId, outcome: 'completed' });
    assert.equal(completed.ok, false);
    value(runtime.orchestrator.runFinish(lead.id, { runId: silent.runId, outcome: 'failed' }));
    assert.equal(runtime.orchestration.getRun(silent.runId)?.state, 'failed');
  });

  test('a worker whose runner dies is recorded as failed, with an escalation', async () => {
    world.agents.Coder.onDispatch = [{ say: 'going' }, { exit: 7 }];
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead);
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the escalation', () => runtime.orchestration.inbox(lead.id).length === 1);
    const [dispatch] = dispatchesOf(runId);
    assert.deepEqual([dispatch.state, dispatch.outcome, dispatch.lastError, runtime.orchestration.getTask(taskId)?.state], ['failed', null, 'runner_exited', 'failed']);
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => [message.type, message.payload?.reason]), [['escalation', 'runner_exited']]);
  });

  test('a user stop of a worker is a stop: no warning is logged, and the dispatch and what it started are cleaned up', async () => {
    // The worker coordinates a run of its own, so stopping it has a child to clean up
    world.agents.Coder.onDispatch = [
      { relay: { tool: 'run_create', args: { objective: 'sub' }, save: 'sub' } },
      { relay: { tool: 'task_create', args: { runId: '$sub.runId', title: 'review', spec: 'look' }, save: 't' } },
      { relay: { tool: 'worker_start', args: { taskId: '$t.taskId', agent: 'Critic' } } },
      { wait: 20000 },
    ];
    world.agents.Critic.onDispatch = [{ say: 'reviewing' }, { wait: 20000 }];
    world.realAgentProcesses = true;
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead);
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the sub-worker to be working', () => runtime.orchestration.listRuns().length === 2 && dispatchesOf(runtime.orchestration.listRuns()[1].id)[0]?.state === 'ready');
    const [dispatch] = dispatchesOf(runId);
    const subRun = runtime.orchestration.listRuns()[1];
    const [subDispatch] = dispatchesOf(subRun.id);
    const critic = worker(subDispatch.id);
    await waitFor('the sub-worker to speak', () => said(critic).length === 1);
    const [criticProcess] = runtime.orchestration.listProcesses({ sessionId: critic.id });
    assert.equal(alive(criticProcess.pid), true);

    const stopped = value(await runtime.sessions.stop(dispatch.sessionId as string));
    await runtime.orchestrator.quiet();
    assert.deepEqual([stopped?.state, stopped?.stopReason], ['stopped', 'user']);
    assert.deepEqual(world.logged.filter((line) => line.level === 'warn'), []);
    assert.deepEqual([runtime.orchestration.getDispatch(dispatch.id)?.state, runtime.orchestration.getTask(taskId)?.state], ['stopped', 'ready']);
    // The child run, its worker and that worker's process went with it
    assert.equal(runtime.orchestration.getRun(subRun.id)?.state, 'stopped');
    assert.deepEqual([runtime.orchestration.getDispatch(subDispatch.id)?.state, runtime.journal.getSession(critic.id)?.state], ['stopped', 'stopped']);
    assert.equal(alive(criticProcess.pid), false);
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => [message.type, message.payload?.reason]), [['escalation', 'stopped_by_user']]);
    assert.equal(runtime.orchestration.getRun(runId)?.state, 'active');
  });

  test('stopping a run leaves every row in a terminal state', async () => {
    world.agents.Coder.onDispatch = [{ say: 'working' }, { wait: 20000 }];
    world.realAgentProcesses = true;
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead, 'one');
    const { taskId: second } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'two', spec: 's' })) as { taskId: string };
    const { taskId: later } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'after one', spec: 's', dependsOn: [taskId] })) as { taskId: string };
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    value(runtime.orchestrator.workerStart(lead.id, { taskId: second, agent: 'Coder' }));
    value(runtime.orchestrator.gateCreate(lead.id, { taskId: later, question: 'Ship it?', options: ['yes', 'no'] }));
    const check = runtime.orchestration.startCheck({ runId, command: 'npm test', treeStamp: 's1' });
    await waitFor('both workers to be working', () => dispatchesOf(runId).every((dispatch) => dispatch.state === 'ready' && said(worker(dispatch.id)).length === 1));
    const pids = dispatchesOf(runId).map((dispatch) => runtime.orchestration.listProcesses({ sessionId: dispatch.sessionId as string })[0].pid);
    assert.deepEqual(pids.map(alive), [true, true]);

    const stopped = value(await runtime.orchestrator.stopRun(runId));
    assert.equal(stopped.state, 'stopped');
    assert.deepEqual(runtime.orchestration.listTasks(runId).map((task) => [task.title, task.state, task.result?.reason]), [
      ['one', 'failed', 'stopped'],
      ['two', 'failed', 'stopped'],
      ['after one', 'failed', 'run_stopped'],
    ]);
    assert.deepEqual(dispatchesOf(runId).map((dispatch) => [dispatch.state, runtime.journal.getSession(dispatch.sessionId as string)?.state, runtime.journal.listTurns(dispatch.sessionId as string)[0].state]), [
      ['stopped', 'stopped', 'stopped'],
      ['stopped', 'stopped', 'stopped'],
    ]);
    assert.deepEqual(runtime.orchestration.listRunGates(runId).map((gate) => [gate.state, gate.resolution, gate.resolvedBy]), [['resolved', 'cancelled', 'relay']]);
    assert.equal(runtime.orchestration.getCheck(check.id)?.state, 'interrupted');
    assert.deepEqual(pids.map(alive), [false, false]);
    // Nothing more can be started in it
    assert.equal(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }).ok, false);
  });

  test('each tool checks its caller, and the limits hold', async () => {
    world.limits = { maxDepth: 1, maxParallel: 1 };
    world.agents.Coder.onDispatch = [{ wait: 20000 }];
    runtime = await world.start();
    const lead = await open('Lead');
    const other = await open('Lead');
    const { runId, taskId } = runWithTask(lead);
    const { taskId: second } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'two', spec: 's' })) as { taskId: string };

    // Only the run's coordinator may add to it or start its workers
    for (const refused of [
      runtime.orchestrator.taskCreate(other.id, { runId, title: 'x', spec: 's' }),
      runtime.orchestrator.workerStart(other.id, { taskId, agent: 'Coder' }),
      runtime.orchestrator.runFinish(other.id, { runId, outcome: 'failed' }),
    ]) {
      assert.deepEqual(refused, { ok: false, reason: 'conflict', detail: 'only the coordinator of a run can do that' });
    }
    assert.equal(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Nobody' }).ok, false);
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    assert.deepEqual(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }), { ok: false, reason: 'conflict', detail: `task ${taskId} is dispatched; only a ready task can be started` });
    assert.deepEqual(runtime.orchestrator.workerStart(lead.id, { taskId: second, agent: 'Coder' }), {
      ok: false,
      reason: 'conflict',
      detail: '1 workers are already running in this run (limit 1); wait for one to report',
    });
    await waitFor('the worker to be ready', () => dispatchesOf(runId)[0]?.state === 'ready');
    const [dispatch] = dispatchesOf(runId);
    const coder = worker(dispatch.id);

    // A session reports only for its own dispatch, and only once
    assert.deepEqual(runtime.orchestrator.reportDone(other.id, { taskId, dispatchId: dispatch.id, outcome: 'succeeded', summary: 'not mine' }), {
      ok: false,
      reason: 'conflict',
      detail: 'only the worker a dispatch was given to can report for it',
    });
    assert.equal(runtime.orchestration.getDispatch(dispatch.id)?.state, 'ready');
    assert.equal(runtime.orchestrator.workerStop(other.id, { dispatchId: dispatch.id }).ok, false);
    assert.equal(runtime.orchestrator.workerRead(other.id, { dispatchId: dispatch.id }).ok, false);
    value(runtime.orchestrator.reportDone(coder.id, { taskId, dispatchId: dispatch.id, outcome: 'succeeded', summary: 'done' }));
    assert.deepEqual(runtime.orchestrator.reportDone(coder.id, { taskId, dispatchId: dispatch.id, outcome: 'failed', summary: 'again' }), {
      ok: false,
      reason: 'conflict',
      detail: 'this dispatch has already ended (succeeded); a dispatch is reported once',
    });
    assert.equal(runtime.orchestration.getTask(taskId)?.state, 'completed');

    // What a session is offered follows its place: a worker reports, and at the depth limit it coordinates nothing
    const names = (session: Session) => describeTools(runtime.tools, session.id).map((tool) => tool.name);
    assert.deepEqual(names(lead), [
      'run_create',
      'task_create',
      'worker_start',
      'worker_stop',
      'worker_read',
      'run_finish',
      'send',
      'reply',
      'inbox',
      'gate_create',
      'gate_resolve',
      'review_loop_start',
      'spec_signoff_start',
      'check_start',
      'roadmap_status',
      'roadmap_item',
      'milestone_save',
      'milestone_remove',
      'slice_save',
      'slice_remove',
      'slice_build',
      'try_again',
      'slice_mark',
      'product_run',
      'product_services',
      'product_backup',
      'tests_run',
      'git_status',
      'knowledge_status',
      'relay_health',
      'show_file',
      'write_report',
      'save_design',
      'consult',
      'ask_user',
      // (every agent can read its own chat back: what was said before it was started fresh)
      'chat_history',
      'propose_note',
      'propose_knowledge',
      'knowledge_get',
    ]);
    assert.deepEqual(names(coder), ['send', 'reply', 'inbox', 'gate_create', 'roadmap_status', 'roadmap_item', 'git_status', 'knowledge_status', 'relay_health', 'write_report', 'save_design', 'verdict', 'report_done', 'consult', 'ask', 'status', 'task_done', 'evidence_record', 'ask_user', 'chat_history', 'propose_note', 'propose_knowledge', 'knowledge_get']);
    assert.deepEqual(await callTool(runtime.tools, coder.id, 'run_create', { objective: 'x' }), { text: 'Refused: you have no tool named run_create.', isError: true });
    assert.equal(runtime.orchestrator.runCreate(coder.id, { objective: 'x' }).ok, false);
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'task_create', { runId, title: '' }), {
      text: 'Refused: the arguments are not valid (title: too_small; spec: invalid_type).',
      isError: true,
    });
    assert.deepEqual(describeTools(runtime.tools, 'no-such-session'), []);

    // Relay's own actions (the roadmap, the product, git) are the host's: without one the tools say so
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'slice_build', { slice: '.relay/milestones/M1/a.md' }), { text: 'Refused: Relay\'s roadmap and project tools are not available here', isError: true });
    // With one, a tool is the action behind the button, called with who asked; its answer is plain words
    const asked: unknown[] = [];
    const refuse = async () => ({ problem: 'not in this test' });
    runtime.relayActions = {
      // (the rest of Lead's own: refused here)
      ...(Object.fromEntries(['agents', 'saveAgent', 'removeAgents', 'resetAgent', 'saveTopic', 'writeTopicFile', 'mergeTopics', 'splitTopic', 'removeTopics', 'rules', 'releaseRecipe', 'chats', 'aiTools', 'setup', 'gitTidy', 'settleFailure', 'removeProject', 'moveSlice', 'runCommand'].map((name) => [name, refuse])) as unknown as NonNullable<typeof runtime.relayActions>),
      item: async (_who, input) => ({ problem: null, said: `Slice: ${input.slice}\nStands: Failed` }),
      mark: async (who, input) => (asked.push([who.agent, who.sessionId === lead.id, input]), { problem: null, said: 'Marked.' }),
      build: async () => ({ problem: 'its plan is the user\'s to agree first' }),
      saveMilestone: refuse,
      removeMilestone: refuse,
      saveSlice: refuse,
      removeSlice: refuse,
      tryAgain: refuse,
      product: refuse,
      services: async (_who, input) => ({ problem: null, said: `services: ${input.do}${input.name ? ` ${input.name}` : ''}` }),
      backups: async (_who, input) => ({ problem: null, said: `backups: ${input.do}` }),
      check: refuse,
      git: refuse,
      knowledge: refuse,
      health: refuse,
      show: refuse,
      saveRunRecipe: refuse,
      saveBuildRecipe: refuse,
      stopSlice: refuse,
      revertSlice: refuse,
      setSetting: refuse,
      askRestore: refuse,
      askRelease: refuse,
    };
    assert.deepEqual(await callTool(runtime.tools, coder.id, 'roadmap_item', { slice: 'a.md' }), { text: 'Slice: a.md\nStands: Failed', isError: false });
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'slice_mark', { slice: 'a.md', as: 'done', reason: 'its work is in main as 3f2a91c' }), { text: 'Marked.', isError: false });
    assert.deepEqual(asked, [['Lead', true, { slice: 'a.md', as: 'done', reason: 'its work is in main as 3f2a91c' }]]);
    // The product's services and the backups of the user's data, as Product has them
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'product_services', { do: 'log', name: 'db' }), { text: 'services: log db', isError: false });
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'product_backup', { do: 'now' }), { text: 'backups: now', isError: false });
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'slice_build', { slice: 'a.md' }), { text: 'Refused: its plan is the user\'s to agree first', isError: true });
    // An agent set to read only changes no files; the Lead in a chat with the user still keeps the roadmap through Relay
    // (the Lead plans and never edits: stage 2), while non-Lead read-only chats cannot mutate via roadmap or product tools
    const usual = runtime.tools.readOnly;
    world.inCharge = 'Lead';
    runtime.tools.readOnly = () => true;
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'slice_mark', { slice: 'a.md', as: 'done', reason: 'its work is in main as 3f2a91c' }), { text: 'Marked.', isError: false });
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'product_run', { do: 'status' }), { text: 'Refused: not in this test', isError: true });
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'roadmap_item', { slice: 'a.md' }), { text: 'Slice: a.md\nStands: Failed', isError: false });
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'product_services', { do: 'log', name: 'db' }), { text: 'services: log db', isError: false });
    assert.match((await callTool(runtime.tools, lead.id, 'product_services', { do: 'restart', services: ['db'] })).text, /^Refused: you are set to read only/);
    assert.match((await callTool(runtime.tools, lead.id, 'product_backup', { do: 'now' })).text, /^Refused: you are set to read only/);
    assert.deepEqual(await callTool(runtime.tools, lead.id, 'product_backup', { do: 'list' }), { text: 'backups: list', isError: false });
    assert.match((await callTool(runtime.tools, lead.id, 'relay_health', { dismiss: true })).text, /^Refused: you are set to read only/);
    const nonLead = await open('Critic');
    assert.match((await callTool(runtime.tools, nonLead.id, 'slice_mark', { slice: 'a.md', as: 'done', reason: 'its work is in main as 3f2a91c' })).text, /^Refused: you are set to read only/);
    runtime.tools.readOnly = usual;
    world.inCharge = undefined;
    assert.equal(asked.length, 2);
    // A reason is asked for, and an agent given a task by another cannot change the roadmap
    assert.match((await callTool(runtime.tools, lead.id, 'slice_mark', { slice: 'a.md', as: 'done', reason: 'ok' })).text, /^Refused: the arguments are not valid/);
    assert.deepEqual(await callTool(runtime.tools, coder.id, 'slice_mark', { slice: 'a.md', as: 'done', reason: 'its work is in main' }), { text: 'Refused: you have no tool named slice_mark.', isError: true });
  });

  test('outside a slice\'s build nothing is built by hand: a change is a slice; helpers only look and answer, in the chat\'s own folder', async () => {
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'look into it' })) as { runId: string };
    const told = /^Refused: here, a change to the project is a slice\. Write it with slice_save .* start it with slice_build/;
    assert.match((await callTool(runtime.tools, lead.id, 'review_loop_start', { title: 'Fix it', spec: 'fix it', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })).text, told);
    assert.match((await callTool(runtime.tools, lead.id, 'task_create', { runId, title: 'fix', spec: 'fix it', role: 'build' })).text, told);
    assert.match((await callTool(runtime.tools, lead.id, 'run_create', { objective: 'build it', specPath: '.relay/milestones/m/01-a.md' })).text, told);
    // A helper for research is given the task, to look and answer only, in the chat's own folder (no copy)
    const asked = await callTool(runtime.tools, lead.id, 'task_create', { runId, title: 'why', spec: 'find out why', role: 'other' });
    assert.equal(asked.isError, false, asked.text);
    const taskId = (JSON.parse(asked.text) as { taskId: string }).taskId;
    assert.deepEqual(runtime.orchestration.taskOptions(taskId), { lookOnly: true });
    // A mock-up asked for in a chat is kept in Relay's records, not the project; an agent that only looks may save one
    const looking = value(await runtime.sessions.open({ agentName: 'Critic', runnerKind: 'generic', cwd: world.dir, lookOnly: true }));
    const saved = await callTool(runtime.tools, looking.id, 'save_design', { feature: 'Settings page', files: [{ name: 'mockup.html', text: '<p>hi</p>' }, { name: 'spec.md', text: 'Spacing 8px.' }] });
    assert.equal(saved.isError, false, saved.text);
    const paths = (JSON.parse(saved.text) as { paths: string[] }).paths;
    assert.deepEqual(paths, ['mockup.html', 'spec.md'].map((name) => path.join(recordsRoot(world.dir), 'design', 'settings-page', name)));
    assert.equal(fs.readFileSync(paths[0], 'utf8'), '<p>hi</p>');
    // In charge of a slice's build, the same calls go through
    runtime.tools.buildsSlice = () => true;
    assert.equal((await callTool(runtime.tools, lead.id, 'task_create', { runId, title: 'fix', spec: 'fix it', role: 'build' })).isError, false);
  });

  test('pack text reaches a session at most once per content; a second dispatch to the same session carries none', async () => {
    world.packs = [{ name: 'chat', summary: 'How the chat is built; read before touching webview/app', text: 'PACK-TEXT-ALPHA', hash: 'h1' }];
    world.preamble = 'RULES';
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, { relay: { tool: 'knowledge_get', args: { pack: 'chat' } } }, { relay: { tool: 'knowledge_get', args: { pack: 'chat' } } }, report('succeeded')];
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead, 'first');
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the first report', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
    const coder = worker(dispatchesOf(runId)[0].id);
    await runtime.sessions.settled(coder.id);

    // The same session gets a second task
    const { taskId: second } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'second', spec: 'more' })) as { taskId: string };
    value(runtime.orchestrator.workerStart(lead.id, { taskId: second, agent: 'Coder', sessionId: coder.id }));
    await waitFor('the second report', () => runtime.orchestration.getTask(second)?.state === 'completed');
    await runtime.sessions.settled(coder.id);

    const [first, firstGets, , again, secondGets] = [said(coder)[0].split('knowledge_get: ')[0], ...said(coder)[0].split('knowledge_get: ').slice(1), ...said(coder)[1].split('knowledge_get: ')];
    // The first prompt carries the rules and the index line, never the pack's text
    assert.ok(first.includes('RULES') && first.includes('- chat: How the chat is built; read before touching webview/app'));
    assert.equal(first.includes('PACK-TEXT-ALPHA'), false);
    assert.match(firstGets, /^\{"pack":"chat","hash":"h1","text":"PACK-TEXT-ALPHA"\}/);
    // The second prompt carries neither rules, nor index, nor text; and the pack is not sent again
    assert.equal(/RULES|knowledge-index|PACK-TEXT-ALPHA/.test(again), false, again);
    assert.match(secondGets, /^\{"pack":"chat","hash":"h1","unchanged":true/);
    const texts = said(coder).join('\n').split('PACK-TEXT-ALPHA').length - 1;
    assert.equal(texts, 1);
    assert.equal(dispatchesOf(runId).filter((dispatch) => dispatch.sessionId === coder.id).length, 2);

    // New content is a new delivery; asking again on purpose is allowed
    world.packs = [{ ...world.packs[0], text: 'PACK-TEXT-BETA', hash: 'h2' }];
    assert.match((await callTool(runtime.tools, coder.id, 'knowledge_get', { pack: 'chat' })).text, /"hash":"h2","text":"PACK-TEXT-BETA"/);
    assert.match((await callTool(runtime.tools, coder.id, 'knowledge_get', { pack: 'chat', again: true })).text, /"text":"PACK-TEXT-BETA"/);
    assert.deepEqual(runtime.orchestration.listKnowledgeDeliveries(coder.id).map((delivery) => [delivery.packName, delivery.packHash]), [
      ['chat', 'h1'],
      ['chat', 'h2'],
    ]);
  });

  test('a worker whose question went up to the owner is told to hold, ends its turn, and is still on its task: it has not walked away', async () => {
    world.agents.Coder.onDispatch = [{ relay: { tool: 'ask', args: { question: 'The spec contradicts itself. Which way?' } } }];
    world.agents.Coder.onMail = [{ say: 'holding' }];
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead);
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the question', () => runtime.orchestration.inbox(lead.id).some((message) => message.type === 'question'));
    await runtime.orchestrator.quiet();
    const [question] = runtime.orchestration.inbox(lead.id);
    const [dispatch] = dispatchesOf(runId);
    // The agent in charge asks the owner, and tells the worker to hold until they answer
    value(runtime.orchestrator.askUser(lead.id, { question: 'The plan contradicts itself. Which way?', options: ['Edit the test', 'Stop'] }));
    value(runtime.orchestrator.reply(lead.id, { messageId: question.id, body: 'Hold as you are: I have asked the owner.' }));
    await waitFor('the worker to have read that', () => said(worker(dispatch.id)).some((text) => text === 'holding'));
    await runtime.sessions.settled(dispatch.sessionId as string);
    await runtime.orchestrator.quiet();
    assert.deepEqual([runtime.orchestration.getTask(taskId)?.state, runtime.orchestration.getDispatch(dispatch.id)?.state], ['dispatched', 'ready']);
    assert.equal(runtime.orchestration.inbox(lead.id).some((message) => message.type === 'escalation'), false, 'nobody is told it ended without reporting');
  });

  test('a worker asks, ends its turn, and is woken by the answer; a coordinator\'s gate goes to the user as a card', async () => {
    world.agents.Coder.onDispatch = [{ relay: { tool: 'ask', args: { question: 'Tabs or spaces?' } } }];
    world.agents.Coder.onMail = [{ say: 'got: $prompt' }, report('succeeded', 'used the answer')];
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead);
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the question', () => runtime.orchestration.inbox(lead.id).some((message) => message.type === 'question'));
    await runtime.orchestrator.quiet();
    const [question] = runtime.orchestration.inbox(lead.id);
    const [dispatch] = dispatchesOf(runId);
    await runtime.sessions.settled(dispatch.sessionId as string);
    await runtime.orchestrator.quiet();
    // Waiting on an answer is not "ended without reporting"
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => message.type), ['question']);
    assert.equal(runtime.journal.listTurns(dispatch.sessionId as string)[0].state, 'ended');
    // The coordinator was woken with the question
    assert.equal(runtime.journal.listTurns(lead.id).at(-1)?.source, 'mail');

    value(runtime.orchestrator.reply(lead.id, { messageId: question.id, body: 'Spaces.' }));
    await waitFor('the report', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
    assert.match(said(worker(dispatch.id)).at(-1) as string, /^got: \[Message from Lead\]\n\[answer\] Re: Question about: build it\n[\s\S]*\n\nSpaces\./);

    // A gate raised by the coordinator is the user's to answer, from a card
    const { taskId: gated } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'release', spec: 's' })) as { taskId: string };
    const { gateId } = value(runtime.orchestrator.gateCreate(lead.id, { taskId: gated, question: 'Release now?', options: ['yes', 'no'] })) as { gateId: string };
    await runtime.sessions.settled(lead.id);
    const card = runtime.journal.listItems(lead.id).find((item) => item.kind === 'question');
    assert.deepEqual([card?.payload.title, card?.payload.state, card?.payload.gateId, runtime.journal.getSession(lead.id)?.state, runtime.orchestration.getTask(gated)?.state], ['Release now?', 'open', gateId, 'needs_user', 'blocked']);
    assert.equal(runtime.sessions.answer(lead.id, card?.itemId as string, { optionId: 'maybe' }).ok, false);
    value(runtime.sessions.answer(lead.id, card?.itemId as string, { optionId: 'no' }));
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
    const gate = runtime.orchestration.getGate(gateId);
    assert.deepEqual([gate?.state, gate?.resolution, gate?.resolvedBy, runtime.orchestration.getTask(gated)?.state, runtime.journal.getSession(lead.id)?.state], ['resolved', 'no', 'user', 'ready', 'idle']);
    assert.match(String(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'user_message').at(-1)?.payload.text), /Decision: no$/);
  });

  test('what an agent suggests for knowledge is added at once, never asked about; only one that could not be written waits, to be settled once', async () => {
    world.packs = [{ name: 'ingest', summary: 'How files are read in', text: 'x', hash: 'h' }];
    const written: unknown[] = [];
    let fail = true;
    world.applyProposal = async (proposal) => (fail ? 'The disk is full.' : (written.push([proposal.kind, proposal.topic, proposal.title, proposal.text, proposal.agent]), null));
    runtime = await world.start();
    const coder = await open('Coder');
    const call = (tool: string, args: Record<string, unknown>) => callTool(runtime.tools, coder.id, tool, args);
    assert.match((await call('propose_note', { pack: 'ingest', note: 'Files over 2 MB are skipped on purpose.', why: 'It looked like a bug twice.' })).text, /Noted in the project's knowledge\. Carry on/);
    assert.match((await call('propose_knowledge', { title: 'Payments', covers: 'How card payments are taken and refunded' })).text, /Noted/);
    // A note needs a topic that exists
    assert.deepEqual(await call('propose_note', { pack: 'nope', note: 'Something worth knowing here.' }), { text: 'Refused: there is no pack named nope. Packs: ingest. To suggest a new one, use propose_knowledge.', isError: true });
    const waiting = value(await runtime.request('proposals.list', {}) as Outcome<{ id: string; kind: string; agent: string; topic: string | null; title: string | null; why: string | null }[]>);
    assert.deepEqual(waiting.map((proposal) => [proposal.kind, proposal.agent, proposal.topic, proposal.title, proposal.why]), [['note', 'Coder', 'ingest', null, 'It looked like a bug twice.'], ['topic', 'Coder', null, 'Payments', null]]);
    assert.deepEqual(written, []);
    // (those two could not be written, so they wait.) Accepting writes it; if writing fails it is still waiting and the user is told why
    assert.deepEqual(value(await runtime.request('proposals.resolve', { id: waiting[0].id, accept: true }) as Outcome<{ problem: string | null }>), { problem: 'The disk is full.' });
    fail = false;
    // (settling it is announced at once, so the list on screen drops it without waiting for other work)
    const heard: string[] = [];
    const off = runtime.onChange((event) => event.table === 'proposals' && heard.push(`${event.op} ${event.id}`));
    assert.deepEqual(value(await runtime.request('proposals.resolve', { id: waiting[0].id, accept: true }) as Outcome<{ problem: string | null }>), { problem: null });
    off();
    assert.deepEqual(heard, [`update ${waiting[0].id}`]);
    assert.deepEqual(written, [['note', 'ingest', null, 'Files over 2 MB are skipped on purpose.', 'Coder']]);
    // Rejecting writes nothing; neither can be settled twice
    assert.deepEqual(value(await runtime.request('proposals.resolve', { id: waiting[1].id, accept: false }) as Outcome<{ problem: string | null }>), { problem: null });
    assert.deepEqual(value(await runtime.request('proposals.resolve', { id: waiting[0].id, accept: true }) as Outcome<{ problem: string | null }>), { problem: 'That suggestion has already been dealt with.' });
    assert.deepEqual([written.length, value(await runtime.request('proposals.list', {}) as Outcome<unknown[]>).length], [1, 0]);
    // Written at once when it can be: nothing waits, and nothing is asked
    await call('propose_note', { pack: 'ingest', note: 'Empty files are read as no rows.' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([written.at(-1), value(await runtime.request('proposals.list', {}) as Outcome<unknown[]>).length], [['note', 'ingest', null, 'Empty files are read as no rows.', 'Coder'], 0]);
  });

  test('a worker starts its task with the knowledge that fits it, once; its card says what it was given and why', async () => {
    const asked: string[] = [];
    world.taskKnowledge = ({ session, taskText, role }) => {
      asked.push(`${session.agentName}/${role}/${taskText.includes('the spec')}`);
      return [
        { name: 'ingest', summary: 'How files are read in', hash: 'h1', reason: 'the task names a file it covers', tier: 'full', text: 'INGEST RULES', contents: 'ingest contents' },
        { name: 'ui', summary: 'The look', hash: 'h2', reason: 'its words match the task', tier: 'line', text: 'UI TEXT', contents: 'ui contents' },
      ];
    };
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done' } } }];
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead);
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the worker to read its task', () => dispatchesOf(runId).length === 1 && !!dispatchesOf(runId)[0].sessionId && said(worker(dispatchesOf(runId)[0].id)).length > 0);
    const coder = worker(dispatchesOf(runId)[0].id);
    await runtime.sessions.settled(coder.id);
    const first = said(coder)[0];
    assert.match(first, /the spec[\s\S]*\n\n<knowledge>\nRelay picked this project knowledge for your task\. Prefer it to what you remember\.\n\n## ingest \(the task names a file it covers\)\n\nINGEST RULES\n\nMay also be relevant\. Read one with knowledge_get only if you need it:\n- ui: The look \(its words match the task\)\n<\/knowledge>/);
    assert.equal(first.includes('UI TEXT'), false);
    assert.deepEqual(asked, ['Coder/build/true']);
    // Recorded against the chat, and said on its card
    assert.deepEqual(runtime.orchestration.listKnowledgeDeliveries(coder.id).map((entry) => [entry.packName, entry.packHash]), [['ingest', 'h1']]);
    const work = await runtime.request('session.work', { sessionId: lead.id });
    assert.deepEqual(work.ok && work.value.root.children[0].reasons, ['Knowledge: ingest (the task names a file it covers), ui (its words match the task)']);
    // A second task to the same chat carries none of what it already has
    const again = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'more', spec: 'the spec again', role: 'build' })) as { taskId: string };
    await runtime.orchestrator.quiet();
    await waitFor('the first task to be reported', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
    await runtime.sessions.settled(coder.id);
    value(runtime.orchestrator.workerStart(lead.id, { taskId: again.taskId, agent: 'Coder', sessionId: coder.id }));
    const before = said(coder).length;
    await waitFor('the second task to be read', () => said(coder).length > before);
    await runtime.sessions.settled(coder.id);
    const second = said(coder).slice(before).join('');
    assert.match(second, /the spec again/);
    assert.equal(second.includes('INGEST RULES'), false);
    assert.match(second, /- ui: The look/);
    await runtime.orchestrator.quiet();
  });

  test('an agent gives work only to the agents its file names; work Relay hands out is not held to that', async () => {
    world.agents.Lead.handoffs = ['Coder'];
    world.agents.Coder.handoffs = [];
    world.agents.Lead.maxRounds = 5;
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead);
    const refused = runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Critic' });
    assert.deepEqual([refused.ok, !refused.ok && refused.detail], [false, 'Lead may not give work to Critic. It may give work to: Coder.']);
    assert.deepEqual(dispatchesOf(runId), []);
    // A build, check and review names its agents too, and takes its number of tries from the agent
    const loop = runtime.reviewLoop.start(lead.id, { title: 't', spec: 's', builder: 'Coder', reviewers: [{ agent: 'Critic' }] });
    assert.deepEqual([loop.ok, !loop.ok && loop.detail], [false, 'Lead may not give work to Critic. It may give work to: Coder.']);
    assert.equal(runtime.orchestrator.triesFor(lead.id), 5);
    // What Relay itself hands out on the job's behalf goes through
    const run = runtime.orchestration.getRun(runId)!;
    assert.equal(runtime.orchestrator.startTask(run, { title: 'required review', spec: 's', role: 'review', agent: 'Critic' }).ok, true);
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    // An agent that gives work to nobody is told so
    const coder = await open('Coder');
    const own = runWithTask(coder);
    const none = runtime.orchestrator.workerStart(coder.id, { taskId: own.taskId, agent: 'Critic' });
    assert.match(String(!none.ok && none.detail), /^Coder may not give work to Critic\. It gives work to nobody/);
    await runtime.orchestrator.quiet();
  });

  test('an agent\'s own question is settled by a reply in the chat, by its card, or by dismissing it; a decision on a job is not', async () => {
    runtime = await world.start();
    const lead = await open('Lead');
    const { journal, sessions, orchestrator } = runtime;
    const stateOf = () => journal.getSession(lead.id)?.state;
    const card = (id: string) => journal.getItem(lead.id, id)?.payload;
    const ask = (question: string, options?: string[]) => (value(orchestrator.askUser(lead.id, { question, options })) as { questionId: string }).questionId;
    const turns = () => journal.listTurns(lead.id).length;
    const quiet = async () => {
      await orchestrator.quiet();
      await sessions.settled(lead.id);
    };

    // One question open, to answer in words: a typed message answers it. (A decision on a job is open beside it: that
    // is no question of the agent's own, and a message never settles it)
    const free = ask('Which port?');
    const { taskId } = runWithTask(lead);
    const { gateId } = value(orchestrator.gateCreate(lead.id, { taskId, question: 'Release now?', options: ['yes', 'no'] })) as { gateId: string };
    const gateCard = journal.listItems(lead.id).find((item) => item.payload.gateId === gateId)?.itemId as string;
    assert.equal(stateOf(), 'needs_user');
    const before = turns();
    value(sessions.send(lead.id, { source: 'user', text: 'Use 8080, and you choose the style.' }));
    await quiet();
    assert.deepEqual([card(free)?.state, card(free)?.answer, card(free)?.inChat], ['answered', 'Use 8080, and you choose the style.', true]);
    // (the message is the turn: no second "the user answered" message follows it)
    assert.equal(turns(), before + 1);
    // One question open, with choices: a typed message sets it aside (the agent reads the message itself)
    const choice = ask('Tabs or spaces?', ['tabs', 'spaces']);
    value(sessions.send(lead.id, { source: 'user', text: 'You choose the style.' }));
    await quiet();
    assert.deepEqual([card(choice)?.state, card(choice)?.inChat], ['cancelled', true]);
    assert.equal(turns(), before + 2);
    // Several open at once: one message settles none of them, where it used to answer the first with its words and
    // set every other aside (the owner, 2026-11-29). They are answered on their cards, and told together
    const [port, style] = [ask('Which port, then?'), ask('Tabs or spaces, then?', ['tabs', 'spaces'])];
    value(sessions.send(lead.id, { source: 'user', text: 'Hold on, why does the port matter?' }));
    await quiet();
    assert.deepEqual([card(port)?.state, card(style)?.state, card(port)?.inChat, card(style)?.inChat], ['open', 'open', undefined, undefined]);
    value(sessions.answer(lead.id, port, { text: '8080' }));
    await quiet();
    assert.equal(turns(), before + 3, 'one answered, one open: the agent is not told yet');
    value(sessions.answer(lead.id, style, { optionId: 'tabs' }));
    await quiet();
    assert.equal(turns(), before + 4);
    assert.match(String(journal.listItems(lead.id).filter((item) => item.kind === 'user_message').at(-1)?.payload.text), /^The user answered your 2 questions together:\n\n1\. "Which port, then\?"\nAnswer: 8080\n\n2\. "Tabs or spaces, then\?"\nAnswer: tabs$/);
    // The decision still waits on its own buttons, so the chat still says it is waiting
    assert.deepEqual([card(gateCard)?.state, stateOf(), runtime.orchestration.getGate(gateId)?.state], ['open', 'needs_user', 'open']);
    value(sessions.answer(lead.id, gateCard, { optionId: 'yes' }));
    await quiet();
    assert.equal(stateOf(), 'idle');

    // Dismissed from the card: nothing is sent to the agent
    const dropped = ask('Anything else?');
    assert.equal(stateOf(), 'needs_user');
    const quietTurns = turns();
    value(sessions.answer(lead.id, dropped, { cancel: true }));
    await quiet();
    assert.deepEqual([card(dropped)?.state, stateOf(), turns()], ['cancelled', 'idle', quietTurns]);

    // Typed into the card: the agent hears the answer as a new message
    const typed = ask('What name?');
    value(sessions.answer(lead.id, typed, { text: 'Relay' }));
    await quiet();
    assert.deepEqual([card(typed)?.state, card(typed)?.answer, stateOf()], ['answered', 'Relay', 'idle']);
    assert.match(String(journal.listItems(lead.id).filter((item) => item.kind === 'user_message').at(-1)?.payload.text), /The user answered "What name\?":\n\nRelay$/);
    // Mail from another agent answers nothing
    const kept = ask('Still there?');
    value(sessions.send(lead.id, { source: 'mail', text: 'fyi', from: 'Coder' }));
    await quiet();
    assert.deepEqual([card(kept)?.state, stateOf()], ['open', 'needs_user']);
  });

  test('mail starts a coordinator that was closed for sitting idle; one the user closed gets its mail on resume', async () => {
    runtime = await world.start();
    const retired = await open('Lead');
    const closed = await open('Lead');
    const a = runWithTask(retired);
    const b = runWithTask(closed);
    const makeWorker = async (parent: Session, taskId: string) => {
      const session = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir, parentSessionId: parent.id, dispatchId: 'set-below' }));
      const dispatch = value(runtime.orchestration.createDispatch({ taskId, agentName: 'Coder', sessionId: session.id }));
      runtime.orchestration.setTaskState(taskId, 'dispatched');
      runtime.orchestration.setDispatchState(dispatch.id, 'ready');
      return { session, dispatch };
    };
    const workerA = await makeWorker(retired, a.taskId);
    const workerB = await makeWorker(closed, b.taskId);
    world.time += 100_000;
    await runtime.sessions.close(closed.id);
    world.ticking = false;
    world.time += 100_000;
    assert.ok((await runtime.sessions.retireIdle(50_000)).includes(retired.id));
    world.ticking = true;

    value(runtime.orchestrator.reportDone(workerA.session.id, { taskId: a.taskId, dispatchId: workerA.dispatch.id, outcome: 'succeeded', summary: 'A done' }));
    value(runtime.orchestrator.reportDone(workerB.session.id, { taskId: b.taskId, dispatchId: workerB.dispatch.id, outcome: 'succeeded', summary: 'B done' }));
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(retired.id);
    assert.deepEqual([runtime.sessions.isLive(retired.id), runtime.journal.listTurns(retired.id).map((turn) => turn.source)], [true, ['mail']]);
    assert.deepEqual([runtime.sessions.isLive(closed.id), runtime.journal.listTurns(closed.id).length, runtime.orchestration.inbox(closed.id)[0].deliveredAt], [false, 0, null]);

    value(await runtime.sessions.resume(closed.id));
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(closed.id);
    assert.deepEqual(runtime.journal.listTurns(closed.id).map((turn) => [turn.source, turn.state]), [['mail', 'ended']]);
    assert.notEqual(runtime.orchestration.inbox(closed.id)[0].deliveredAt, null);
  });

  test('the MCP server process passes calls to the runtime for its session, and is recorded as that session\'s process', async () => {
    runtime = await world.start();
    const lead = await open('Lead');
    const { url, token } = runtime.toolEndpoint;
    const server = spawn(process.execPath, [path.join(__dirname, '..', '..', 'mcp', 'server.js')], { env: { ...process.env, RELAY_URL: url, RELAY_TOKEN: token, RELAY_CALLER: lead.id }, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = readline.createInterface({ input: server.stdout });
    const answers: any[] = [];
    lines.on('line', (line) => answers.push(JSON.parse(line)));
    const ask = async (id: number, method: string, params?: unknown) => {
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      await waitFor(`answer ${id}`, () => answers.some((answer) => answer.id === id));
      return answers.find((answer) => answer.id === id);
    };
    try {
      const hello = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      assert.deepEqual(hello.result, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'relay', version: '1' } });
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const listed = await ask(2, 'tools/list');
      assert.equal(listed.result.tools[0].name, 'run_create');
      assert.deepEqual(listed.result.tools[0].inputSchema.required, ['objective']);
      const called = await ask(3, 'tools/call', { name: 'run_create', arguments: { objective: 'from the MCP server' } });
      assert.equal(called.result.isError, false);
      const [run] = runtime.orchestration.listRuns();
      assert.deepEqual([run.objective, run.coordinatorSessionId], ['from the MCP server', lead.id]);
      assert.deepEqual(JSON.parse(called.result.content[0].text).runId, run.id);
      const refused = await ask(4, 'tools/call', { name: 'report_done', arguments: {} });
      assert.deepEqual(refused.result, { content: [{ type: 'text', text: 'Refused: you have no tool named report_done.' }], isError: true });
      assert.equal((await ask(5, 'resources/list')).error.code, -32601);

      await waitFor('the process record', () => runtime.orchestration.listProcesses({ sessionId: lead.id }).some((process) => process.pid === server.pid));
      // A caller without the secret gets nothing
      const stranger = await fetch(url, { method: 'POST', body: JSON.stringify({ token: 'wrong', caller: lead.id, method: 'list' }) });
      assert.equal(stranger.status, 401);
      // Closing the session closes its MCP server too
      await runtime.sessions.close(lead.id);
      await waitFor('the MCP server to exit', () => !alive(server.pid as number));
      assert.deepEqual(runtime.orchestration.listProcesses({ sessionId: lead.id }).map((process) => process.state), ['exited', 'exited']);
    } finally {
      server.kill('SIGKILL');
    }
  });
});
