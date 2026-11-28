import { composeServices } from '../product/ProductRuns';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Check, Review } from '../../shared/contracts/orchestration';
import { parseTestCounts, resolveProjectCheck, withCheckCommand } from '../checks/projectCheck';
import { callTool } from '../orchestration/tools';
import { inLane, type ReceiptData } from '../receipts/Receipts';
import { checkFoundIn, type Runtime } from '../Runtime';
import { couldNotStart } from '../checks/Checks';
import type { Outcome } from '../store/StoreCore';
import { ScriptedCommands, TestWorld } from '../testing/harness';
import { loopVerdict } from './verdict';
import type { Dashboard } from '../../shared/contracts/dashboard';
import { sliceLine, type SliceEvent, type SliceKnowledge, type SliceRecord, type SliceView } from '../../shared/contracts/slices';
import type { ProductView } from '../../shared/contracts/product';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });

suite('Review loop, checks and receipts', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Lead'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: repo }));
  const loopOf = (id: string) => runtime.orchestration.getLoop(id);
  const ended = (id: string) => waitFor(`loop ${id}`, () => loopOf(id)?.state !== 'running');
  const start = (lead: Session, more: Record<string, unknown> = {}) =>
    value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], ...more })) as { loopId: string; runId: string };
  /** Answers the consent card for the check command, once it is up. */
  const allowCheck = async (lead: Session, optionId = 'always') => {
    await waitFor('the consent card', () => runtime.journal.listItems(lead.id).some((item) => item.kind === 'question' && item.payload.state === 'open'));
    const card = runtime.journal.listItems(lead.id).find((item) => item.kind === 'question' && item.payload.state === 'open');
    value(runtime.sessions.answer(lead.id, card?.itemId as string, { optionId }));
  };
  const receiptOf = (loopId: string) => fs.readFileSync(loopOf(loopId)?.receiptPath as string, 'utf8');
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  const front = (text: string, key: string) => new RegExp(`^${key}: (.*)$`, 'm').exec(text)?.[1];
  const settle = async (lead: Session) => {
    await runtime.reviewLoop.quiet();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
  };

  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    // (as git names it: on macOS the temporary folder is reached through a link)
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    // Every build leaves a different a.txt; every review approves
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, { write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
  });
  teardown(() => world.shutdown());

  test('a loop builds, is checked by Relay, is reviewed and approved; the coordinator hears once, with a receipt', async () => {
    const commands = (world.commands = new ScriptedCommands([{ code: 0, tail: '  12 passing (3s)\n' }]));
    const routed: [string, boolean][] = [];
    world.routeFor = (agentName, need) => (routed.push([agentName, !!need.differFromSession && runtime.journal.getSession(need.differFromSession)?.agentName === 'Coder']), undefined);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { lanes: ['*.txt'], specPath: '.relay/milestones/v1/parser.md' });

    // Nothing a run reaches unattended opens a dialog: consent to run the check is a card, and the session needs the user
    await allowCheck(lead, 'always');
    assert.equal(commands.calls.length <= 1, true);
    await ended(loopId);
    await settle(lead);

    const loop = loopOf(loopId);
    assert.deepEqual([loop?.state, loop?.round, loop?.endedReason], ['approved', 1, null]);
    const worktree = runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string);
    // The check ran once, in the run's worktree, and is recorded with its counts and the tree it ran on
    assert.deepEqual(commands.calls, [{ cwd: worktree?.path, command: './run-checks' }]);
    const [check] = runtime.orchestration.listChecks(runId);
    assert.deepEqual([check.state, check.exitCode, check.passCount, check.failCount, /^[0-9a-f]{40}$/.test(check.treeStamp)], ['passed', 0, 12, 0, true]);
    assert.deepEqual(runtime.orchestration.listReviews(runId).map((review) => [review.reviewerAgent, review.shard, review.round, review.verdict, review.treeStamp === check.treeStamp, review.reason]), [
      ['Critic', '', 1, 'approved', true, 'named by the coordinator'],
    ]);
    // The builder was told not to run the full check itself
    const builder = runtime.journal.getSession(runtime.orchestration.listRunDispatches(runId)[0].sessionId as string) as Session;
    assert.match(String(runtime.journal.listItems(builder.id).find((item) => item.kind === 'assistant_message')?.payload.text), /Do not run the full project check yourself/);

    // One message to the coordinator, at the end; the steps in between did not wake it
    const mail = runtime.orchestration.inbox(lead.id);
    assert.deepEqual(mail.map((message) => [message.type, message.subject, message.payload?.verdict]), [['worker_done', 'Review loop approved: Add the parser', 'approved']]);
    assert.deepEqual(runtime.journal.listTurns(lead.id).map((turn) => turn.source), ['mail']);

    // The receipt is in the project's reports (not in the worktree), and reads like the store
    const receipt = receiptOf(loopId);
    assert.ok((loop?.receiptPath as string).startsWith(path.join(repo, '.relay', 'reports')));
    assert.deepEqual(
      ['kind', 'spec', 'run', 'check-passed', 'verdict', 'rounds', 'files', 'base-sha'].map((key) => front(receipt, key)),
      ['receipt', '.relay/milestones/v1/parser.md', runId, 'true', 'approved', '1', '[a.txt]', git('rev-parse', 'HEAD').trim()],
    );
    assert.match(receipt, /\| Critic \| all \| approved \| 1 \| yes \| named by the coordinator \|/);
    assert.match(receipt, /\| `\.\/run-checks` \| passed \| 0 \| 12 \| 0 \|/);
    assert.equal(mail[0].body.includes(loop?.receiptPath as string), true);
    // The reviewer's start was told who built the work, so it can be put on a different model family
    assert.deepEqual(routed, [['Lead', false], ['Coder', false], ['Critic', true]]);
    // The chat that asked has one card for the whole thing, and its story reads try by try
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'loop').map((item) => [item.itemId, item.payload.loopId, item.payload.title]), [[`loop:${loopId}`, loopId, 'Add the parser']]);
    const work = value(await runtime.request('session.work', { sessionId: lead.id }) as Outcome<{ loops: { loopId: string; state: string; tries: number; lines: { attempt: number; text: string }[]; dispatchIds: string[] }[]; root: { children: { agent: string; state: string; headline: string | null }[] } }>);
    const story = work.loops.find((entry) => entry.loopId === loopId);
    assert.deepEqual([story?.state, story?.tries, story?.lines], ['approved', 1, [{ attempt: 1, text: 'Coder built it · tests passed (12) · Critic approved' }]]);
    assert.deepEqual(story?.dispatchIds.sort(), runtime.orchestration.listRunDispatches(runId).map((dispatch) => dispatch.id).sort());
    assert.deepEqual(work.root.children.map((child) => [child.agent, child.state]).sort(), [['Coder', 'done'], ['Critic', 'done']]);
    // The standing answer holds for the next run of this project: no second card
    const second = start(lead);
    await ended(second.loopId);
    assert.equal(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question').length, 1);
    assert.equal(commands.calls.length, 2);

    // Each receipt lists only its own run's files, and never the other run's receipt
    const other = receiptOf(second.loopId);
    assert.notEqual(loopOf(second.loopId)?.receiptPath, loop?.receiptPath);
    assert.equal(front(other, 'files'), '[a.txt]');
    assert.equal(other.includes('receipt-parser'), false);
    assert.equal(fs.readFileSync(loop?.receiptPath as string, 'utf8'), receipt);
  });

  test('deleting a chat removes it, its helpers and its jobs\' records for good; the files and other chats are untouched', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '  3 passing\n' }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const other = await open('Lead');
    value(runtime.sessions.send(other.id, { source: 'user', text: 'say hi' }));
    const { loopId, runId } = start(lead);
    // Refused while anyone in it is working
    await waitFor('the builder to start', () => runtime.orchestration.listRunDispatches(runId).some((dispatch) => dispatch.state === 'ready'));
    const refused = await runtime.request('session.delete', { sessionId: lead.id });
    assert.equal(refused.ok, false);
    await ended(loopId);
    await settle(lead);
    await runtime.sessions.settled(other.id);
    const worktreeId = runtime.orchestration.getRun(runId)?.worktreeId as string;
    const helpers = runtime.journal.listSessions().filter((session) => session.parentSessionId === lead.id).map((session) => session.id);
    assert.equal(helpers.length, 2);

    const removed = await runtime.request('session.delete', { sessionId: lead.id });
    assert.deepEqual(removed.ok && removed.value.sessions.sort(), [lead.id, ...helpers].sort());
    assert.deepEqual(runtime.journal.listSessions().map((session) => session.id), [other.id]);
    assert.deepEqual([runtime.orchestration.getRun(runId), runtime.orchestration.getLoop(loopId), runtime.orchestration.listRuns().length, runtime.journal.listItems(lead.id).length], [undefined, undefined, 0, 0]);
    // The job's separate copy of the project is kept, without its job, and the project's files are as they were
    assert.deepEqual([runtime.worktrees?.get(worktreeId)?.state, runtime.worktrees?.get(worktreeId)?.runId], ['ready', null]);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
    // The other chat is whole, and the Dashboard still builds
    assert.equal(runtime.journal.listItems(other.id).length > 0, true);
    const dashboard = await runtime.request('dashboard.get', {});
    assert.equal(dashboard.ok && [...dashboard.value.now, ...dashboard.value.yourTurn, ...dashboard.value.recent].length, 1);
    assert.equal((await runtime.request('session.delete', { sessionId: lead.id })).ok, false);
  });

  test('how thoughtful the chat is set to be decides who reviews: nobody when quick, a second opinion when thoughtful', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '  3 passing\n' }, { code: 0, tail: '  3 passing\n' }]);
    world.permissions = 'auto';
    const second: [string, boolean][] = [];
    world.routeFor = (agentName, need) => (second.push([agentName, need.secondOpinion === true]), undefined);
    runtime = await world.start();
    const lead = await open();
    // Balanced is the default, and still needs a reviewer named
    assert.equal(runtime.reviewLoop.start(lead.id, { title: 't', spec: 's', builder: 'Coder', reviewers: [] }).ok, false);

    value(await runtime.request('session.setCareful', { sessionId: lead.id, level: 'fast' }) as Outcome<unknown>);
    const quick = start(lead);
    await ended(quick.loopId);
    await settle(lead);
    assert.deepEqual([loopOf(quick.loopId)?.state, loopOf(quick.loopId)?.endedReason, runtime.orchestration.listReviews(quick.runId).length], ['approved', 'not_reviewed', 0]);
    assert.deepEqual(runtime.orchestration.listRunDispatches(quick.runId).map((dispatch) => dispatch.agentName), ['Coder']);
    const mail = runtime.orchestration.inbox(lead.id).at(-1);
    assert.deepEqual([mail?.subject, mail?.body.split('\n')[0]], ['Review loop built and tested, not reviewed: Add the parser', 'Built and tested, not reviewed: this chat is set to quick.']);
    const story = await runtime.request('session.work', { sessionId: lead.id });
    assert.equal(story.ok && story.value.loops.find((entry) => entry.loopId === quick.loopId)?.lines[0].text, 'Coder built it · tests passed (3) · not reviewed (quick)');

    value(await runtime.request('session.setCareful', { sessionId: lead.id, level: 'thorough' }) as Outcome<unknown>);
    const careful = start(lead);
    await ended(careful.loopId);
    await settle(lead);
    assert.deepEqual(runtime.orchestration.listReviews(careful.runId).map((review) => [review.reviewerAgent, review.shard, review.verdict, review.reason]).sort(), [
      ['Critic', '', 'approved', 'named by the coordinator'],
      ['Critic', 'second opinion', 'approved', 'this chat is set to thoughtful: a second opinion from another model family'],
    ]);
    assert.equal(loopOf(careful.loopId)?.state, 'approved');
    // Two reviewer chats, and only the second was started as a second opinion
    assert.deepEqual(second.filter(([agent]) => agent === 'Critic').map(([, flag]) => flag).sort(), [false, true]);
  });

  test('a failing check goes back to the builder with its output; the next round passes and is approved on the new tree', async () => {
    world.commands = new ScriptedCommands([{ code: 1, tail: '  3 passing\n  2 failing\n\n  1) parser handles empty input\n' }, { code: 0, tail: '  5 passing\n' }]);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    // "Once" is for one check: the second round's check asks again
    await allowCheck(lead, 'once');
    await allowCheck(lead, 'once');
    await ended(loopId);
    await settle(lead);

    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.round], ['approved', 2]);
    assert.equal(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question' && item.payload.state === 'answered').length, 2);
    const checks = runtime.orchestration.listChecks(runId);
    assert.deepEqual(checks.map((check) => [check.state, check.exitCode, check.passCount, check.failCount]), [
      ['failed', 1, 3, 2],
      ['passed', 0, 5, 0],
    ]);
    assert.notEqual(checks[0].treeStamp, checks[1].treeStamp);
    // The fix went to the same builder session, with the end of the failing output
    const dispatches = runtime.orchestration.listRunDispatches(runId);
    assert.equal(dispatches[0].sessionId, dispatches[1].sessionId);
    const heard = runtime.journal.listItems(dispatches[0].sessionId as string).filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text));
    assert.match(heard[1], /The project check failed on what you left \(`\.\/run-checks`, exit code 1\)[\s\S]*parser handles empty input/);
    // Reviewed once, on the tree that passed
    assert.deepEqual(runtime.orchestration.listReviews(runId).map((review) => [review.round, review.verdict, review.treeStamp === checks[1].treeStamp]), [[2, 'approved', true]]);
    assert.equal(front(receiptOf(loopId), 'rounds'), '2');
    // "Once" was for that one check: nothing was remembered
    assert.deepEqual(runtime.consents.list(), []);
    // The job as a graph: each step follows the one before, and the failed tests send the work back
    const view = value(await runtime.request('job.view', { runId }) as Outcome<import('../../shared/contracts/jobView').JobView>);
    const name = (id: string) => { const node = view.nodes.find((candidate) => candidate.id === id); return `${node?.agent} ${node?.word}`; };
    assert.deepEqual(view.nodes.map((node) => [node.agent, node.word, node.tone, node.attempt]), [['Lead', 'In charge', 'working', 1], ['Coder', 'Built', 'done', 1], ['Tests', 'Failed (2)', 'failed', 1], ['Coder', 'Fixed', 'done', 2], ['Tests', 'Passed (5)', 'done', 2], ['Critic', 'Approved', 'done', 2]]);
    assert.deepEqual(view.edges.map((edge) => [name(edge.from), edge.kind, name(edge.to)]), [['Lead In charge', 'gave', 'Coder Built'], ['Coder Built', 'then', 'Tests Failed (2)'], ['Tests Failed (2)', 'back', 'Coder Fixed'], ['Coder Fixed', 'then', 'Tests Passed (5)'], ['Tests Passed (5)', 'then', 'Critic Approved']]);
    assert.deepEqual(view.timeline.map((line) => line.text), ['Lead took charge of the job', 'Lead gave "Add the parser" to Coder', 'Coder finished "Add the parser"', 'Tests failed: 2 failing', 'It went back to Coder to fix (try 2)', 'Coder finished "Add the parser: fix the failing check (round 2)"', 'Tests passed: 5 passing', 'Lead gave "Review: Add the parser (round 2)" to Critic', 'Critic approved it', '"Add the parser" was approved after 2 tries']);
    // Picking a node shows what it was asked and what the tests said
    assert.match(view.nodes[1].detail.task, /Write a\.txt/);
    assert.deepEqual(view.nodes[2].detail.tests, { command: './run-checks', passed: 3, failed: 2 });
  });

  test('a builder that leaves the tree unchanged between rounds stops the loop early, with a decision to make', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '1 passing' }]);
    // The builder writes the same thing every time; the reviewer never approves
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'always the same\n' } }, report()];
    world.agents.Critic.onDispatch = [report({ verdict: 'changes_needed', summary: 'Handle empty input.' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { maxRounds: 5 });
    await allowCheck(lead);
    await ended(loopId);
    await settle(lead);

    // Two builds and one review, not five rounds
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.round, loopOf(loopId)?.endedReason], ['changes_needed', 2, 'unchanged']);
    assert.deepEqual(runtime.orchestration.listTasks(runId).map((task) => task.role), ['build', 'review', 'build']);
    assert.equal(runtime.orchestration.listReviews(runId).length, 1);
    const [gate] = runtime.orchestration.listRunGates(runId);
    assert.deepEqual([gate.state, gate.options], ['open', ['Continue with more rounds', 'Stop here']]);
    assert.match(gate.question, /left the files exactly as they were/);
    const receipt = receiptOf(loopId);
    assert.deepEqual([front(receipt, 'verdict'), front(receipt, 'check-passed')], ['changes-needed', 'true']);
    assert.match(receipt, /\| Ended because \| unchanged \|/);
    assert.match(runtime.orchestration.inbox(lead.id)[0].body, new RegExp(`A decision is waiting: .* \\(gate ${gate.id}\\)`));
  });

  test('a check that fails every round ends the loop at the limit as changes needed, never as approved', async () => {
    world.commands = new ScriptedCommands([{ code: 2, tail: '1 failing' }]);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { maxRounds: 2 });
    await allowCheck(lead);
    await ended(loopId);
    await settle(lead);
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.round, loopOf(loopId)?.endedReason], ['changes_needed', 2, 'rounds']);
    assert.equal(runtime.orchestration.listReviews(runId).length, 0);
    const receipt = receiptOf(loopId);
    assert.deepEqual([front(receipt, 'verdict'), front(receipt, 'check-passed')], ['unreviewed', 'false']);
    assert.match(runtime.orchestration.inbox(lead.id)[0].subject, /^Review loop ended with changes needed/);
  });

  test('a refused check command is not run, and the loop stops with the reason', async () => {
    const commands = (world.commands = new ScriptedCommands([{ code: 0 }]));
    runtime = await world.start();
    const lead = await open();
    const { loopId } = start(lead);
    await waitFor('the consent card', () => runtime.journal.getSession(lead.id)?.state === 'needs_user');
    const card = runtime.journal.listItems(lead.id).find((item) => item.kind === 'question');
    assert.match(String(card?.payload.title), /^Relay wants to run this project's check command:\n\n\.\/run-checks\n\nin /);
    assert.deepEqual((card?.payload.options as { id: string }[]).map((option) => option.id), ['always', 'once', 'no']);
    assert.equal(commands.calls.length, 0);
    value(runtime.sessions.answer(lead.id, card?.itemId as string, { optionId: 'no' }));
    await ended(loopId);
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.endedReason, commands.calls.length], ['changes_needed', 'check_refused', 0]);
  });

  test('a read-only reviewer that changes files in the job\'s copy has them put back, and its verdict is not counted', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    world.settings = { Critic: { access: 'read' } };
    // First review: it edits a file and approves. Second review: it only looks, and approves.
    let reviews = 0;
    world.agents.Critic.onDispatch = [{ write: { path: 'a.txt', text: 'the reviewer was here\n' } }, report({ verdict: 'approved' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { maxRounds: 1 });
    await ended(loopId);
    await settle(lead);
    reviews = runtime.orchestration.listReviews(runId).length;
    const critic = runtime.journal.listSessions().find((session) => session.agentName === 'Critic') as Session;
    const worktree = runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string);
    // The file is as the builder left it, not as the reviewer changed it
    assert.match(fs.readFileSync(path.join(worktree?.path as string, 'a.txt'), 'utf8'), /^built by /);
    assert.deepEqual(runtime.journal.listItems(critic.id).filter((item) => item.kind === 'notice').map((item) => [item.payload.noticeKind, item.payload.files]), [['read_only_put_back', ['a.txt']]]);
    // Its "approved" does not stand, so the work is not approved on its say-so
    assert.deepEqual([reviews, runtime.orchestration.listReviews(runId)[0].verdict, loopOf(loopId)?.state], [1, 'failed', 'changes_needed']);
    assert.equal(world.warnings('session.read_only_broken').length, 1);
  });

  test('an approved slice has its acceptance items ruled on from the review itself, is committed on its branch, and only then gets its report', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '  4 passing\n' }, { code: 0, tail: '  4 passing\n' }]);
    world.permissions = 'auto';
    const asked: unknown[] = [];
    world.acceptance = {
      items: ({ specPath }) => (specPath.endsWith('parser.md') ? { spec: '120c#abcd1234', items: [{ n: 1, text: 'a.txt is written' }, { n: 2, text: 'There is a readme' }] } : undefined),
      rule: ({ reply, checkPassed, folder }) => {
        asked.push([checkPassed, path.basename(folder) !== 'ws']);
        const claim = (n: number) => new RegExp(`ACCEPTANCE ${n}: MET`).test(reply);
        return { spec: '120c#abcd1234', verifier: '', results: [1, 2].map((n) => ({ n, hash: `9c#0000000${n}`, status: claim(n) && checkPassed ? ('met' as const) : ('not-met' as const), reason: claim(n) ? undefined : 'claimed-not-met', evidence: claim(n) ? ['a.txt'] : [] })) };
      },
    };
    world.agents.Critic.onDispatch = [{ echoPrompt: true }, report({ verdict: 'approved', summary: 'ACCEPTANCE 1: MET (evidence: a.txt)\nACCEPTANCE 2: NOT MET' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { specPath: '.relay/milestones/v1/parser.md' });
    await ended(loopId);
    await settle(lead);
    // The reviewer was given the items by number with its review, and listed them there: nobody was asked a second time
    const tasks = runtime.orchestration.listTasks(runId).map((task) => task.title);
    assert.deepEqual(tasks.map((title) => title.split(':')[0]), ['Add the parser', 'Review']);
    const reviewer = runtime.journal.getSession(runtime.orchestration.listRunDispatches(runId).at(-1)?.sessionId as string) as Session;
    assert.match(String(runtime.journal.listItems(reviewer.id).filter((item) => item.kind === 'assistant_message').map((item) => item.payload.text).join('')), /An item that is not met means your verdict is "changes_needed"\.\n\nAcceptance items:\n1\. a\.txt is written\n2\. There is a readme/);
    // Builder and reviewer are pointed at the spec in the project itself, not at their own copy made from the last commit
    const builder = runtime.journal.getSession(runtime.orchestration.listRunDispatches(runId)[0].sessionId as string) as Session;
    const where = `The slice's spec, as it is now, is at ${path.join(repo, '.relay/milestones/v1/parser.md')}. Read it there`;
    for (const session of [builder, reviewer]) {
      assert.ok(runtime.journal.listItems(session.id).some((item) => String(item.payload.text ?? '').includes(where)), `${session.agentName} was told where the spec is`);
    }
    // Ruled against the job's folder, with the tests having passed on these files
    assert.deepEqual(asked, [[true, true]]);
    // Each check stands as it was ruled, by its id (its place in the list, when its plan gives it none)
    assert.deepEqual(runtime.sliceRecords.checks(repo, '.relay/milestones/v1/parser.md').map((check) => [check.checkId, check.status, check.ruledBy, check.spec]), [['c1', 'met', 'Critic', '120c#abcd1234'], ['c2', 'not-met', 'Critic', '120c#abcd1234']]);
    // The report carries the ruling, and names a commit that holds the work
    const receipt = receiptOf(loopId);
    assert.deepEqual(['acceptance-met', 'acceptance-total', 'acceptance-spec', 'verdict'].map((key) => front(receipt, key)), ['1', '2', '120c#abcd1234', 'approved']);
    assert.match(receipt, /## Acceptance items\n\n\| Item \| Hash \| Status \| Reason \| Evidence \| Verifier \|\n\| --- \| --- \| --- \| --- \| --- \| --- \|\n\| 1 \| `9c#00000001` \| met \| — \| `a\.txt` \| Critic \|\n\| 2 \| `9c#00000002` \| not-met \| claimed-not-met \| — \| Critic \|/);
    const worktree = runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree?.path, encoding: 'utf8' }).trim();
    assert.deepEqual([front(receipt, 'head-sha') === head, front(receipt, 'head-sha') !== front(receipt, 'base-sha'), execFileSync('git', ['status', '--porcelain'], { cwd: worktree?.path, encoding: 'utf8' })], [true, true, '']);
    // The agent in charge is told how the items came out, and which did not
    assert.match(runtime.orchestration.inbox(lead.id).at(-1)?.body ?? '', /Acceptance: 1 of 2 items met\. Not met or not shown: item 2 \(claimed-not-met\)/);
    // A build with no spec, or a spec with no items, is not held up by any of this
    const plain = start(lead);
    await ended(plain.loopId);
    assert.equal(front(receiptOf(plain.loopId), 'acceptance-total'), undefined);
    assert.equal(asked.length, 1);
  });

  test('every reviewer\'s answers on the checks count: what one could not check and another did is met, and says who ruled it', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '  4 passing\n' }, { code: 0, tail: '  4 passing\n' }]);
    world.permissions = 'auto';
    world.acceptance = {
      items: () => ({ spec: '120c#abcd1234', items: [{ n: 1, text: 'a.txt is written' }, { n: 2, text: 'In the browser: it shows' }, { n: 3, text: 'Nobody can tell' }] }),
      rule: ({ reply }) => ({ spec: '120c#abcd1234', verifier: '', results: [1, 2, 3].map((n) => (new RegExp(`ACCEPTANCE ${n}: MET`).test(reply) ? { n, hash: `9c#0000000${n}`, status: 'met' as const, evidence: ['a.txt'] } : { n, hash: `9c#0000000${n}`, status: 'unknown' as const, reason: 'no-claim', evidence: [] })) }),
    };
    // The first reviewer reads code and cannot open a browser; the second can
    world.agents.Critic.onDispatch = [report({ verdict: 'approved', summary: 'ACCEPTANCE 1: MET (evidence: a.txt)\nACCEPTANCE 2: UNKNOWN\nACCEPTANCE 3: UNKNOWN' })];
    world.agents.Looker = { onDispatch: [report({ verdict: 'approved', summary: 'ACCEPTANCE 2: MET (evidence: a.txt)\nACCEPTANCE 3: UNKNOWN' })] };
    runtime = await world.start();
    const lead = await open();
    const spec = '.relay/milestones/v1/parser.md';
    const { loopId, runId } = start(lead, { specPath: spec, reviewers: [{ agent: 'Critic' }, { agent: 'Looker' }] });
    await ended(loopId);
    await settle(lead);
    assert.equal(loopOf(loopId)?.state, 'approved');
    assert.deepEqual(runtime.sliceRecords.checks(repo, spec).map((check) => [check.checkId, check.status, check.ruledBy]), [['c1', 'met', 'Critic'], ['c2', 'met', 'Looker'], ['c3', 'unknown', 'Critic']]);
    // Nobody was asked a second time, and the receipt names each check's own reviewer
    assert.deepEqual(runtime.orchestration.listTasks(runId).map((task) => task.title.split(':')[0]), ['Add the parser', 'Review', 'Review']);
    assert.match(receiptOf(loopId), /\| 2 \| `9c#00000002` \| met \| — \| `a\.txt` \| Looker \|/);
  });

  test('each check of a slice is tracked on its own, by its id, from the first round of reviews; its builder ticks the plan\'s tasks as it goes', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 6 }, () => ({ code: 0, tail: '  4 passing\n' })));
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/parser.md';
    world.acceptance = {
      items: () => ({ spec: 'plan-1', items: [{ n: 1, text: 'a.txt is written', id: 'file-written', proof: 'tests' }, { n: 2, text: 'There is a readme', id: 'c2' }] }),
      tasks: () => ['Write the parser', 'Write its tests'],
      rule: ({ reply }) => ({ spec: 'plan-1', verifier: '', results: [1, 2].map((n) => (new RegExp(`ACCEPTANCE ${n}: MET`).test(reply) ? { n, hash: `h${n}`, status: 'met' as const, evidence: ['a.txt'] } : { n, hash: `h${n}`, status: 'not-met' as const, reason: 'claimed-not-met', evidence: [] })) }),
    };
    // The builder ticks task 1, and a task the plan does not have; the reviewer finds one check met and one not
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, { relay: { tool: 'task_done', args: { task: 1 } } }, { relay: { tool: 'task_done', args: { task: 9 } } }, { write: { path: 'a.txt', text: 'built by $dispatch\n' } }, { relay: { tool: 'evidence_record', args: { check: 1, result: 'passed', what: 'Ran the parser on a.txt and it wrote the file.', files: ['a.txt'] } } }, { relay: { tool: 'evidence_record', args: { check: 7, result: 'passed', what: 'A check the plan does not have.' } } }, report({ files: ['a.txt'] })];
    world.agents.Critic.onDispatch = [{ echoPrompt: true }, report({ verdict: 'changes_needed', summary: 'ACCEPTANCE 1: MET (evidence: a.txt)\nACCEPTANCE 2: NOT MET' })];
    runtime = await world.start();
    const lead = await open();
    const standing = () => runtime.sliceRecords.checks(repo, spec).map((check) => [check.checkId, check.n, check.status, check.reason]);
    const { loopId, runId } = start(lead, { specPath: spec, maxRounds: 2 });
    // After the first round, while it is still being worked on: each check stands on its own, by its id
    await waitFor('the first ruling', () => standing().length === 2);
    assert.deepEqual(standing(), [['file-written', 1, 'met', null], ['c2', 2, 'not-met', 'claimed-not-met']]);
    await ended(loopId);
    await waitFor('the slice to fail', () => runtime.sliceRecords.get(repo, spec)?.state === 'failed');
    assert.deepEqual(value((await runtime.request('slice.checks', { project: repo, specPath: spec })) as Outcome<{ checkId: string; evidence: string[] }[]>).map((check) => [check.checkId, check.evidence]), [['file-written', ['a.txt']], ['c2', []]]);
    // The builder was given the plan's tasks by number; the task it ticked is kept, the one the plan lacks was refused
    const sessions = runtime.orchestration.listRunDispatches(runId).map((dispatch) => dispatch.sessionId as string);
    const told = (agent: string) => sessions.filter((id) => runtime.journal.getSession(id)?.agentName === agent).flatMap((id) => runtime.journal.listItems(id)).map((item) => String(item.payload.text ?? '')).join('\n');
    assert.match(told('Coder'), /The plan lists these tasks:\n1\. Write the parser\n2\. Write its tests\n\nAs you finish each one, call task_done with its number\./);
    assert.deepEqual(value((await runtime.request('slice.tasksDone', { project: repo, specPath: spec })) as Outcome<number[]>), [1]);
    // The reviewer was given each check with the kind of proof it asks for
    assert.match(told('Critic'), /Acceptance items:\n1\. a\.txt is written \(proof: tests\)\n2\. There is a readme\n\nAn item marked "proof: tests" is met only when a test covers it/);
    // Evidence: Relay's own runs of the tests for the slice as a whole, what the reviewer ruled of each check, and what the builder showed
    const { evidence, revisions } = value((await runtime.request('slice.evidence', { project: repo, specPath: spec })) as Outcome<{ evidence: { checkId: string | null; kind: string; result: string; by: string; text: string; files: string[]; stamp: string | null; current: boolean }[]; revisions: unknown[] }>);
    const of = (kind: string) => evidence.filter((entry) => entry.kind === kind);
    assert.equal(of('tests').length >= 1 && of('tests').every((entry) => entry.checkId === null && entry.by === 'Relay' && entry.result === 'passed' && /^\.\/run-checks: /.test(entry.text) && !!entry.stamp), true);
    assert.deepEqual(of('review').slice(0, 2).map((entry) => [entry.checkId, entry.result, entry.text, entry.files, entry.by]), [['file-written', 'passed', '', ['a.txt'], 'Critic'], ['c2', 'failed', 'claimed-not-met', [], 'Critic']]);
    assert.deepEqual(of('shown').slice(0, 1).map((entry) => [entry.checkId, entry.result, entry.text, entry.files, entry.by]), [['file-written', 'passed', 'Ran the parser on a.txt and it wrote the file.', ['a.txt'], 'Coder']]);
    assert.equal(of('shown').every((entry) => entry.checkId === 'file-written'), true, 'evidence for a check the plan does not have was refused');
    // (never approved, so nothing was put up: no revision)
    assert.deepEqual(revisions, []);
    // Its receipt says how its checks came out
    const receiptFile = path.join(repo, '.relay', 'reports', 'slice-parser.md');
    await waitFor('its receipt', () => fs.existsSync(receiptFile));
    assert.match(fs.readFileSync(receiptFile, 'utf8'), /^Asked:     \.relay\/milestones\/v1\/parser\.md \(2 checks\)\nChecks:    1 of 2 met\nEvidence:  \d+ recorded, \d+ on the code as it ended\nRevision:  none: its build was never approved$/m);
    // An agent that is not working on a slice has no plan to tick
    assert.equal(runtime.orchestrator.runOfWorker(lead.id), undefined);
    // Built again: what was ruled of other code, and the ticks, are gone
    start(lead, { specPath: spec });
    assert.deepEqual([standing(), runtime.sliceRecords.tasksDone(repo, spec)], [[], []]);
  });

  test('what a job writes under .relay/ (a plan, knowledge) goes to the project\'s own .relay/ by itself, kept committed there: it is never asked about, no tests run for it, and the job with nothing else is closed', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    world.agents.Coder.onDispatch = [{ write: { path: '.relay/milestones/v2/01-tape.md', text: '# Tape\n\n## Acceptance\n\n- [ ] It keeps a tape\n' } }, report({ files: ['.relay/milestones/v2/01-tape.md'] })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    await waitFor('the plan to be in the project', () => fs.existsSync(path.join(repo, '.relay/milestones/v2/01-tape.md')) && !runtime.holdsWork(runId), 20000);
    for (let tries = 0; tries < 40 && git('status', '--porcelain', '--', '.relay/milestones').trim(); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await runtime.keepRelayFolder();
    }
    assert.equal(git('status', '--porcelain', '--', '.relay/milestones').trim(), '', 'committed, not left as a change of the user\'s');
    await waitFor('it to be recorded as added', () => runtime.orchestration.landedAt(runId) !== null);
    // (only the build's own test run: adding plan files needs none)
    assert.equal((world.commands as ScriptedCommands).calls.length, 1);
    assert.equal(world.events('question.asked').length, 0);
  });

  test('a reviewer that approved without listing the acceptance items is asked for them once, in the chat it reviewed in', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '  4 passing\n' }]);
    world.permissions = 'auto';
    // (the stand-in reviewer cannot tell one task from another, so it says back whatever it is asked: its
    // review is asked without the items here, so it lists none; asked for them afterwards, it does)
    let calls = 0;
    world.acceptance = {
      // (the plan's checks are read twice before the review is asked: for the builder's own list, then for the review)
      items: () => (++calls <= 2 ? undefined : { spec: '120c#abcd1234', items: [{ n: 1, text: 'a.txt is written' }] }),
      rule: ({ reply }) => ({ spec: '120c#abcd1234', verifier: '', results: [{ n: 1, hash: '9c#00000001', status: /ACCEPTANCE 1: MET/.test(reply) ? ('met' as const) : ('unknown' as const), evidence: ['a.txt'] }] }),
    };
    world.agents.Critic.onDispatch = [report({ verdict: 'approved', summary: '$prompt' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { specPath: '.relay/milestones/v1/parser.md' });
    await ended(loopId);
    await settle(lead);
    const dispatches = runtime.orchestration.listRunDispatches(runId);
    assert.deepEqual(runtime.orchestration.listTasks(runId).map((task) => task.title.split(':')[0]), ['Add the parser', 'Review', 'Check the acceptance items']);
    // The same reviewer, in the same chat: it already has the work in front of it
    assert.deepEqual([dispatches[1].agentName, dispatches[2].agentName, dispatches[1].sessionId === dispatches[2].sessionId], ['Critic', 'Critic', true]);
    assert.deepEqual(['acceptance-met', 'acceptance-total'].map((key) => front(receiptOf(loopId), key)), ['1', '1']);
    assert.equal(runtime.orchestration.listReviews(runId).length, 1);
  });

  test('after a build is approved, the knowledge it made out of date is updated in the same job, by an agent held to the knowledge folder', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    const seen: unknown[] = [];
    const done: unknown[] = [];
    let mode: 'automatic' | 'ask' | 'off' = 'automatic';
    world.upkeepHost = {
      afterJob: async ({ folder, changed, renames }) => {
        seen.push([path.basename(folder) !== 'ws', changed, renames]);
        return { mode, fixed: [], tasks: [{ topic: 'ingest', kind: 'quick', agent: 'Docs', title: 'Knowledge: quick check of Ingest', spec: 'Check the topic.', dir: '.relay/knowledge', route: { runner: 'Tool', runnerKind: 'generic', why: 'A quick knowledge check runs on a fast model.', tag: 'quick knowledge check' } }] };
      },
      finished: async ({ task, result }) => void done.push([task.topic, task.kind, result]),
      resultOf: (reply) => (/RESULT: updated/.test(reply) ? 'updated' : /RESULT: needs deep research/.test(reply) ? 'needs_deep' : undefined),
    };
    // The upkeep agent edits the topic, and also a file it has no business touching
    world.agents.Docs = { onDispatch: [{ write: { path: '.relay/knowledge/ingest/overview.md', text: 'now true\n' } }, { write: { path: 'a.txt', text: 'the librarian was here\n' } }, report({ summary: 'Corrected.\nRESULT: updated' })] };
    // (an agent that otherwise only looks, as Researcher does: upkeep is the one job it may change files for)
    world.settings.Docs = { access: 'read' };
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    await runtime.upkeep.quiet();
    await settle(lead);
    const worktree = runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string);
    const inJob = (file: string) => fs.readFileSync(path.join(worktree?.path as string, file), 'utf8');
    // It ran in the job's own folder and was told what the job changed; its knowledge edit went to the project's own
    // .relay/, the one place knowledge is kept, and is not part of the job's work
    assert.deepEqual(seen, [[true, ['a.txt'], []]]);
    assert.equal(fs.readFileSync(path.join(repo, '.relay/knowledge/ingest/overview.md'), 'utf8'), 'now true\n');
    assert.equal(fs.existsSync(path.join(worktree?.path as string, '.relay/knowledge/ingest/overview.md')), false);
    // What it changed outside the knowledge folder was put back, and its chat says so
    assert.match(inJob('a.txt'), /^built by /);
    const docs = runtime.journal.listSessions().find((session) => session.agentName === 'Docs') as Session;
    assert.deepEqual(runtime.journal.listItems(docs.id).filter((item) => item.payload.noticeKind === 'knowledge_outside').map((item) => item.payload.text), ['This task may only change knowledge files. It also changed a.txt; Relay put that file back.']);
    assert.deepEqual(done, [['ingest', 'quick', 'updated']]);
    // Writing the topic is its job, not a read-only agent breaking its rule
    assert.equal(runtime.journal.listItems(docs.id).some((item) => item.payload.noticeKind === 'read_only_broken' || item.payload.readOnlyBroken), false);
    assert.equal(world.warnings('session.read_only_broken').length, 0);
    // It ran on what the task asked for, and says why
    assert.equal((docs.runner?.route as { tag: string }).tag, 'quick knowledge check');
    // The project's code is untouched until the job is added
    assert.doesNotMatch(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), /built by|librarian/);

    // Set to ask: nothing starts until the card is answered
    mode = 'ask';
    const second = start(lead);
    await ended(second.loopId);
    await runtime.upkeep.quiet();
    await settle(lead);
    const card = runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question' && item.payload.upkeep).at(-1);
    assert.deepEqual([card?.payload.title, card?.payload.state, done.length], ['This job changed things that 1 knowledge topic describes (ingest). Update it?', 'open', 1]);
    value(runtime.sessions.answer(lead.id, card?.itemId as string, { optionId: 'update' }));
    await waitFor('the update to run', () => done.length === 2);
    await runtime.upkeep.quiet();
    // Off: reported by the host elsewhere, nothing started here
    mode = 'off';
    const third = start(lead);
    await ended(third.loopId);
    await runtime.upkeep.quiet();
    assert.equal(done.length, 2);
  });

  test('a knowledge check started by itself works in the user\'s folder: a read-only agent may write the topic, and another file that changed meanwhile is named, not put back', async () => {
    const done: unknown[] = [];
    world.upkeepHost = {
      afterJob: async () => ({ mode: 'off', fixed: [], tasks: [] }),
      finished: async ({ task, result }) => void done.push([task.topic, result]),
      resultOf: (reply) => (/RESULT: updated/.test(reply) ? 'updated' : undefined),
    };
    world.agents.Docs = {};
    world.settings.Docs = { access: 'read' };
    runtime = await world.start();
    // The agent writes the topic, and a.txt changes while it works (by it, or by the user: Relay cannot tell)
    const spec = JSON.stringify({ steps: [{ write: { path: '.relay/knowledge/ingest/overview.md', text: 'now true\n' } }, { write: { path: 'a.txt', text: 'changed meanwhile\n' } }, { say: 'Corrected.\nRESULT: updated' }] });
    const answer = await runtime.request('knowledge.upkeep', { cwd: repo, task: { topic: 'ingest', kind: 'quick', agent: 'Docs', title: 'Knowledge: quick check of Ingest', spec, dir: '.relay/knowledge' } });
    assert.equal(answer.ok, true);
    await waitFor('the check to end', () => done.length === 1);
    await runtime.upkeep.quiet();
    const docs = runtime.journal.listSessions().find((session) => session.agentName === 'Docs') as Session;
    assert.deepEqual(done, [['ingest', 'updated']]);
    assert.equal(read('.relay/knowledge/ingest/overview.md'), 'now true\n');
    // Not put back: it may be the user's own edit. Its chat names it, and it can be undone there
    assert.equal(read('a.txt'), 'changed meanwhile\n');
    assert.deepEqual(runtime.journal.listItems(docs.id).filter((item) => item.payload.noticeKind === 'knowledge_outside').map((item) => item.payload.text), [
      'This task may only change knowledge files. While it worked, a.txt also changed. Relay cannot tell whether it or you changed it, so it is left as it is; undo it from this chat\'s changes if the task did it.',
    ]);
    // What it wrote in the topic is committed by Relay, on its own: it is not left as a change of the user's
    assert.equal(git('status', '--porcelain', '--', '.relay/knowledge').trim(), '');
    assert.equal(git('log', '--format=%s', '-1').trim(), "Relay: keep the project's plans and knowledge");
    assert.equal(git('status', '--porcelain', '--', 'a.txt').trim(), 'M a.txt');
    // And writing the topic is not a read-only agent breaking its rule
    assert.equal(docs.runner?.mayChange, true);
    assert.equal(world.warnings('session.read_only_broken').length, 0);
  });

  test('a slice has one record, and one path: building, checking, reviewing, merging, done. Approved work is merged by the engine itself, and done means merged', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/parser.md';
    runtime = await world.start();
    const lead = await open();
    const seen: string[] = [];
    runtime.onChange((event) => {
      const state = event.table === 'slices' ? runtime.sliceRecords.get(repo, spec)?.state : undefined;
      if (state && seen.at(-1) !== state) {
        seen.push(state);
      }
    });
    const { loopId, runId } = start(lead, { specPath: spec });
    await ended(loopId);
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    // It went down the one path, and nothing but the engine asked for the merge (a test run that is over at once is not seen as a state of its own, but is in its history)
    assert.deepEqual(seen.filter((state) => state !== 'checking'), ['building', 'reviewing', 'merging', 'done']);
    assert.deepEqual(runtime.sliceRecords.history(repo, spec).map((event) => event.state), ['building', 'checking', 'reviewing', 'merging', 'done']);
    const record = runtime.sliceRecords.get(repo, spec) as SliceRecord;
    assert.equal(record.runId, runId);
    assert.equal(record.mergedInto, 'main');
    assert.match(record.mergeCommit ?? '', /^[0-9a-f]{7,}$/);
    assert.match(git('log', '--format=%h %s', '-6'), new RegExp(`^${record.mergeCommit} Add the parser$`, 'm'));
    // It ends with one line in its chat, and one receipt in a fixed form, committed by Relay
    const receiptFile = path.join(repo, '.relay', 'reports', 'slice-parser.md');
    await waitFor('its receipt', () => fs.existsSync(receiptFile) && git('status', '--porcelain', '--', '.relay/reports/slice-parser.md').trim() === '' && git('log', '--format=%s', '-3').includes("Relay: keep the project's plans and knowledge"), 20000);
    const said = runtime.journal.listItems(lead.id).filter((item) => item.payload.noticeKind === 'slice_result');
    assert.deepEqual(said.map((item) => [item.payload.state, item.payload.title, item.payload.text]), [['done', 'parser', `Done. Merged into main as ${record.mergeCommit}.`]]);
    assert.match(
      fs.readFileSync(receiptFile, 'utf8'),
      new RegExp(
        [
          '^# parser',
          '',
          '```',
          `Result:    Done, merged into main as ${record.mergeCommit} on \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d`,
          'Asked:     \\.relay/milestones/v1/parser\\.md',
          'Checks:    none written',
          'Evidence:  1 recorded, 1 on the code as it ended',
          'Revision:  R1 at [0-9a-f]{7,}',
          'Changed:   1 file \\(\\+1 −1\\)',
          'Tests:     \\./run-checks passed',
          'Review:    Critic approved',
          'Tries:     1 of 3',
          '```',
          '$',
        ].join('\n'),
      ),
    );
    assert.match(read('a.txt'), /^built by /);
    assert.equal(sliceLine(runtime.sliceRecords.view(record)), `Done · merged into main as ${record.mergeCommit}`);
    assert.equal(runtime.holdsWork(runId), false);
    // The Plan is given the same record
    const listed = value((await runtime.request('slices.list', { project: repo })) as Outcome<SliceView[]>);
    assert.deepEqual(listed.map((slice) => [slice.specPath, slice.state, slice.retry]), [[spec, 'done', null]]);
    // Its build was approved once: one revision, at the commit its work was at; Relay's test run is evidence on that code
    const kept = value((await runtime.request('slice.evidence', { project: repo, specPath: spec })) as Outcome<{ evidence: { kind: string; current: boolean; result: string }[]; revisions: { n: number; commit: string | null; current: boolean }[] }>);
    assert.deepEqual(kept.revisions.map((revision) => [revision.n, /^[0-9a-f]{7,}$/.test(revision.commit ?? ''), revision.current]), [[1, true, true]]);
    assert.deepEqual(kept.evidence.map((entry) => [entry.kind, entry.result, entry.current]), [['tests', 'passed', true]]);
    // Its history: each move once, in order, ending with what it was merged into
    const history = value((await runtime.request('slice.history', { project: repo, specPath: spec })) as Outcome<SliceEvent[]>);
    const moves = history.map((event) => event.state);
    assert.deepEqual([moves[0], moves.at(-1), new Set(moves).size === moves.length, history.every((event) => event.kind === 'state')], ['building', 'done', true, true]);
    assert.equal(history.at(-1)?.text, `merged into main as ${record.mergeCommit}`);
    assert.deepEqual(value((await runtime.request('slice.history', { project: repo, specPath: 'no/such.md' })) as Outcome<SliceEvent[]>), []);
  });

  test('a slice is built once at a time, whichever chat asks: a second build of one under way is refused, and says where the first is', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 6 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/parser.md';
    runtime = await world.start();
    const first = await open();
    const other = await open();
    const { loopId, runId } = start(first, { specPath: spec });
    // Another chat (the one that planned it, say) asks for the same slice while it is being built
    const again = runtime.reviewLoop.start(other.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec });
    assert.deepEqual(again, { ok: false, reason: 'conflict', detail: `this slice is already being built (run ${runId}), started from the Roadmap or another chat. Do not build it again: wait for that build, which reports in its own chat` });
    assert.equal(runtime.orchestration.listRuns().filter((run) => run.specPath === spec).length, 1, 'no second job, and so no second copy of the project');
    // A different slice is not held up by it
    const elsewhere = start(other, { title: 'Notes', builder: 'Coder', specPath: '.relay/milestones/v1/other.md' });
    await ended(loopId);
    await ended(elsewhere.loopId);
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    // Done: it may be built again when asked
    const rebuilt = runtime.reviewLoop.start(other.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec });
    assert.equal(rebuilt.ok, true);
    // (left to finish, so nothing is still at work in the folder when the test is cleared away)
    // It is a follow-up to what is already merged, and says so in its line and its history
    const followUp = runtime.sliceRecords.view(runtime.sliceRecords.get(repo, spec) as SliceRecord);
    assert.match(sliceLine(followUp), /^(Build|Test|Code Review|Merging) · (.+ · )?a follow-up after it was merged as [0-9a-f]{7,}$/);
    assert.equal(runtime.sliceRecords.history(repo, spec).at(-1)?.text.startsWith('a follow-up after it was merged: Add the parser') || runtime.sliceRecords.history(repo, spec).some((entry) => entry.text === 'a follow-up after it was merged: Add the parser'), true);
    await ended((value(rebuilt) as { loopId: string }).loopId);
    await settle(other);
  });

  test('a slice that fails says why in one line; Retry merges approved work again, or says it must be built again', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    world.agents.Second = { onDispatch: [{ write: { path: 'b.txt', text: 'from the job\n' } }, report({ files: ['b.txt'] })] };
    runtime = await world.start();
    const lead = await open();
    // Approved, but a file of the user's own is in the way of merging it
    fs.writeFileSync(path.join(repo, 'b.txt'), 'the user\'s own\n');
    const merge = '.relay/milestones/v1/b.md';
    const first = start(lead, { title: 'Add b', builder: 'Second', specPath: merge });
    await ended(first.loopId);
    await waitFor('the slice to fail', () => runtime.sliceRecords.get(repo, merge)?.state === 'failed');
    const failed = runtime.sliceRecords.view(runtime.sliceRecords.get(repo, merge) as SliceRecord);
    assert.deepEqual([sliceLine(failed), failed.retry], ['Failed · commit first: your uncommitted changes to b.txt are in the way', 'merge']);
    assert.equal(read('b.txt'), 'the user\'s own\n');
    // Out of the way: Retry merges the same approved work, with nothing built again
    fs.rmSync(path.join(repo, 'b.txt'));
    assert.deepEqual(value((await runtime.request('slice.retry', { project: repo, specPath: merge })) as Outcome<{ did: string | null }>), { did: 'merge' });
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, merge)?.state === 'done');
    assert.equal(read('b.txt'), 'from the job\n');
    assert.equal(runtime.orchestration.listLoops(first.runId).length, 1);
    // Its history says it failed, why, that it was retried, and that it was then merged
    const told = runtime.sliceRecords.history(repo, merge).map((event) => [event.kind, event.state, event.text]);
    const at = told.findIndex(([, state]) => state === 'failed');
    assert.deepEqual(told.slice(at, at + 2), [['state', 'failed', 'commit first: your uncommitted changes to b.txt are in the way'], ['retry', null, 'merging it was tried again']]);
    assert.equal(told.at(-1)?.[1], 'done');

    // The reviewers never approve: failed, with the tries, and Retry means building it again
    world.agents.Critic.onDispatch = [report({ verdict: 'changes_needed', findings: [{ text: 'not yet' }] })];
    const build = '.relay/milestones/v1/parser.md';
    const second = start(lead, { specPath: build, maxRounds: 2 });
    await ended(second.loopId);
    await waitFor('the slice to fail', () => runtime.sliceRecords.get(repo, build)?.state === 'failed');
    const stuck = runtime.sliceRecords.view(runtime.sliceRecords.get(repo, build) as SliceRecord);
    assert.deepEqual([sliceLine(stuck), stuck.retry], ['Failed · the reviewers still ask for changes after 2 tries', 'build']);
    assert.deepEqual(value((await runtime.request('slice.retry', { project: repo, specPath: build })) as Outcome<{ did: string | null }>), { did: 'build' });
    // Built again: the same record, building once more
    const again = start(lead, { specPath: build, maxRounds: 2 });
    assert.deepEqual([runtime.sliceRecords.get(repo, build)?.state, runtime.sliceRecords.get(repo, build)?.runId, runtime.sliceRecords.list(repo).length], ['building', again.runId, 2]);
    assert.deepEqual(runtime.sliceRecords.history(repo, build).map((event) => [event.state, event.text]).at(-1), ['building', 'built again']);
    await ended(again.loopId);
  });

  test('a slice is marked done or not done by hand, with who and why: it stays so until it is built again', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    runtime = await world.start();
    const lead = await open();
    const lineOf = (spec: string) => sliceLine(runtime.sliceRecords.view(runtime.sliceRecords.get(repo, spec) as SliceRecord));
    // Nothing to mark on a slice that was never built
    assert.equal(runtime.sliceRecords.mark(repo, '.relay/milestones/v1/none.md', { as: 'done', reason: 'it is in', by: 'Lead' }), 'it has never been built, so it has no status to mark');

    // The reviewers never approve: failed. Its work was finished by hand, so it is marked done
    world.agents.Critic.onDispatch = [report({ verdict: 'changes_needed', findings: [{ text: 'not yet' }] })];
    const spec = '.relay/milestones/v1/parser.md';
    const first = start(lead, { specPath: spec, maxRounds: 1 });
    await ended(first.loopId);
    await waitFor('the slice to fail', () => runtime.sliceRecords.get(repo, spec)?.state === 'failed');
    assert.equal(runtime.sliceRecords.mark(repo, spec, { as: 'failed', reason: 'x', by: 'Lead' }), 'only a slice that is done can be marked not done, and this one is failed');
    assert.equal(runtime.sliceRecords.mark(repo, spec, { as: 'done', reason: 'Its work is in main as 3f2a91c.', by: 'Lead, in the chat "Fix parser"' }), null);
    runtime.sliceRecords.sync();
    assert.equal(lineOf(spec), 'Done · marked done by Lead, in the chat "Fix parser": its work is in main as 3f2a91c');
    assert.deepEqual(runtime.sliceRecords.history(repo, spec).map((event) => [event.state, event.text]).at(-1), ['done', 'marked done by Lead, in the chat "Fix parser": its work is in main as 3f2a91c']);
    assert.equal(runtime.sliceRecords.mark(repo, spec, { as: 'done', reason: 'again', by: 'Lead' }), 'only a slice that failed can be marked done, and this one is done');

    // It turns out not to work: marked not done, which holds whatever its job says, and trying again builds it again
    assert.equal(runtime.sliceRecords.mark(repo, spec, { as: 'failed', reason: 'the parser drops the last token', by: 'Lead' }), null);
    runtime.sliceRecords.sync();
    const failed = runtime.sliceRecords.view(runtime.sliceRecords.get(repo, spec) as SliceRecord);
    assert.deepEqual([sliceLine(failed), failed.retry], ['Failed · marked not done by Lead: the parser drops the last token', 'build']);
    assert.deepEqual(value((await runtime.request('slice.retry', { project: repo, specPath: spec })) as Outcome<{ did: string | null }>), { did: 'build' });
    // Built again: the mark was of its last job, and is gone with it
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    const again = start(lead, { specPath: spec });
    assert.equal(runtime.sliceRecords.get(repo, spec)?.state, 'building');
    await ended(again.loopId);
    await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    assert.match(lineOf(spec), /^Done · merged into /);
    // What an agent asked for is in its history, with who
    runtime.sliceRecords.asked(repo, spec, 'Lead, in the chat "Fix parser", asked for it to be tried again');
    assert.deepEqual(runtime.sliceRecords.history(repo, spec).map((event) => [event.kind, event.text]).at(-1), ['asked', 'Lead, in the chat "Fix parser", asked for it to be tried again']);
  });

  test('the knowledge given to the agents that worked on a slice is listed by agent: its chat from the build\'s start on, and each agent given a task', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    runtime = await world.start();
    const lead = await open();
    const spec = '.relay/milestones/v1/parser.md';
    const given = async () => value((await runtime.request('slice.knowledge', { project: repo, specPath: spec })) as Outcome<SliceKnowledge[]>);
    assert.deepEqual(await given(), []);
    // (what its chat was given before the build began is not the build's)
    runtime.orchestration.recordKnowledgeDelivery({ sessionId: lead.id, packName: 'before', packHash: 'h0', characters: 100 });
    world.time += 1000;
    const { loopId, runId } = start(lead, { specPath: spec });
    await ended(loopId);
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    const workers = runtime.orchestration.listTasks(runId).map((task) => ({ role: task.role, sessionId: runtime.orchestration.listDispatches(task.id).at(-1)?.sessionId as string }));
    const builder = workers.find((worker) => worker.role === 'build') as { sessionId: string };
    const reviewer = workers.find((worker) => worker.role === 'review') as { sessionId: string };
    runtime.orchestration.recordKnowledgeDelivery({ sessionId: lead.id, packName: 'parser#contents', packHash: 'h1', characters: 400 });
    world.time += 1000;
    runtime.orchestration.recordKnowledgeDelivery({ sessionId: builder.sessionId, packName: 'parser', packHash: 'h1', characters: 8000 });
    // (asked for again, unchanged: not sent a second time, and that is counted)
    runtime.orchestration.recordKnowledgeDelivery({ sessionId: builder.sessionId, packName: 'parser', packHash: 'h1', characters: 8000 });
    world.time += 1000;
    runtime.orchestration.recordKnowledgeDelivery({ sessionId: reviewer.sessionId, packName: 'parser', packHash: 'h1', characters: 8000 });
    assert.deepEqual((await given()).map((row) => [row.agent, row.role, row.topic, row.full, row.characters, row.notResent, row.current, row.runId === runId]), [
      [lead.agentName, 'lead', 'parser', false, 400, 0, true, true],
      [runtime.journal.getSession(builder.sessionId)?.agentName, 'build', 'parser', true, 8000, 1, true, true],
      [runtime.journal.getSession(reviewer.sessionId)?.agentName, 'review', 'parser', true, 8000, 0, true, true],
    ]);
    // Another project's slice of the same path is not this one's
    assert.deepEqual(value((await runtime.request('slice.knowledge', { project: '/elsewhere', specPath: spec })) as Outcome<SliceKnowledge[]>), []);
  });

  test('a plain chat\'s job is in the workflow: listed while at work, its finished work waits to be added, and its branch is on the Git picture', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    runtime = await world.start();
    const lead = await open();
    const copies = async () => {
      // (the list is kept a moment: read again past that)
      world.time += 0;
      await new Promise((resolve) => setTimeout(resolve, 2100));
      return value((await runtime.request('dashboard.get', {})) as Outcome<Dashboard>).copies ?? [];
    };
    // A job from a plain chat (no slice), approved: its work stays in its own copy, for the owner
    const { loopId, runId } = start(lead, { title: 'Tidy the parser' });
    await ended(loopId);
    await settle(lead);
    const [copy] = await copies();
    assert.deepEqual([copy?.runId, copy?.chatId, copy?.working, copy?.files > 0, copy?.branch.length > 0], [runId, lead.id, false, true, true]);
    // Its branch is drawn on the Git picture
    const graph = value((await runtime.request('git.graph', { cwd: repo })) as Outcome<{ refs: string[] }[]>);
    assert.equal(graph.some((commit) => commit.refs.includes(copy.branch)), true);
    // Added: it is no longer waiting
    await runtime.request('run.land', { runId });
    await waitFor('its work to be added', () => runtime.orchestration.landedAt(runId) !== null);
    assert.deepEqual(await copies(), []);
    // A slice's build is never in this list: Relay merges it by itself
    const slice = start(lead, { specPath: '.relay/milestones/v1/parser.md' });
    await ended(slice.loopId);
    assert.equal((await copies()).some((one) => one.runId === slice.runId), false);
    await settle(lead);
  });

  test('a plain chat\'s job its agent merged by itself, with only a knowledge stamp left in its copy, is not work to add: the stamp goes to the project\'s own .relay/, kept committed by Relay, and the job is closed', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    fs.mkdirSync(path.join(repo, '.relay/knowledge/sums'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.relay/knowledge/sums/sums.md'), '---\nverified: 2026-11-22\n---\n# Sums\n');
    git('add', '-A');
    git('commit', '-qm', 'a topic');
    runtime = await world.start();
    const lead = await open();
    const copies = async () => {
      await new Promise((resolve) => setTimeout(resolve, 2100));
      return value((await runtime.request('dashboard.get', {})) as Outcome<Dashboard>).copies ?? [];
    };
    const job = async (title: string, stamped: string) => {
      const { loopId, runId } = start(lead, { title });
      await ended(loopId);
      await settle(lead);
      const worktree = runtime.worktrees?.list().find((one) => one.runId === runId) as NonNullable<ReturnType<NonNullable<typeof runtime.worktrees>['get']>>;
      // The agent merges its branch into the project by itself, as Lead does from a chat; a knowledge check then stamps a topic in the copy
      await runtime.worktrees?.commit(worktree.id, title);
      git('merge', '-q', '--no-ff', '-m', `merge ${title}`, worktree.branch);
      fs.writeFileSync(path.join(worktree.path, '.relay/knowledge/sums/sums.md'), `---\nverified: ${stamped}\n---\n# Sums\n`);
      return { runId, worktree };
    };
    const first = await job('Tidy the parser', '2026-11-23');
    // Relay's folder is never a job's work: nothing is left to add
    assert.deepEqual((({ files, commits }) => ({ files, commits }))((await runtime.worktrees?.unmerged(first.worktree.id)) ?? { files: ['?'], commits: -1 }), { files: [], commits: 0 });
    await runtime.keepRelayFolder();
    // The stamp is in the project's own .relay/, committed there by Relay on its own; the job is closed and its copy tidied
    assert.match(fs.readFileSync(path.join(repo, '.relay/knowledge/sums/sums.md'), 'utf8'), /verified: 2026-11-23/);
    assert.equal(git('log', '--format=%s', '-1').trim(), "Relay: keep the project's plans and knowledge");
    assert.notEqual(runtime.orchestration.landedAt(first.runId), null);
    assert.equal(runtime.worktrees?.get(first.worktree.id)?.state, 'removed');
    // A second job stamps the same line, but the project's own has moved on since its copy began: the project's is
    // kept as it is, and the copy's is let go with it
    const second = await job('Tidy the printer', '2026-11-25');
    fs.writeFileSync(path.join(repo, '.relay/knowledge/sums/sums.md'), '---\nverified: 2026-11-24\n---\n# Sums\n');
    git('commit', '-qam', 'the owner checks the topic');
    await runtime.keepRelayFolder();
    assert.match(fs.readFileSync(path.join(repo, '.relay/knowledge/sums/sums.md'), 'utf8'), /verified: 2026-11-24/);
    assert.equal(runtime.worktrees?.get(second.worktree.id)?.state, 'removed');
    assert.notEqual(runtime.orchestration.landedAt(second.runId), null);
    assert.deepEqual(await copies(), []);
    assert.equal(git('status', '--porcelain').trim(), '');
  });

  test('an agent in a chat has the tests run on a slice, a milestone or the project as it is, and is told how they went', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 1, tail: '1 failing' }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const mail = () => runtime.orchestration.inbox(lead.id, {}).map((message) => message.subject);
    // Nothing of its own to test: said, and nothing is run
    assert.equal(runtime.checkFor(lead.id, repo, { slice: '.relay/milestones/v1/none.md' }), 'it has never been built, so there is no work of its own to test');
    assert.equal(runtime.checkFor(lead.id, repo, { milestone: 'v9' }), 'this milestone has no work of its own yet: none of its slices has been merged into it');
    // The project as it is: a short job of the chat's own, closed when the tests have run
    assert.equal(runtime.checkFor(lead.id, repo, {}), null);
    await waitFor('the result to arrive', () => mail().includes('Project check of the project as it is: passed'));
    const job = runtime.orchestration.listRuns().find((run) => run.objective === 'The tests of the project as it is');
    await waitFor('its job to close', () => runtime.orchestration.getRun(job?.id ?? '')?.state === 'completed');
    assert.equal(runtime.orchestration.listChecks(job?.id ?? '').at(-1)?.state, 'passed');
    // A failing run says so, with the end of its output
    assert.equal(runtime.checkFor(lead.id, repo, {}), null);
    await waitFor('the second result to arrive', () => mail().includes('Project check of the project as it is: failed'));
    assert.match(runtime.orchestration.inbox(lead.id, {}).at(-1)?.body ?? '', /The end of its output:\n\n1 failing/);
    await settle(lead);
  });

  test('approved work that was never merged (merging was off, or the window closed first) is merged when Relay next starts: it is never left stranded', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    const spec = '.relay/milestones/v1/parser.md';
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { specPath: spec });
    await ended(loopId);
    await waitFor('the slice to wait', () => runtime.sliceRecords.get(repo, spec)?.state === 'merging');
    // Merging by itself is off: it waits, and says so; nothing is merged
    assert.equal(sliceLine(runtime.sliceRecords.view(runtime.sliceRecords.get(repo, spec) as SliceRecord)), 'Merging · waiting for you: merging by itself is turned off');
    assert.equal(read('a.txt'), 'original\n');
    await settle(lead);
    await runtime.shutdown();
    // The next start, with merging on: the engine picks it up with nothing asking
    world.autoMerge = true;
    runtime = await world.start();
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, spec)?.state === 'done', 20000);
    assert.match(read('a.txt'), /^built by /);
    assert.equal(runtime.orchestration.landedAt(runId) !== null, true);
  });

  test('a check asked for after the reviewers approved, that says changes are needed, holds the merge; the owner\'s Retry merges it as it is', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 8 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    world.agents.Looker = { onDispatch: [report({ verdict: 'changes_needed', summary: 'MUST CHANGE: the button is too big.' })] };
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { specPath: spec });
    await ended(loopId);
    assert.equal(loopOf(loopId)?.state, 'approved');
    // Lead asks for an audit of its own, after the approval: it finds something
    const run = runtime.orchestration.getRun(runId) as NonNullable<ReturnType<typeof runtime.orchestration.getRun>>;
    const audit = value(runtime.orchestrator.startTask(run, { title: 'Browser audit of the parser', spec: 'Look at it', role: 'check', agent: 'Looker' }));
    await audit.ended;
    const held = await runtime.land(runId);
    assert.equal(held.state, 'blocked');
    assert.match(held.text, /^a check asked for after it was approved says changes are needed \("Browser audit of the parser"\)\. Have them made on the same run/);
    // Nothing was merged, and the slice says why
    await waitFor('the slice to say so', () => runtime.sliceRecords.get(repo, spec)?.state === 'failed');
    assert.equal(runtime.sliceRecords.get(repo, spec)?.mergeCommit ?? null, null);
    assert.equal(runtime.orchestration.landedAt(runId), null);
    // The owner's Retry: merged as it is
    assert.deepEqual(value((await runtime.request('slice.retry', { project: repo, specPath: spec })) as Outcome<{ did: string | null }>), { did: 'merge' });
    assert.equal((await runtime.land(runId)).state, 'added');
    await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, spec)?.state === 'done', 20000);
    assert.equal(runtime.orchestration.landedAt(runId) !== null, true);
  });

  test('the project\'s .relay/ is kept committed by Relay on its own: all of it, and nothing else; what the owner has staged stays staged', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 8 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec, '.relay/milestones/v1/02-later.md'] }];
    runtime = await world.start();
    const lead = await open();
    start(lead, { specPath: spec });
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, spec)?.state === 'done', 20000);
    // As the host does once a slice is done: the roadmap is ticked and a topic's contents rewritten, in the project's folder.
    // The owner has a change of their own too
    fs.mkdirSync(path.join(repo, '.relay/knowledge/sums'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.relay/knowledge/sums/README.md'), 'About 1k tokens in all.\n');
    fs.writeFileSync(path.join(repo, '.relay/roadmap.md'), '- [x] 01-parser\n');
    fs.writeFileSync(path.join(repo, 'mine.txt'), 'the owner is half way through this\n');
    // An agent's file the owner tweaked by hand is Relay's to keep too; something they staged of their own stays theirs
    fs.mkdirSync(path.join(repo, '.relay/agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.relay/agents/Coder.agent.md'), '---\nname: Coder\n---\nBe brief.\n');
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged by the owner\n');
    git('add', 'staged.txt');
    await runtime.keepRelayFolder();
    // (the slice's receipt is written about now too: it goes in this commit or the next)
    for (let tries = 0; tries < 40 && git('status', '--porcelain', '--', '.relay').trim(); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await runtime.keepRelayFolder();
    }
    assert.equal(git('status', '--porcelain', '--', '.relay').trim(), '');
    const kept = git('log', '--format=%H %s', '-4').split('\n').find((line) => /Relay: keep the project's plans and knowledge$/.test(line))?.split(' ')[0];
    assert.ok(kept, 'committed by Relay on its own');
    assert.match(git('show', '--stat', '--format=', kept as string), /\.relay\/agents\/Coder\.agent\.md[\s\S]*\.relay\/knowledge\/sums\/README\.md[\s\S]*\.relay\/roadmap\.md/);
    assert.deepEqual(git('status', '--porcelain').trim().split('\n'), ['A  staged.txt', '?? mine.txt']);
  });

  test('changes the owner asked for that its builder did not make (it found nothing in the slice to change): back with the owner, the revision they reviewed as it was, with why; approving it then merges it', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    world.outcomeReview = 'slice';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    // The first build writes its work; asked for changes, the builder finds the cause outside the slice and changes nothing
    const marker = path.join(world.dir, 'built-once');
    world.agents.Coder.onDispatch = [
      { first: marker, write: { path: 'a.txt', text: 'built by $dispatch\n' } },
      { first: marker, ...report({ files: ['a.txt'] }) },
      { later: marker, ...report({ outcome: 'failed', files: [], summary: "The 404 is not caused by the slice's code, so I changed no files. An old server holds the port." }) },
    ];
    runtime = await world.start();
    const lead = await open();
    const { runId } = start(lead, { specPath: spec });
    const slice = () => runtime.sliceRecords.get(repo, spec);
    await waitFor('the slice to wait for the owner', () => slice()?.state === 'awaiting', 20000);
    assert.deepEqual(value((await runtime.request('slice.requestChanges', { project: repo, specPath: spec, text: 'I get a 404.' })) as Outcome<{ problem: string | null }>), { problem: null });
    await waitFor('the change round to end', () => runtime.orchestration.listLoops(runId).at(-1)?.state === 'failed', 20000);
    runtime.sliceRecords.sync();
    // Not failed: R1 is still what there is, and it waits for the owner again, with the builder's reason
    assert.deepEqual([slice()?.state, slice()?.reason], ['awaiting', "the changes you asked for were not made: The 404 is not caused by the slice's code, so I changed no files"]);
    assert.deepEqual(runtime.sliceRecords.revisions(repo, spec).map((revision) => revision.n), [1]);
    assert.ok(!runtime.sliceRecords.history(repo, spec).some((entry) => entry.state === 'failed'), 'it never showed as failed');
    // Approving it as it is merges it
    assert.deepEqual(value((await runtime.request('slice.approve', { project: repo, specPath: spec })) as Outcome<{ revision: number | null }>), { revision: 1 });
    await waitFor('the slice to be merged', () => slice()?.state === 'done', 20000);
    assert.equal(runtime.orchestration.landedAt(runId) !== null, true);
  });

  test('changes asked for that its builder left half made: the slice failed; trying again closes that job and builds it afresh, and is not refused as already being built', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.outcomeReview = 'slice';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    const marker = path.join(world.dir, 'built-once');
    world.agents.Coder.onDispatch = [
      { first: marker, write: { path: 'a.txt', text: 'built\n' } },
      { first: marker, ...report({ files: ['a.txt'] }) },
      { later: marker, write: { path: 'a.txt', text: 'half\n' } },
      { later: marker, ...report({ outcome: 'failed', files: ['a.txt'], summary: 'I ran out of ideas.' }) },
    ];
    runtime = await world.start();
    const lead = await open();
    const { runId } = start(lead, { specPath: spec });
    const slice = () => runtime.sliceRecords.get(repo, spec);
    await waitFor('the slice to wait for the owner', () => slice()?.state === 'awaiting', 20000);
    value((await runtime.request('slice.requestChanges', { project: repo, specPath: spec, text: 'Make it better.' })) as Outcome<{ problem: string | null }>);
    await waitFor('the slice to fail', () => (runtime.sliceRecords.sync(), slice()?.state === 'failed'), 20000);
    // (its agent in charge left its job open)
    assert.equal(runtime.orchestration.getRun(runId)?.state, 'active');
    assert.deepEqual(value((await runtime.request('slice.retry', { project: repo, specPath: spec })) as Outcome<{ did: string | null }>), { did: 'build' });
    assert.equal(runtime.orchestration.getRun(runId)?.state, 'failed', 'the old job is closed, so a new build is not taken for it');
    await runtime.reviewLoop.quiet();
  });

  test('your review, each slice: an approved slice waits for the owner; changes they ask for go back to its builder and come back as R2; their approval merges it', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    world.outcomeReview = 'slice';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    runtime = await world.start();
    const lead = await open();
    const { runId } = start(lead, { specPath: spec });
    const slice = () => runtime.sliceRecords.get(repo, spec);
    await waitFor('the slice to wait for the owner', () => slice()?.state === 'awaiting', 20000);
    // Approved by the reviewers and put up as R1, but not merged: it says it waits, in its one line
    assert.equal(runtime.orchestration.landedAt(runId), null);
    assert.equal(sliceLine(runtime.sliceRecords.view(slice() as SliceRecord)), 'Your Review · R1 waits for you');
    assert.deepEqual(runtime.sliceRecords.revisions(repo, spec).map((revision) => [revision.n, revision.outcome ?? null]), [[1, null]]);

    // Before they decide they can look at it: it is merged nowhere, so Relay runs it from the copy it was built in,
    // on a copy of their content. It is offered only while it waits for them
    fs.writeFileSync(path.join(repo, '.relay', 'run.json'), JSON.stringify({ start: 'npm start', stop: 'npm stop', url: 'http://localhost:5173' }));
    const product = async () => value((await runtime.request('product.get', { project: repo })) as Outcome<ProductView>);
    const copy = runtime.worktrees?.list().find((worktree) => worktree.runId === runId)?.path as string;
    assert.deepEqual((await product()).targets.filter((target) => target.kind === 'slice'), [{ key: `slice:${spec}`, title: '01-parser (your review)', kind: 'slice', specPath: spec }]);
    const shown = value((await runtime.request('product.start', { project: repo, target: `slice:${spec}` })) as Outcome<ProductView>);
    assert.deepEqual([shown.run?.state, shown.run?.target], ['running', `slice:${spec}`]);
    assert.deepEqual((world.commands as ScriptedCommands).calls.at(-1), { cwd: copy, command: 'npm start' });

    // The owner asks for changes, in their words: the same builder gets them, on the same job
    assert.deepEqual(value((await runtime.request('slice.requestChanges', { project: repo, specPath: spec, text: 'The button is too small.' })) as Outcome<{ problem: string | null }>), { problem: null });
    // (what was shown for the review is stopped: its builder works in that copy again, and it is no longer offered)
    await waitFor('the slice that was run to be stopped', () => runtime.product.view(repo).run?.state === 'stopped', 20000);
    assert.ok((world.commands as ScriptedCommands).calls.some((call) => call.cwd === copy && call.command === 'npm stop'));
    const again = runtime.orchestration.listLoops(runId).at(-1);
    assert.match(again?.title ?? '', /\(changes you asked for\)$/);
    await waitFor('its builder to be given the owner\'s words', () => runtime.orchestration.listTasks(runId).some((task) => task.role === 'build' && task.spec.includes('The button is too small.')), 20000);
    await waitFor('the slice to wait for the owner again', () => slice()?.state === 'awaiting' && runtime.sliceRecords.revisions(repo, spec).length === 2, 20000);
    assert.deepEqual(runtime.sliceRecords.revisions(repo, spec).map((revision) => [revision.n, revision.outcome ?? null, revision.outcomeText ?? null]), [[1, 'changes', 'The button is too small.'], [2, null, null]]);
    assert.equal(runtime.orchestration.landedAt(runId), null);

    // The owner approves R2: it is merged by the engine, as any approved slice is
    assert.deepEqual(value((await runtime.request('slice.approve', { project: repo, specPath: spec })) as Outcome<{ revision: number | null }>), { revision: 2 });
    await waitFor('the slice to be merged', () => slice()?.state === 'done', 20000);
    assert.equal(runtime.orchestration.landedAt(runId) !== null, true);
    const said = runtime.sliceRecords.history(repo, spec).filter((entry) => entry.kind === 'review').map((entry) => entry.text);
    assert.deepEqual(said, ['you asked for changes to R1: The button is too small.', 'you approved the outcome of R2']);
    // Nothing waits any more: a second approval finds nothing
    assert.deepEqual(value((await runtime.request('slice.approve', { project: repo, specPath: spec })) as Outcome<{ revision: number | null }>), { revision: null });
    // Its milestone is finished now, and waits for the owner too: reviewing each slice means each milestone as well
    await waitFor('the milestone to wait for the owner', () => runtime.milestones.get(repo, 'v1')?.state === 'awaiting', 20000);
    assert.equal(read('a.txt'), 'original\n', 'nothing has reached the owner\'s branch');
    assert.deepEqual(value((await runtime.request('milestone.approve', { project: repo, key: 'v1' })) as Outcome<{ approved: boolean }>), { approved: true });
    await waitFor('the milestone to be merged', () => runtime.milestones.get(repo, 'v1')?.state === 'done', 20000);
  });

  test('your review: changes asked for after a build that took two rounds are judged on their own reviews, and come back as R2', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    world.outcomeReview = 'slice';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    // The reviewer asks for a change the first time it is asked, and approves every time after
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-first-')), 'asked');
    world.agents.Critic.onDispatch = [{ first: marker, ...report({ verdict: 'changes_needed', summary: 'Rename it.' }) }, { later: marker, ...report({ verdict: 'approved' }) }];
    // (its builder writes something new each time, so a fix round is a real change)
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { specPath: spec });
    const slice = () => runtime.sliceRecords.get(repo, spec);
    await waitFor('the slice to wait for the owner', () => slice()?.state === 'awaiting', 20000);
    assert.equal(loopOf(loopId)?.round, 2);
    assert.deepEqual(value((await runtime.request('slice.requestChanges', { project: repo, specPath: spec, text: 'Make it bigger.' })) as Outcome<{ problem: string | null }>), { problem: null });
    // The second build-and-review is approved in its first round, on its own reviews: it does not go round for ever
    await waitFor('the slice to wait for the owner again', () => slice()?.state === 'awaiting' && runtime.sliceRecords.revisions(repo, spec).length === 2, 20000);
    const again = runtime.orchestration.listLoops(runId).at(-1);
    assert.deepEqual([again?.state, again?.round], ['approved', 1]);
  });

  test('your review: the slice\'s job stays open while it waits for the owner, even when its agent closes it; one closed earlier is opened again by the changes they ask for', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    world.outcomeReview = 'slice';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    runtime = await world.start();
    const lead = await open();
    const { runId } = start(lead, { specPath: spec });
    const slice = () => runtime.sliceRecords.get(repo, spec);
    await waitFor('the slice to wait for the owner', () => slice()?.state === 'awaiting', 20000);
    await settle(lead);
    // Lead closes the job, as it may once the reviewers approve: a slice's job is Relay's to close, so it stays open
    assert.match(String((value(runtime.orchestrator.runFinish(lead.id, { runId, outcome: 'completed' })) as { next?: string }).next), /Relay closes it by itself once the slice's work is merged/);
    assert.equal(runtime.orchestration.getRun(runId)?.state, 'active');
    // A job closed before this was in place: the owner's changes open it again and go to its builder
    value(runtime.orchestration.setRunState(runId, 'completed'));
    assert.deepEqual(value((await runtime.request('slice.requestChanges', { project: repo, specPath: spec, text: 'The elbows are too sharp.' })) as Outcome<{ problem: string | null }>), { problem: null });
    assert.equal(runtime.orchestration.getRun(runId)?.state, 'active');
    await waitFor('its builder to be given the owner\'s words', () => runtime.orchestration.listTasks(runId).some((task) => task.role === 'build' && task.spec.includes('The elbows are too sharp.')), 20000);
    await waitFor('the slice to wait for the owner again', () => slice()?.state === 'awaiting' && runtime.sliceRecords.revisions(repo, spec).length === 2, 20000);
  });

  test('a slice its review sends back says so: who asked and what for is kept, its history names them and the try that began, and it reads as fixed once approved', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-first-')), 'asked');
    world.agents.Critic.onDispatch = [{ first: marker, ...report({ verdict: 'changes_needed', summary: 'Rename it to parse.' }) }, { later: marker, ...report({ verdict: 'approved' }) }];
    // (its builder takes a moment, so being back in Build is seen and written to its history)
    world.agents.Coder.onDispatch = [{ wait: 1500 }, { write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    runtime = await world.start();
    const lead = await open();
    const { loopId } = start(lead, { specPath: spec });
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, spec)?.state === 'done', 20000);
    assert.equal(loopOf(loopId)?.round, 2);
    const view = runtime.sliceRecords.view(runtime.sliceRecords.get(repo, spec) as SliceRecord);
    assert.deepEqual(view.sentBack?.map((time) => [time.n, time.why, time.by, time.state]), [[1, 'review', [{ agent: 'Critic', said: 'Rename it to parse.' }], 'fixed']]);
    assert.deepEqual(view.tries, { n: 2, of: 3 });
    // Its history: the move back to Build says who sent it back and which try began, not just "building" a second time
    assert.deepEqual(runtime.sliceRecords.history(repo, spec).filter((event) => event.state === 'building').map((event) => event.text), ['', 'sent back by its review (Critic): try 2 of 3']);
  });

  test('the tests fail on a whole milestone: an agent finds out why and fixes it in the milestone\'s folder, they are run again, and it is merged with nothing asked of the owner', async () => {
    // (the slice's own tests pass; on the whole milestone they fail once, then pass after the fix)
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 1, tail: 'Error: Cannot find module rollup-darwin\n' }, { code: 0 }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, { write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'], summary: 'A package was missing in this folder. I installed it.' })];
    runtime = await world.start();
    const lead = await open();
    start(lead, { specPath: spec });
    await waitFor('the milestone to be merged', () => ['done', 'failed'].includes(runtime.milestones.get(repo, 'v1')?.state ?? ''), 30000);
    const record = runtime.milestones.get(repo, 'v1') as NonNullable<ReturnType<typeof runtime.milestones.get>>;
    assert.deepEqual([record.state, record.reason ?? null, runtime.milestones.failureOf(record)], ['done', null, null]);
    // The agent was given the output and told the cause may be the folder itself; the tests ran again after it
    const fix = runtime.orchestration.listRuns().flatMap((run) => runtime.orchestration.listTasks(run.id)).filter((task) => /^Fix a failure: the whole milestone Version one/.test(task.title));
    assert.equal(fix.length, 1);
    assert.match(fix[0].spec, /Cannot find module rollup-darwin[\s\S]*/);
    assert.match(fix[0].spec, /It may also be this folder itself/);
    assert.equal((world.commands as ScriptedCommands).calls.length, 3);
  });

  test('the tests still fail on a whole milestone after an agent tried twice: the owner is told what was found and tried, with the output, and is never left with a line and a Retry', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 1, tail: 'Error: Cannot find module rollup-darwin\n' }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'], summary: 'A package is missing in this folder. I could not install it: the registry refused.' })];
    runtime = await world.start();
    const lead = await open();
    start(lead, { specPath: spec });
    await waitFor('the milestone to fail', () => runtime.milestones.get(repo, 'v1')?.state === 'failed', 30000);
    const record = runtime.milestones.get(repo, 'v1') as NonNullable<ReturnType<typeof runtime.milestones.get>>;
    assert.equal(record.reason, 'the tests fail on the whole milestone (./run-checks)');
    assert.deepEqual(runtime.milestones.failureOf(record), {
      owner: null,
      branch: null,
      again: 'Trying again brings the milestone up to date with main, runs the tests on all of it, and merges it. Nothing is built again.',
      output: 'Error: Cannot find module rollup-darwin\n',
      tried: [1, 2].map(() => ({ agent: 'Coder', said: 'A package is missing in this folder. I could not install it: the registry refused.' })),
    });
    // The list a screen reads carries it too
    const listed = value((await runtime.request('milestones.list', { project: repo })) as Outcome<{ failure?: { tried: unknown[] } | null }[]>);
    assert.equal(listed[0].failure?.tried.length, 2);
    // A failure only the owner can settle says which, with the branch to switch back to
    const theirs = runtime.milestones.failureOf({ ...record, reason: 'your project has other checked out; this milestone is merged into main: switch back to it', detailJson: null } as typeof record);
    assert.deepEqual([theirs?.owner, theirs?.branch, theirs?.tried], ['switch', 'main', []]);
  });

  test('a slice whose tests fail once it is combined with work merged before it: its builder finds out why and fixes it, they are run again, and it is merged with nothing asked of the owner', async () => {
    // The tests pass on each slice alone, and fail the first time they are run where both slices' files are
    let combined = 0;
    const calls: string[] = [];
    world.commands = {
      run: async (input: { cwd: string; command: string }) => {
        const both = fs.existsSync(path.join(input.cwd, 'left.txt')) && fs.existsSync(path.join(input.cwd, 'right.txt'));
        const fails = both && combined++ === 0;
        calls.push(fails ? 'failed' : 'passed');
        return { code: fails ? 1 : 0, timedOut: false, tail: fails ? '1 failing: left.txt and right.txt disagree\n' : '' };
      },
    } as never;
    world.permissions = 'auto';
    world.autoMerge = true;
    const specs = ['.relay/milestones/v1/01-parser.md', '.relay/milestones/v1/02-notes.md'];
    world.milestones = [{ key: 'v1', title: 'Version one', slices: specs }];
    // (each builder takes a moment, so both slices are cut from the milestone before either is merged into it)
    world.agents.Coder.onDispatch = [{ wait: 1500 }, { write: { path: 'left.txt', text: 'built by $dispatch\n' } }, report({ files: ['left.txt'], summary: 'The two files disagreed. I made them agree.' })];
    world.agents.Second = { onDispatch: [{ wait: 1500 }, { write: { path: 'right.txt', text: 'built by $dispatch\n' } }, report({ files: ['right.txt'], summary: 'The two files disagreed. I made them agree.' })] };
    runtime = await world.start();
    const lead = await open();
    const jobs = [start(lead, { specPath: specs[0] }), start(lead, { title: 'Notes', builder: 'Second', specPath: specs[1] })];
    await waitFor('both slices to be done', () => specs.every((spec) => ['done', 'failed'].includes(runtime.sliceRecords.get(repo, spec)?.state ?? '')), 60000);
    assert.deepEqual(specs.map((spec) => [runtime.sliceRecords.get(repo, spec)?.state, runtime.sliceRecords.get(repo, spec)?.reason ?? null]), [['done', null], ['done', null]]);
    // One of them met the other's work when it was merged: its own builder was asked to fix it, once, with the output
    const fixes = jobs.flatMap((job) => runtime.orchestration.listTasks(job.runId)).filter((task) => task.title.startsWith('Fix a failure'));
    assert.equal(fixes.length, 1);
    assert.match(fixes[0].spec, /1 failing: left\.txt and right\.txt disagree/);
    assert.equal(calls.filter((call) => call === 'failed').length, 1);
  });

  test('a test command that cannot start on this computer is not a failing test: an agent finds the project\'s own, Relay keeps it in .relay/ with what a copy needs linked, and the work is tested with it', async () => {
    // (the project keeps a local tool folder that git ignores, which its real check needs)
    fs.writeFileSync(path.join(repo, '.gitignore'), '.tools/\n');
    fs.mkdirSync(path.join(repo, '.tools'));
    fs.writeFileSync(path.join(repo, '.tools', 'python'), 'the tools\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'ignore the tools');
    const commands = (world.commands = new ScriptedCommands([{ code: 127, tail: 'sh: ./run-checks: command not found\n' }, { code: 0, tail: '4 passed\n' }]));
    world.permissions = 'auto';
    runtime = await world.start();
    const asked: string[] = [];
    (runtime as unknown as { askAside: (deps: unknown, folder: string, text: string) => Promise<string> }).askAside = async (_deps, folder, text) => (asked.push(`${folder}\n${text}`), 'I read the Makefile.\n\ncheck-command: `make test-changed`\nlink: .tools/');
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    assert.equal(loopOf(loopId)?.state, 'approved');
    // The agent was asked once, in the project's own folder, with what the shell said
    assert.equal(asked.length, 1);
    assert.match(asked[0], new RegExp(`^${repo}\n`));
    assert.match(asked[0], /`\.\/run-checks`, could not even start[\s\S]*command not found/);
    // What it found is the project's test command from now on, and what it needs is linked into copies
    assert.match(read('.relay/rules.md'), /^check-command: make test-changed$/m);
    assert.deepEqual(JSON.parse(read('.relay/worktrees.json')).link, ['.tools']);
    const worktree = runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string);
    assert.equal(fs.readFileSync(path.join(worktree?.path as string, '.tools', 'python'), 'utf8'), 'the tools\n');
    assert.deepEqual(commands.calls.map((call) => call.command), ['./run-checks', 'make test-changed']);
    // (run in the copy, it can reach the project's own folder by name)
    assert.deepEqual(commands.envs.map((env) => env?.RELAY_PROJECT), [repo, repo]);
    assert.deepEqual(runtime.orchestration.listChecks(runId).map((check) => [check.command, check.state]), [['./run-checks', 'not_started'], ['make test-changed', 'passed']]);
    // Tested, it is added, with nothing asked of the owner; the link is not part of its work
    assert.equal((await runtime.land(runId)).state, 'added');
    assert.match(read('a.txt'), /^built by /);
    assert.equal(git('ls-files', '.tools').trim(), '');
  });

  test('a test command that cannot start, and no agent finds another: it is not called a failure; looked for once, the work is built and added untested, and the chat is told why', async () => {
    const commands = (world.commands = new ScriptedCommands([{ code: 127, tail: 'sh: ./run-checks: command not found\n' }]));
    world.permissions = 'auto';
    runtime = await world.start();
    let looked = 0;
    const find = runtime.checks.findCheck;
    runtime.checks.findCheck = async (input) => (looked++, find?.(input));
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.endedReason], ['approved', null]);
    const notice = runtime.journal.listItems(lead.id).find((item) => item.itemId === `no-check:${loopId}`);
    assert.match(String(notice?.payload.text), /Relay could not run this project's tests, so it will not test this build itself: `\.\/run-checks` could not start on this computer \(sh: \.\/run-checks: command not found\), and no other way to run the project's tests was found/);
    const landed = await runtime.land(runId);
    assert.deepEqual([landed.state, /fail/i.test(landed.text)], ['added', false]);
    // (the agent looked once; the command was tried again when the work was added, and not looked for again)
    assert.equal(looked, 1);
    assert.deepEqual(commands.calls.map((call) => call.command), ['./run-checks', './run-checks']);
    assert.doesNotMatch(read('.relay/rules.md'), /check-command: none/);
  });

  test('work whose earlier tests never started (an older Relay ran a guess, `cargo test`, that is not installed): adding it does not run that guess again, and is not "the tests fail"', async () => {
    const commands = (world.commands = new ScriptedCommands([{ code: 0, tail: '3 passed\n' }]));
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    // (as it was left: the work moved on since its tests passed, and the last check was a command that was not there)
    const worktree = runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string);
    fs.writeFileSync(path.join(worktree?.path as string, 'b.txt'), 'more\n');
    const stamp = (await runtime.changes.snapshot(worktree?.path as string)) as string;
    const old = runtime.orchestration.startCheck({ runId, command: 'cargo test', treeStamp: stamp });
    runtime.orchestration.finishCheck(old.id, 'failed', { exitCode: 127, tail: 'sh: cargo: command not found\n' });
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'added');
    assert.deepEqual(commands.calls.map((call) => call.command), ['./run-checks', './run-checks']);
  });

  test('work asked to be added says at once that it waits its turn; asked again, it is the same go, not a second one; then it is in', async () => {
    // (tests that take a moment, so the second job is still waiting while the first is tested)
    world.commands = { run: async () => (await new Promise((resolve) => setTimeout(resolve, 400)), { code: 0, timedOut: false, tail: '1 passed\n' }) } as never;
    world.permissions = 'auto';
    world.agents.Second = { onDispatch: [{ write: { path: 'b.txt', text: 'built by $dispatch\n' } }, report({ files: ['b.txt'] })] };
    runtime = await world.start();
    const lead = await open();
    const first = start(lead);
    const second = start(lead, { title: 'Notes', builder: 'Second' });
    await Promise.all([ended(first.loopId), ended(second.loopId)]);
    // (changed since their tests passed, so adding them tests them again)
    for (const job of [first, second]) {
      const worktree = runtime.worktrees?.get(runtime.orchestration.getRun(job.runId)?.worktreeId as string);
      fs.writeFileSync(path.join(worktree?.path as string, `more-${job.runId}.txt`), 'more\n');
    }
    const one = runtime.land(first.runId);
    const two = runtime.land(second.runId);
    const again = runtime.land(second.runId);
    assert.equal(runtime.orchestration.landingOf(second.runId)?.state, 'waiting');
    const copies = await runtime.chatCopies();
    assert.deepEqual(copies.filter((copy) => copy.runId === second.runId).map((copy) => [copy.landing?.state, copy.working]), [['waiting', false]]);
    const [a, b, c] = await Promise.all([one, two, again]);
    assert.deepEqual([a.state, b.state, c === b], ['added', 'added', true]);
    assert.equal(runtime.orchestration.landingOf(second.runId), null);
    assert.equal(read('b.txt').startsWith('built by '), true);
  });

  test('a slice held by a late check, with the changes then made on the same job: it is merged, and no longer says it is held', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 8 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    world.agents.Looker = { onDispatch: [report({ verdict: 'changes_needed', summary: 'MUST CHANGE: the button is too big.' })] };
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { specPath: spec });
    await ended(loopId);
    const run = runtime.orchestration.getRun(runId) as NonNullable<ReturnType<typeof runtime.orchestration.getRun>>;
    await value(runtime.orchestrator.startTask(run, { title: 'Browser audit of the parser', spec: 'Look at it', role: 'check', agent: 'Looker' })).ended;
    assert.equal((await runtime.land(runId)).state, 'blocked');
    await waitFor('the slice to say it is held', () => runtime.sliceRecords.get(repo, spec)?.state === 'failed');
    // Lead has the changes made on the same job, as the hold says to
    const fixed = start(lead, { runId, title: 'Add the parser: a smaller button', specPath: spec });
    await ended(fixed.loopId);
    assert.equal(loopOf(fixed.loopId)?.state, 'approved');
    // Approved again: it is ready to merge, not still "held", and it merges
    await waitFor('the slice to be ready to merge', () => runtime.sliceRecords.get(repo, spec)?.state === 'merging', 20000);
    assert.equal((await runtime.land(runId)).state, 'added');
    await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, spec)?.state === 'done', 20000);
  });

  test('your review, each milestone: slices merge into it by themselves; the finished milestone waits for the owner, and their approval merges it', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    world.outcomeReview = 'milestone';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    runtime = await world.start();
    const lead = await open();
    start(lead, { specPath: spec });
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, spec)?.state === 'done', 20000);
    await waitFor('the milestone to wait for the owner', () => runtime.milestones.get(repo, 'v1')?.state === 'awaiting', 20000);
    assert.equal(read('a.txt'), 'original\n', 'nothing has reached the owner\'s branch');
    assert.deepEqual(value((await runtime.request('milestone.approve', { project: repo, key: 'v1' })) as Outcome<{ approved: boolean }>), { approved: true });
    await waitFor('the milestone to be merged', () => runtime.milestones.get(repo, 'v1')?.state === 'done', 20000);
    assert.match(read('a.txt'), /^built by /);
  });

  test('a builder that reports it could not do it: its own words go to the agent in charge and onto the slice, not just "failed"', async () => {
    world.permissions = 'auto';
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    world.agents.Coder.onDispatch = [report({ outcome: 'failed', summary: 'Stopped before changing anything: three earlier tests assert the `MC` button is disabled.\n- a.test.js:140\n- b.test.js:133' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId } = start(lead, { specPath: spec });
    await ended(loopId);
    await settle(lead);
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.endedReason], ['failed', 'builder_failed']);
    const mail = runtime.orchestration.inbox(lead.id).at(-1)?.body ?? '';
    assert.match(mail, /The builder reported that it could not do it\. What it said:\nStopped before changing anything: three earlier tests assert the `MC` button is disabled\.\n- a\.test\.js:140\n- b\.test\.js:133\n\nThis is the cause: read it before trying again/);
    await waitFor('the slice to say why', () => runtime.sliceRecords.get(repo, spec)?.state === 'failed');
    assert.equal(runtime.sliceRecords.get(repo, spec)?.reason, 'its builder could not finish it: Stopped before changing anything: three earlier tests assert the MC button is disabled');
  });

  test('a milestone whose early slices were ticked off before Relay kept a record of each slice is finished, and merged, when the rest are done', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 8 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    const [old, spec, unticked] = ['.relay/milestones/v1/01-old.md', '.relay/milestones/v1/02-parser.md', '.relay/milestones/v1/03-never.md'];
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [old, spec], ticked: [old] }];
    runtime = await world.start();
    const lead = await open();
    start(lead, { specPath: spec });
    await waitFor('the milestone to be merged', () => runtime.milestones.get(repo, 'v1')?.state === 'done', 20000);
    assert.match(read('a.txt'), /^built by /);
    // One that has no record and is not ticked off is not done: its milestone waits for it
    assert.equal(runtime.milestones.finished({ ...(runtime.milestones.get(repo, 'v1') as object), key: 'v2' } as never), false);
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [old, spec, unticked], ticked: [old] }];
    assert.equal(runtime.milestones.finished(runtime.milestones.get(repo, 'v1') as never), false);
  });

  test('a reviewer that ends its turn without reporting is told so once, and carries on: its review is not lost', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 4 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    // It leaves something running and ends its turn; told that nothing will wake it, it finishes and reports
    world.agents.Looker = { onDispatch: [{ say: 'Checking that a browser is there.' }], onMail: [{ echoPrompt: true }, report({ verdict: 'approved' })] };
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { reviewers: [{ agent: 'Critic' }, { agent: 'Looker' }] });
    await ended(loopId);
    await settle(lead);
    assert.equal(loopOf(loopId)?.state, 'approved');
    // One review each, both completed: nobody was asked a second time
    assert.deepEqual(runtime.orchestration.listTasks(runId).filter((task) => task.role === 'review').map((task) => task.state), ['completed', 'completed']);
    const looker = runtime.journal.listSessions().find((session) => session.agentName === 'Looker') as Session;
    assert.match(runtime.journal.listItems(looker.id).map((item) => String(item.payload.text ?? '')).join('\n'), /\[not_finished\] You ended your turn without reporting\nrun: \S+\ntask: \S+\ndispatch: \S+\n\nYour task "Review: Add the parser \(round 1\)" is still yours, and nothing here wakes you later.*call report_done once with the task and dispatch above, and your verdict\./s);
    assert.equal(world.logged.filter((line) => line.event === 'dispatch.nudged').length, 1);
  });

  test('a reviewer that ends without a verdict is asked again by itself: one that already approved the same files is not', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 6 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    // Looker's first go ends with no report (its turn ended while it was still setting up); asked again, it approves
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-first-')), 'asked');
    world.agents.Looker = { onDispatch: [{ first: marker, say: 'Checking that a browser is there.' }, { later: marker, ...report({ verdict: 'approved' }) }] };
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { reviewers: [{ agent: 'Critic' }, { agent: 'Looker' }] });
    await ended(loopId);
    await settle(lead);
    assert.equal(loopOf(loopId)?.state, 'approved');
    const reviews = runtime.orchestration.listTasks(runId).filter((task) => task.role === 'review');
    const by = (agent: string) => reviews.filter((task) => runtime.orchestration.listDispatches(task.id).some((dispatch) => dispatch.agentName === agent)).map((task) => task.state);
    // Critic reviewed once; Looker twice (the first with no verdict)
    assert.deepEqual([by('Critic'), by('Looker')], [['completed'], ['failed', 'completed']]);
    // The tests, which passed on these files, were not run a second time
    assert.equal(runtime.orchestration.listChecks(runId).length, 1);
    assert.deepEqual(runtime.orchestration.listReviews(runId).map((review) => [review.reviewerAgent, review.verdict]).sort(), [['Critic', 'approved'], ['Looker', 'approved'], ['Looker', 'failed']]);
  });

  test('a finished milestone is not held up by Relay\'s folder: a slice\'s edit there goes to the project\'s own unless that moved on since, and the project\'s is kept committed by Relay', async () => {
    const topic = '.relay/knowledge/sums/sums.md';
    fs.mkdirSync(path.join(repo, path.dirname(topic)), { recursive: true });
    fs.writeFileSync(path.join(repo, topic), 'one\ntwo\nthree\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'a topic');
    world.commands = new ScriptedCommands(Array.from({ length: 8 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/01-sums.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec] }];
    // The slice's job rewrites the topic's second line; so did an earlier knowledge update, left uncommitted in the project
    world.agents.Second = { onDispatch: [{ write: { path: topic, text: 'one\nfrom the slice\nthree\n' } }, report({ files: [topic] })] };
    runtime = await world.start();
    const lead = await open();
    fs.writeFileSync(path.join(repo, topic), 'one\nfrom before\nthree\n');
    start(lead, { title: 'Sums', builder: 'Second', specPath: spec });
    await waitFor('the milestone to be merged', () => runtime.milestones.get(repo, 'v1')?.state === 'done' || runtime.milestones.get(repo, 'v1')?.state === 'failed', 20000);
    // Nobody was asked to "commit first", and the milestone is done
    assert.deepEqual([runtime.milestones.get(repo, 'v1')?.state, runtime.milestones.get(repo, 'v1')?.reason ?? null], ['done', null]);
    // Relay's folder was committed as it was before the slice's copy was made ("from before"), so the slice's edit to
    // it went to the project's own, where nothing had changed since
    assert.equal(fs.readFileSync(path.join(repo, topic), 'utf8'), 'one\nfrom the slice\nthree\n');
    assert.match(git('log', '--format=%s', '-8'), /^Relay: keep the project's plans and knowledge$/m);
    for (let tries = 0; tries < 40 && git('status', '--porcelain', '--', topic).trim(); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await runtime.keepRelayFolder();
    }
    assert.equal(git('status', '--porcelain', '--', topic).trim(), '');
    assert.match(git('log', '--format=%s', '-6'), /^Relay: keep the project's plans and knowledge$/m);
  });

  test('main → milestone/<name> → slice/<name>: slices are merged into their milestone\'s branch, never the user\'s folder; the finished milestone is merged into main, after "commit first" when the user\'s changes are in the way', async () => {
    const lines = (...changed: [number, string][]) => ['1', '2', '3', '4', '5', '6', '7'].map((line, at) => changed.find(([index]) => index === at)?.[1] ?? line).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'notes.txt'), lines());
    git('add', '-A');
    git('commit', '-q', '-m', 'notes');
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    const [one, two] = ['.relay/milestones/v1/01-parser.md', '.relay/milestones/v1/02-notes.md'];
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [one, two] }];
    world.agents.Second = { onDispatch: [{ write: { path: 'notes.txt', text: lines([1, 'the slice']) } }, report({ files: ['notes.txt'] })] };
    runtime = await world.start();
    const lead = await open();
    const done = (spec: string) => waitFor(`${spec} to be done`, () => runtime.sliceRecords.get(repo, spec)?.state === 'done', 20000);
    const milestone = () => runtime.milestones.get(repo, 'v1');

    // The first slice: built on slice/01-parser, cut from milestone/v1, and merged back into it
    const first = start(lead, { specPath: one });
    await waitFor('its worktree', () => !!runtime.orchestration.getRun(first.runId)?.worktreeId);
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(first.runId)?.worktreeId as string);
    const home = runtime.worktrees?.get(milestone()?.worktreeId as string);
    assert.deepEqual([copy?.branch, copy?.targetId, home?.branch, home?.kind, milestone()?.baseBranch], ['slice/01-parser', home?.id, 'milestone/v1', 'milestone', 'main']);
    await done(one);
    assert.equal(runtime.sliceRecords.get(repo, one)?.mergedInto, 'milestone/v1');
    // In the milestone's own worktree, and not in the user's folder
    assert.match(fs.readFileSync(path.join(home?.path as string, 'a.txt'), 'utf8'), /^built by /);
    assert.equal(read('a.txt'), 'original\n');
    assert.equal(git('branch', '--list', 'slice/*').trim(), '');
    assert.equal(milestone()?.state, 'open');

    // The user changes a file the second slice also changes, and does not commit it
    fs.writeFileSync(path.join(repo, 'notes.txt'), lines([5, 'yours']));
    const second = start(lead, { title: 'Notes', builder: 'Second', specPath: two });
    await done(two);
    // Every slice is done: the milestone is merged into main by itself, but stops, touching nothing
    await waitFor('the milestone to stop', () => milestone()?.state === 'failed', 20000);
    assert.equal(milestone()?.reason, 'commit first: your uncommitted changes to notes.txt are in the way');
    assert.deepEqual([read('notes.txt'), read('a.txt'), git('stash', 'list').trim()], [lines([5, 'yours']), 'original\n', '']);

    // "Commit and carry on": the user's changes are committed with their message, and the merge carries on by itself
    assert.deepEqual(value((await runtime.request('project.commitFirst', { project: repo, message: 'My notes' })) as Outcome<{ problem: string | null }>), { problem: null });
    await waitFor('the milestone to be merged', () => milestone()?.state === 'done', 20000);
    assert.match(read('a.txt'), /^built by /);
    assert.equal(read('notes.txt'), lines([1, 'the slice'], [5, 'yours']));
    const log = git('log', '--format=%s', '-12');
    assert.match(log, /^Milestone: Version one$/m);
    assert.match(log, /^My notes$/m);
    assert.match(milestone()?.mergeCommit ?? '', /^[0-9a-f]{7,}$/);
    // Nothing is left behind: no milestone or slice branch, no worktree, nothing uncommitted of the work
    assert.equal(git('branch', '--list', 'milestone/*', 'slice/*').trim(), '');
    assert.deepEqual(runtime.worktrees?.list().filter((worktree) => worktree.state === 'ready'), []);
    assert.equal(git('status', '--porcelain', '--', 'a.txt', 'notes.txt').trim(), '');
    assert.equal(runtime.orchestration.landedAt(second.runId) !== null, true);
    const listed = value((await runtime.request('milestones.list', { project: repo })) as Outcome<{ key: string; state: string; branch: string }[]>);
    assert.deepEqual(listed.map((entry) => [entry.key, entry.state, entry.branch]), [['v1', 'done', 'milestone/v1']]);
  });

  test('the whole path: three slices built in parallel, two of them changing the same line, all end done and merged, and the milestone is merged into main, with nothing asked of the user', async () => {
    const lines = (second: string) => `1\n${second}\n3\n`;
    fs.writeFileSync(path.join(repo, 'notes.txt'), lines('2'));
    git('add', '-A');
    git('commit', '-q', '-m', 'notes');
    world.commands = new ScriptedCommands(Array.from({ length: 30 }, () => ({ code: 0 })));
    world.permissions = 'auto';
    world.autoMerge = true;
    const specs = ['.relay/milestones/v1/01-parser.md', '.relay/milestones/v1/02-notes.md', '.relay/milestones/v1/03-more-notes.md'];
    world.milestones = [{ key: 'v1', title: 'Version one', slices: specs }];
    // Second and Third both rewrite line 2 of notes.txt. Asked to settle a clash, each writes the file whole again, without markers
    world.agents.Second = { onDispatch: [{ write: { path: 'notes.txt', text: lines('from Second') } }, report({ files: ['notes.txt'] })] };
    world.agents.Third = { onDispatch: [{ write: { path: 'notes.txt', text: lines('from Third') } }, report({ files: ['notes.txt'] })] };
    runtime = await world.start();
    const lead = await open();
    // All three at once
    const jobs = [start(lead, { specPath: specs[0] }), start(lead, { title: 'Notes', builder: 'Second', specPath: specs[1] }), start(lead, { title: 'More notes', builder: 'Third', specPath: specs[2] })];
    await waitFor('every slice to be done', () => specs.every((spec) => runtime.sliceRecords.get(repo, spec)?.state === 'done'), 60000);
    await waitFor('the milestone to be merged', () => runtime.milestones.get(repo, 'v1')?.state === 'done', 30000);

    // Every slice went through its milestone's branch, and a clash was settled on the way by its builder
    assert.deepEqual(specs.map((spec) => runtime.sliceRecords.get(repo, spec)?.mergedInto), ['milestone/v1', 'milestone/v1', 'milestone/v1']);
    const settled = jobs.flatMap((job) => runtime.orchestration.listTasks(job.runId)).filter((task) => task.title.startsWith('Settle a clash'));
    assert.equal(settled.length, 1);
    assert.deepEqual(runtime.git.list(fs.realpathSync(repo)).filter((action) => /^Settled a clash/.test(action.text)).length, 1);
    assert.deepEqual(specs.flatMap((spec) => runtime.sliceRecords.history(repo, spec)).filter((event) => event.kind === 'clash').map((event) => event.text), ['a clash in notes.txt was settled by its builder']);
    // The shape of it is read back from git: the milestone merged into main, and each slice merged into the milestone
    const graph = await runtime.git.graph(repo);
    const milestoneMerge = graph.find((commit) => commit.subject === 'Milestone: Version one');
    // What one of those commits changed is read back too: the milestone's merge brought both files into main
    const detail = await runtime.git.commit(repo, milestoneMerge?.hash as string);
    assert.deepEqual([detail?.merge, detail?.subject, detail?.files.map((file) => file.path).filter((file) => !file.startsWith('.relay/')).sort()], [true, 'Milestone: Version one', ['a.txt', 'notes.txt']]);
    assert.equal(detail?.files.every((file) => typeof file.added === 'number'), true);
    assert.deepEqual([await runtime.git.commit(repo, '0000000'), await runtime.git.commit(repo, 'not-a-hash; rm -rf')], [undefined, undefined]);
    assert.deepEqual([milestoneMerge?.parents.length, milestoneMerge?.refs, graph.filter((commit) => commit.parents.length === 2).length >= 4, graph.every((commit) => /^[0-9a-f]{40}$/.test(commit.hash) && commit.at > 0)], [2, ['main'], true, true]);
    // In main: the first slice's file, and line 2 as whichever of the two was merged last left it, with no markers
    assert.match(read('a.txt'), /^built by /);
    assert.ok([lines('from Second'), lines('from Third')].includes(read('notes.txt')), read('notes.txt'));
    assert.match(git('log', '--format=%s', '-20'), /^Milestone: Version one$/m);
    // Nothing left behind, and nothing was asked of the user
    assert.equal(git('branch', '--list', 'milestone/*', 'slice/*').trim(), '');
    assert.deepEqual(runtime.worktrees?.list().filter((worktree) => worktree.state === 'ready'), []);
    assert.equal(git('status', '--porcelain', '--', 'a.txt', 'notes.txt').trim(), '');
    assert.equal(world.events('question.asked').length, 0);
  });

  test("the owner's data is backed up, kept to the last 10, and restored: the data as it was just before is backed up first", async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 40 }, () => ({ code: 0 })));
    runtime = await world.start();
    fs.writeFileSync(path.join(repo, '.relay', 'run.json'), JSON.stringify({ start: 'npm start', stop: 'npm stop', content: ['data'] }));
    fs.mkdirSync(path.join(repo, 'data'));
    fs.writeFileSync(path.join(repo, 'data', 'app.db'), 'version one\n');
    const get = async () => value((await runtime.request('product.get', { project: repo })) as Outcome<ProductView>);
    assert.deepEqual(value((await runtime.request('product.backup', { project: repo })) as Outcome<{ problem: string | null }>), { problem: null });
    const first = (await get()).backups?.[0];
    assert.equal(first?.why, 'Backed up when you asked');
    assert.ok((first?.bytes ?? 0) > 0);
    fs.writeFileSync(path.join(repo, 'data', 'app.db'), 'version two, damaged\n');
    assert.deepEqual(value((await runtime.request('product.restore', { project: repo, id: first?.id as string })) as Outcome<{ problem: string | null }>), { problem: null });
    assert.equal(fs.readFileSync(path.join(repo, 'data', 'app.db'), 'utf8'), 'version one\n');
    const after = (await get()).backups ?? [];
    assert.equal(after[0].why, 'Your data as it was before a restore', 'the restore itself can be undone');
    for (let n = 0; n < 12; n++) {
      await runtime.request('product.backup', { project: repo });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal((await get()).backups?.length, 10, 'the last 10 are kept');
  });

  test("Docker Compose's list of services is read as each service's state and port, in either of its formats", () => {
    const lines = '{"Service":"db","State":"running","Publishers":[{"PublishedPort":5432}],"ExitCode":0}\n{"Service":"backup-trial","State":"exited","Publishers":[],"ExitCode":1}\n';
    assert.deepEqual(composeServices(lines), [
      { name: 'db', state: 'running', port: 5432, exitCode: null },
      { name: 'backup-trial', state: 'exited', port: null, exitCode: 1 },
    ]);
    assert.deepEqual(composeServices('[{"Service":"web","State":"running","Publishers":[{"PublishedPort":0},{"PublishedPort":3000}]}]'), [{ name: 'web', state: 'running', port: 3000, exitCode: null }]);
    assert.deepEqual(composeServices('no such service'), []);
  });

  test('the product is run for the owner from its recipe: main, or a milestone\'s work so far on a copy of their content; one at a time; a start that fails says why', async () => {
    const commands = (world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 }))));
    world.permissions = 'auto';
    world.autoMerge = true;
    const spec = '.relay/milestones/v1/01-parser.md';
    world.milestones = [{ key: 'v1', title: 'Version one', slices: [spec, '.relay/milestones/v1/02-later.md'] }];
    runtime = await world.start();
    const get = async () => value((await runtime.request('product.get', { project: repo })) as Outcome<ProductView>);
    // No recipe yet: nothing to run, and that is said
    assert.deepEqual([(await get()).recipe, (await get()).run], [null, null]);
    assert.equal(value((await runtime.request('product.start', { project: repo, target: 'main' })) as Outcome<ProductView>).run?.reason, 'Relay does not know how to run this project yet.');
    // The recipe, as Lead writes it once; and the owner's content, which is not in git
    fs.writeFileSync(path.join(repo, '.relay', 'run.json'), JSON.stringify({ start: 'docker compose up -d', stop: 'docker compose down', url: 'http://localhost:5173', content: ['data', '../outside'] }));
    fs.mkdirSync(path.join(repo, 'data'));
    fs.writeFileSync(path.join(repo, 'data', 'app.db'), 'the real content\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'data/\n');

    // main: from the project's own folder, on the real content
    const main = value((await runtime.request('product.start', { project: repo, target: 'main' })) as Outcome<ProductView>);
    assert.deepEqual([main.run?.state, main.run?.target, main.run?.url, main.run?.copied, main.targets.map((target) => target.key)], ['running', 'main', 'http://localhost:5173', false, ['main']]);
    assert.deepEqual(commands.calls.at(-1), { cwd: repo, command: 'docker compose up -d' });

    // A milestone with work so far: it can be picked, and runs from its own worktree on a copy of the content
    const lead = await open();
    const { loopId } = start(lead, { specPath: spec });
    await ended(loopId);
    await waitFor('the slice to be done', () => runtime.sliceRecords.get(repo, spec)?.state === 'done', 20000);
    assert.deepEqual((await get()).targets, [
      { key: 'main', title: 'main (what is merged)', kind: 'main' },
      { key: 'v1', title: 'Version one (in progress)', kind: 'milestone' },
    ]);
    const before = commands.calls.length;
    const trial = value((await runtime.request('product.start', { project: repo, target: 'v1' })) as Outcome<ProductView>);
    const home = runtime.worktrees?.get(runtime.milestones.get(repo, 'v1')?.worktreeId as string)?.path as string;
    assert.deepEqual([trial.run?.state, trial.run?.target, trial.run?.copied], ['running', 'v1', true]);
    // (what was running is stopped first, where it ran; then the milestone is started in its worktree)
    assert.deepEqual(commands.calls.slice(before), [
      { cwd: repo, command: 'docker compose down' },
      { cwd: home, command: 'docker compose up -d' },
    ]);
    assert.equal(fs.readFileSync(path.join(home, 'data', 'app.db'), 'utf8'), 'the real content\n');
    // The trial run changes its copy; the real content is untouched
    fs.writeFileSync(path.join(home, 'data', 'app.db'), 'changed by unfinished work\n');
    assert.equal(fs.readFileSync(path.join(repo, 'data', 'app.db'), 'utf8'), 'the real content\n');

    // Its address taken by a program left running by hand: not started over it, and who holds it is said
    assert.equal(value((await runtime.request('product.stop', { project: repo })) as Outcome<ProductView>).run?.state, 'stopped');
    world.ports[5173] = { pid: '695', command: 'Python' };
    const calls = commands.calls.length;
    const taken = value((await runtime.request('product.start', { project: repo, target: 'main' })) as Outcome<ProductView>);
    assert.deepEqual([taken.run?.state, taken.run?.reason], ['failed', 'port 5173 is already in use by another program (Python, process 695). Stop that program, then start this again']);
    assert.ok(!commands.calls.slice(calls).some((call) => call.command === 'docker compose up -d'), 'its start command is not run');
    delete world.ports[5173];

    // Stopped; and a start that fails says why in a line, with its output kept to read
    assert.equal(value((await runtime.request('product.stop', { project: repo })) as Outcome<ProductView>).run?.state, 'stopped');
    world.commands = undefined;
    commands.calls.length = 0;
    (commands as unknown as { results: { code: number; tail: string }[] }).results = [{ code: 1, tail: 'Pulling images\nError: port 5173 is already allocated.\n' }];
    const failed = value((await runtime.request('product.start', { project: repo, target: 'main' })) as Outcome<ProductView>);
    assert.deepEqual([failed.run?.state, failed.run?.reason], ['failed', 'Error: port 5173 is already allocated']);
    assert.match(value((await runtime.request('product.log', { project: repo })) as Outcome<{ log: string }>).log, /Pulling images/);
  });

  test('a reviewer required by a path rule is added, with the rule that asked for them', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }]);
    world.agents.Security = { onDispatch: [report({ verdict: 'approved' })] };
    world.requiredReviewers = (files) => (files.includes('a.txt') ? [{ agent: 'Security', reason: 'pack "auth" requires Security for a.txt' }] : []);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await allowCheck(lead);
    await ended(loopId);
    assert.deepEqual(runtime.orchestration.listReviews(runId).map((review) => [review.reviewerAgent, review.verdict, review.reason]).sort(), [
      ['Critic', 'approved', 'named by the coordinator'],
      ['Security', 'approved', 'pack "auth" requires Security for a.txt'],
    ]);
    assert.match(receiptOf(loopId), /\| Security \| all \| approved \| 1 \| yes \| pack "auth" requires Security for a\.txt \|/);
  });

  test('restarting a failed slice gives the new run the previous failure', async () => {
    world.commands = new ScriptedCommands([{ code: 1, tail: '  7 passing\n  2 failing\n' }]);
    runtime = await world.start();
    const spec = '.relay/milestones/v1/parser.md';
    const first = value(await runtime.slices.start({ specPath: spec, cwd: repo, agentName: 'Lead' }));
    const kickoff = (session: Session) => String(runtime.journal.listItems(session.id).find((item) => item.kind === 'user_message')?.payload.text);
    assert.equal(kickoff(first.session).includes('earlier run'), false);
    assert.match(kickoff(first.session), new RegExp(`^Build the roadmap slice specified in ${spec.replace(/\./g, '\\.')}\\.\\n[\\s\\S]*run: ${first.runId}`));
    const { loopId } = start(first.session, { runId: first.runId, maxRounds: 1 });
    await allowCheck(first.session);
    await ended(loopId);
    await settle(first.session);

    const second = value(await runtime.slices.start({ specPath: spec, cwd: repo, agentName: 'Lead' }));
    assert.notEqual(second.runId, first.runId);
    const told = kickoff(second.session);
    assert.ok(told.includes(`An earlier run of this slice (${first.runId}) did not end approved: the run is active, its review loop ended changes_needed (rounds) after 1 round.`), told);
    assert.ok(told.includes(`Its receipt: ${loopOf(loopId)?.receiptPath}`));
    assert.ok(told.includes('Its last project check failed: `./run-checks` (exit code 1, 2 failed and 7 passed).'));
    assert.equal(runtime.orchestration.getRun(second.runId)?.specPath, spec);
  });

  test('the owner stops a build: it is stopped, not failed, and its next build carries on in the same copy, from its work', async () => {
    world.agents.Coder.onDispatch = [{ write: { path: 'half.txt', text: 'half done\n' } }, { wait: 60_000 }];
    runtime = await world.start();
    const spec = '.relay/milestones/v1/parser.md';
    const first = value(await runtime.slices.start({ specPath: spec, cwd: repo, agentName: 'Lead' }));
    start(first.session, { runId: first.runId, maxRounds: 1 });
    const copyOf = (runId: string) => runtime.orchestration.getRun(runId)?.worktreeId ?? undefined;
    await waitFor('the half-done work in its copy', () => {
      const id = copyOf(first.runId);
      const copy = id ? runtime.worktrees?.get(id) : undefined;
      return !!copy && fs.existsSync(path.join(copy.path, 'half.txt'));
    });
    runtime.sliceRecords.sync();
    const stop = async () => {
      const answer = await runtime.request('slice.stop', { project: repo, specPath: spec });
      return answer.ok ? answer.value.problem : `refused: ${answer.error.issues.join(' ')}`;
    };
    assert.equal(await stop(), null);
    assert.deepEqual([runtime.sliceRecords.get(repo, spec)?.state, runtime.orchestration.getRun(first.runId)?.state], ['stopped', 'stopped']);
    // (stopped again: there is nothing under way to stop)
    assert.match(String(await stop()), /not being built/);
    const kept = copyOf(first.runId) as string;
    const second = value(await runtime.slices.start({ specPath: spec, cwd: repo, agentName: 'Lead' }));
    assert.equal(copyOf(second.runId), kept, 'the new build works in the copy that holds the stopped work');
    assert.equal(runtime.worktrees?.get(kept)?.runId, second.runId);
    const told = String(runtime.journal.listItems(second.session.id).find((item) => item.kind === 'user_message')?.payload.text);
    assert.ok(told.includes('carry on from what is there'), told);
    await runtime.orchestrator.stopRun(second.runId);
  });

  test('a spec sign-off collects each reviewer\'s verdict on the spec as it was read', async () => {
    world.agents.Security = { onDispatch: [report({ verdict: 'changes_needed', summary: 'No acceptance item covers failed logins.' })] };
    runtime = await world.start();
    fs.mkdirSync(path.join(repo, '.relay', 'milestones'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.relay', 'milestones', 'login.md'), '# Login\n\n- [ ] users can log in\n');
    const lead = await open();
    const refused = await callTool(runtime.tools, lead.id, 'spec_signoff_start', { specPath: '../outside.md', reviewers: ['Critic'] });
    assert.deepEqual(refused, { text: 'Refused: there is no spec at ../outside.md in this project', isError: true });
    const started = await callTool(runtime.tools, lead.id, 'spec_signoff_start', { specPath: '.relay/milestones/login.md', reviewers: ['Critic', 'Security'] });
    assert.equal(started.isError, false);
    const { loopId, runId } = JSON.parse(started.text) as { loopId: string; runId: string };
    await ended(loopId);
    await settle(lead);
    assert.deepEqual([loopOf(loopId)?.kind, loopOf(loopId)?.state], ['spec_signoff', 'changes_needed']);
    const reviews = runtime.orchestration.listReviews(runId);
    assert.deepEqual(reviews.map((review) => [review.reviewerAgent, review.shard, review.verdict]), [
      ['Critic', 'spec', 'approved'],
      ['Security', 'spec', 'changes_needed'],
    ]);
    assert.match(reviews[0].treeStamp, /^\d+c#[0-9a-f]{8}$/);
    const [mail] = runtime.orchestration.inbox(lead.id);
    assert.equal(mail.subject, 'Spec sign-off asks for changes: .relay/milestones/login.md');
    assert.ok(mail.body.includes('From Security: No acceptance item covers failed logins.'));
    // The reviewers read the spec where it is: no worktree was made for a sign-off
    assert.equal(runtime.worktrees?.list().length, 0);
  });

  test('check_start, write_report and roadmap_status return at once; the check\'s result arrives as mail', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '4 passing' }]);
    runtime = await world.start();
    const lead = await open();
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'check me' })) as { runId: string };
    runtime.consents.set((await import('../store/Consents')).Consents.commandKey('check', repo, './run-checks'), 'Run the check', 'allow');
    assert.match((await callTool(runtime.tools, lead.id, 'check_start', { runId })).text, /"state":"started"/);
    await waitFor('the result', () => runtime.orchestration.inbox(lead.id).length === 1);
    const [mail] = runtime.orchestration.inbox(lead.id);
    assert.deepEqual([mail.subject, mail.payload?.state], ['Project check: passed', 'passed']);

    const written = JSON.parse((await callTool(runtime.tools, lead.id, 'write_report', { title: 'Parser findings', content: 'It works.' })).text) as { path: string };
    const again = JSON.parse((await callTool(runtime.tools, lead.id, 'write_report', { title: 'Parser findings', content: 'Second.' })).text) as { path: string };
    assert.ok(written.path.endsWith('-parser-findings.md') && again.path.endsWith('-parser-findings-2.md'));
    assert.match(fs.readFileSync(written.path, 'utf8'), /^---\ntitle: "Parser findings"\ndate: \d{4}-\d\d-\d\d\nkind: report\nauthor: "Lead"\n---\n\nIt works\.\n$/);
    assert.deepEqual(JSON.parse((await callTool(runtime.tools, lead.id, 'roadmap_status', {})).text), { roadmap: 'Milestone v1: 2 slices' });
  });

  test('after a restart, a worker that had asked something and was waiting for the answer is not cut off: it keeps its task', async () => {
    runtime = world.open();
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    const builder = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: repo, parentSessionId: lead.id });
    runtime.journal.setSessionState(lead.id, 'idle');
    runtime.journal.setSessionState(builder.id, 'idle');
    const run = runtime.orchestration.createRun({ objective: 'o', coordinatorSessionId: lead.id });
    const task = runtime.orchestration.createTask({ runId: run.id, title: 'build', spec: 's', role: 'build' });
    runtime.orchestration.setTaskState(task.id, 'ready');
    runtime.orchestration.setTaskState(task.id, 'dispatched');
    const dispatch = value(runtime.orchestration.createDispatch({ taskId: task.id, agentName: 'Coder', sessionId: builder.id }));
    runtime.orchestration.setDispatchState(dispatch.id, 'ready');
    // It worked, asked Lead which way to go, and ended its turn: nothing of it was running when the window closed
    const turn = value(runtime.journal.createTurn({ sessionId: builder.id, source: 'dispatch' }));
    runtime.journal.setTurnState(turn.id, 'running');
    runtime.journal.setTurnState(turn.id, 'ended', { stopReason: 'end_turn' });
    runtime.orchestration.sendMessage({ runId: run.id, from: builder.id, to: lead.id, type: 'question', subject: 'Question about: build', body: 'Which way?', payload: { taskId: task.id, dispatchId: dispatch.id } });
    runtime.close();

    const next = world.open();
    await next.start();
    assert.deepEqual([next.orchestration.getDispatch(dispatch.id)?.state, next.orchestration.getTask(task.id)?.state], ['ready', 'dispatched']);
    assert.deepEqual(next.orchestration.inbox(lead.id).map((mail) => mail.type), ['question'], 'nobody is told it was interrupted');
    next.close();
  });

  test('after a restart, a chat that was waiting on the owner (its reply had finished) is not told it was cut off', async () => {
    world.continueAfterRestart = true;
    runtime = world.open();
    const chat = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    runtime.journal.setSessionState(chat.id, 'idle');
    // It asked the owner something through a tool, and its reply ended: the question outlives the turn
    const turn = value(runtime.journal.createTurn({ sessionId: chat.id, source: 'user' }));
    runtime.journal.setTurnState(turn.id, 'running');
    runtime.journal.setTurnState(turn.id, 'ended', { stopReason: 'end_turn' });
    runtime.journal.setSessionState(chat.id, 'needs_user');
    runtime.close();

    const next = world.open();
    await next.start();
    const items = next.journal.listItems(chat.id);
    assert.equal(items.some((item) => item.kind === 'notice' && item.payload.noticeKind === 'continued_after_restart'), false, 'not carried on as if cut off');
    assert.equal(next.journal.listTurns(chat.id).length, 1, 'no "[restart] You were cut off" message was sent');
    next.close();
    world.continueAfterRestart = false;
  });

  test('after a restart, work that was under way is abandoned and said so; nothing is left looking as if it runs', async () => {
    runtime = world.open();
    // The rows a host leaves when it dies mid-loop: a builder on a task, a loop running (no runner is started here)
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    const builder = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: repo, parentSessionId: lead.id });
    runtime.journal.setSessionState(lead.id, 'idle');
    runtime.journal.setSessionState(builder.id, 'idle');
    runtime.journal.setSessionState(builder.id, 'working');
    const run = runtime.orchestration.createRun({ objective: 'o', coordinatorSessionId: lead.id });
    const task = runtime.orchestration.createTask({ runId: run.id, title: 'build', spec: 's', role: 'build' });
    runtime.orchestration.setTaskState(task.id, 'ready');
    runtime.orchestration.setTaskState(task.id, 'dispatched');
    const dispatch = value(runtime.orchestration.createDispatch({ taskId: task.id, agentName: 'Coder', sessionId: builder.id }));
    runtime.orchestration.setDispatchState(dispatch.id, 'ready');
    const done = runtime.orchestration.createTask({ runId: run.id, title: 'earlier', spec: 's', role: 'build' });
    runtime.orchestration.setTaskState(done.id, 'ready');
    runtime.orchestration.setTaskState(done.id, 'dispatched');
    runtime.orchestration.setTaskState(done.id, 'completed');
    const loop = runtime.orchestration.createLoop({ runId: run.id, callerSessionId: lead.id, kind: 'review_loop', title: 't', maxRounds: 3, config: {} });
    runtime.close();

    const next = world.open();
    await next.start();
    assert.deepEqual([next.orchestration.getLoop(loop.id)?.state, next.orchestration.getLoop(loop.id)?.endedReason], ['interrupted', 'host_restart']);
    assert.deepEqual([next.orchestration.getDispatch(dispatch.id)?.state, next.orchestration.getDispatch(dispatch.id)?.lastError], ['abandoned', 'host_restart']);
    assert.deepEqual(next.orchestration.listTasks(run.id).map((entry) => [entry.title, entry.state, entry.result?.reason]), [
      ['build', 'failed', 'interrupted'],
      ['earlier', 'completed', undefined],
    ]);
    assert.equal(next.journal.getSession(builder.id)?.state, 'interrupted');
    // The coordinator is written to; it reads the mail when the user resumes it
    const [mail] = next.orchestration.inbox(lead.id);
    assert.deepEqual([mail.type, mail.payload?.reason, mail.deliveredAt], ['escalation', 'interrupted', null]);
    assert.equal(next.orchestration.getRun(run.id)?.state, 'active');
    // A second start finds nothing more to do
    next.close();
    const third = world.open();
    await third.start();
    assert.equal(third.orchestration.inbox(lead.id).length, 1);
  });

  test('the verdict is one computation: a split verdict is changes needed, and the receipt\'s header matches its table', async () => {
    const review = (more: Partial<Review>): Review => ({ id: 'r', runId: 'run', dispatchId: null, reviewerAgent: 'Critic', shard: '', round: 1, verdict: 'approved', treeStamp: 'T', reason: null, createdAt: 0, ...more });
    const check = (more: Partial<Check>): Check => ({ id: 'c', runId: 'run', command: 'npm test', treeStamp: 'T', state: 'passed', exitCode: 0, passCount: 1, failCount: 0, startedAt: 0, endedAt: 1, ...more });
    const required = [{ agent: 'Critic', shard: '', reason: 'named' }];
    const verdictOf = (reviews: Review[], checks: Check[] = [check({})], needed = required, stamp = 'T') => loopVerdict({ reviews, checks, required: needed, stamp, checkRequired: true }).verdict;

    assert.equal(verdictOf([review({})]), 'approved');
    // Two critics of the same name answered in the same round and disagree
    assert.equal(verdictOf([review({}), review({ id: 'r2', verdict: 'changes_needed' })]), 'changes_needed');
    // The same reviewer on two parts: both must approve
    const parts = [{ agent: 'Critic', shard: 'ui', reason: 'named' }, { agent: 'Critic', shard: 'api', reason: 'named' }];
    assert.equal(verdictOf([review({ shard: 'ui' }), review({ shard: 'api', verdict: 'changes_needed' })], undefined, parts), 'changes_needed');
    assert.equal(verdictOf([review({ shard: 'ui' })], undefined, parts), 'changes_needed');
    assert.equal(verdictOf([review({ shard: 'ui' }), review({ shard: 'api' })], undefined, parts), 'approved');
    // A later round replaces an earlier one, for that reviewer only
    assert.equal(verdictOf([review({ verdict: 'changes_needed' }), review({ round: 2 })]), 'approved');
    // An approval of an earlier tree, or a check on another tree or a failed one, approves nothing
    assert.equal(verdictOf([review({ treeStamp: 'OLD' })]), 'changes_needed');
    assert.equal(verdictOf([review({})], [check({ treeStamp: 'OLD' })]), 'changes_needed');
    assert.equal(verdictOf([review({})], [check({ state: 'failed', exitCode: 1 })]), 'changes_needed');
    assert.equal(verdictOf([]), 'unreviewed');

    runtime = await world.start();
    const split = loopVerdict({ reviews: [review({}), review({ id: 'r2', verdict: 'changes_needed' })], checks: [check({})], required, stamp: 'T', checkRequired: true });
    const data: ReceiptData = { title: 'Run receipt: x', date: '2026-11-19', spec: 'x.md', runId: 'run', baseSha: undefined, headSha: undefined, verdict: split, rounds: 1, endedReason: null, checks: [check({})], filesInside: ['a.ts'], filesOutside: ['docs/b.md'], lanes: ['*.ts'], stalePacks: ['chat'] };
    const text = runtime.receipts.render(data);
    assert.equal(front(text, 'verdict'), 'changes-needed');
    assert.match(text, /\| Verdict \| changes-needed \|/);
    assert.match(text, /\| Critic \| all \| changes-needed \| 1 \| yes \| named \|/);
    assert.equal(text.includes('approved'), false);
    assert.match(text, /## Changed outside the task's lanes \(\*\.ts\)\n\n\| File \|\n\| --- \|\n\| `docs\/b\.md` \|/);
    assert.equal(front(text, 'stale-packs'), '[chat]');
  });

  test('a project Relay has no test command for is never said to be tested: the agent in charge, the builder and the user are each told so', async () => {
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n');
    git('commit', '-q', '-am', 'no check command');
    runtime = await world.start();
    const lead = await open();
    const started = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string; tests: string; next: string };
    // The agent in charge is told at once, in what the tool gives back
    assert.match(started.tests, /Relay knows no test command for this project, so it will NOT run tests\. Do not tell the user it will\./);
    assert.equal(started.next.includes('project check'), false);
    // The user reads it in the chat
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.payload.noticeKind === 'no_check').map((item) => String(item.payload.text)), ['Relay knows no command that runs this project\'s tests, so it will not test this build itself. Set one on the Roadmap in Relay ("Set the test command"), and later builds are tested.']);
    await ended(started.loopId);
    await settle(lead);
    // The builder was told to run what it needs and say what it ran; nobody was told Relay runs the tests
    const [build] = runtime.orchestration.listRunDispatches(started.runId);
    const told = runtime.journal.listItems(build.sessionId as string).map((item) => String(item.payload.text ?? '')).join('\n');
    assert.match(told, /Relay knows no command that runs this project's tests, so it will not run any\. Run the tests that cover your change yourself/);
    assert.equal(told.includes('Relay runs the project check itself'), false);
    assert.deepEqual([runtime.orchestration.listChecks(started.runId).length, loopOf(started.loopId)?.state], [0, 'approved']);
    assert.equal(front(receiptOf(started.loopId), 'check-passed'), 'none');
  });

  test('the agent in charge can name the test command for a project Relay cannot work it out for; the user is still asked before it runs', async () => {
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n');
    git('commit', '-q', '-am', 'no check command');
    world.commands = new ScriptedCommands([{ code: 0, tail: '  7 passing\n' }]);
    runtime = await world.start();
    const lead = await open();
    const started = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], check: 'node --test calculator/' })) as { loopId: string; runId: string; tests: string };
    assert.equal(started.tests, 'Relay will run `node --test calculator/` after each build.');
    assert.equal(runtime.journal.listItems(lead.id).some((item) => item.payload.noticeKind === 'no_check'), false);
    await allowCheck(lead, 'once');
    await ended(started.loopId);
    await settle(lead);
    assert.deepEqual(runtime.orchestration.listChecks(started.runId).map((check) => [check.command, check.state, check.passCount]), [['node --test calculator/', 'passed', 7]]);
    assert.equal(loopOf(started.loopId)?.state, 'approved');
  });

  test('a chat\'s job that clashes with work added before it: its builder settles the clash in its own copy, the tests run again, and it is added with nothing asked of the owner', async () => {
    world.agents.Third = { onDispatch: [{ write: { path: 'a.txt', text: 'third wants this line\n' } }, report({ files: ['a.txt'] })] };
    world.commands = new ScriptedCommands([{ code: 0 }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const one = start(lead);
    const three = start(lead, { title: 'Change a again', builder: 'Third' });
    await Promise.all([ended(one.loopId), ended(three.loopId)]);
    await settle(lead);
    assert.equal((await runtime.land(one.runId)).state, 'added');
    const third = await runtime.land(three.runId);
    assert.deepEqual([third.state, read('a.txt')], ['added', 'third wants this line\n']);
    // (its builder was given the clash to settle, in the job's own copy)
    assert.equal(runtime.orchestration.listTasks(three.runId).some((task) => /clash/i.test(task.title)), true);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false);
  });

  test('builds that ran side by side are added to the project one at a time: each is combined with what came before and tested again; a clash stops with nothing lost', async () => {
    // Three builders, each in its own copy of the project: two change different files, the third changes the first one's file
    world.agents.Second = { onDispatch: [{ write: { path: 'b.txt', text: 'second\n' } }, report({ files: ['b.txt'] })] };
    world.agents.Third = { onDispatch: [{ write: { path: 'a.txt', text: 'third wants this line\n' } }, report({ files: ['a.txt'] })] };
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 0 }, { code: 0, tail: '  9 passing\n' }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const one = start(lead);
    const two = start(lead, { title: 'Add b', builder: 'Second' });
    const three = start(lead, { title: 'Change a again', builder: 'Third' });
    await Promise.all([ended(one.loopId), ended(two.loopId), ended(three.loopId)]);
    await settle(lead);
    assert.deepEqual([one, two, three].map((job) => loopOf(job.loopId)?.state), ['approved', 'approved', 'approved']);
    // (with no builder on record to settle a clash, as for work built without one: a clash stops, and nothing is lost)
    (runtime as unknown as { builderOf: () => undefined }).builderOf = () => undefined;
    // Nothing has reached the project yet: each job's work is on its own branch
    assert.deepEqual([read('a.txt'), fs.existsSync(path.join(repo, 'b.txt'))], ['original\n', false]);
    const land = async (runId: string) => value(await runtime.request('run.land', { runId }) as Outcome<{ state: string; files: string[]; text: string }>);
    // The first goes straight in: the project has not moved since it began, so its tests still stand
    const first = await land(one.runId);
    assert.deepEqual([first.state, first.files, read('a.txt').startsWith('built by ')], ['added', ['a.txt'], true]);
    // The job records it, and is over
    assert.deepEqual([runtime.orchestration.getRun(one.runId)?.state, typeof runtime.orchestration.landedAt(one.runId), runtime.orchestration.landingOf(one.runId)], ['completed', 'number', null]);
    const checksBefore = runtime.orchestration.listChecks(two.runId).length;
    // The second is combined with the first in its own copy, tested again there, and only then added
    const second = await land(two.runId);
    assert.deepEqual([second.state, read('b.txt'), read('a.txt').startsWith('built by ')], ['added', 'second\n', true]);
    // Their receipts are in Relay's folder, kept committed by Relay itself: nothing of Relay's is left as a change of the user's
    for (let tries = 0; tries < 40 && git('status', '--porcelain', '--', '.relay').trim(); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await runtime.keepRelayFolder();
    }
    assert.equal(git('status', '--porcelain', '--', '.relay').trim(), '', 'no receipt left behind, not committed');
    assert.equal(git('ls-files', '.relay/reports').trim().split('\n').filter(Boolean).length >= 2, true);
    assert.equal(runtime.orchestration.listChecks(two.runId).length, checksBefore + 1);
    // The third changed a file the first also changed: it is stopped, the files are named, and the project is as it was
    const third = await land(three.runId);
    assert.deepEqual([third.state, third.files], ['clash', ['a.txt']]);
    // (the clash is recorded with the job, which stays open to be fixed)
    assert.deepEqual([runtime.orchestration.landingOf(three.runId)?.state, runtime.orchestration.getRun(three.runId)?.state], ['clash', 'active']);
    assert.equal(read('a.txt').startsWith('built by '), true);
    // (no merge is left half-done in the project: only Relay's own job reports are new there)
    assert.equal(git('status', '--porcelain', '--', 'a.txt', 'b.txt').trim(), '');
    assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false);
    // Its work is still whole on its own branch, and its copy is left clean for an agent to resolve the clash in
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(three.runId)?.worktreeId as string);
    assert.equal(copy?.state, 'ready');
    assert.equal(fs.readFileSync(path.join(copy?.path as string, 'a.txt'), 'utf8'), 'third wants this line\n');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: copy?.path, encoding: 'utf8' }).trim(), '');
    // Adding the same job twice changes nothing; the copies of the jobs that were added are gone
    assert.equal((await land(one.runId)).state, 'nothing');
    assert.equal(runtime.worktrees?.get(runtime.orchestration.getRun(one.runId)?.worktreeId as string)?.state, 'removed');
  });

  test('a file of the user\'s own, not in git, in the way of a job\'s new file: nothing is added, and the file is named with what to do', async () => {
    world.agents.Second = { onDispatch: [{ write: { path: 'b.txt', text: 'from the job\n' } }, report({ files: ['b.txt'] })] };
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const job = start(lead, { title: 'Add b', builder: 'Second' });
    await ended(job.loopId);
    // (the same file, made in the project folder too, and never committed)
    fs.writeFileSync(path.join(repo, 'b.txt'), 'the user\'s own\n');
    const landed = value(await runtime.request('run.land', { runId: job.runId }) as Outcome<{ state: string; files: string[]; text: string }>);
    assert.deepEqual([landed.state, landed.files], ['in_the_way', ['b.txt']]);
    assert.equal(landed.text, "Your project folder already has a file of your own by that name, not in git, that differs from the job's.");
    assert.equal(read('b.txt'), 'the user\'s own\n');
    assert.deepEqual([runtime.orchestration.landingOf(job.runId)?.state, runtime.orchestration.landingOf(job.runId)?.files], ['in_the_way', ['b.txt']]);
    // What Relay proposes: the user's file kept in a named stash, the job's work added, the stash given back to bring it back
    const aside = value(await runtime.request('run.land', { runId: job.runId, setAside: true }) as Outcome<{ state: string; setAside?: { stash: string; label: string; files: string[] } }>);
    assert.deepEqual([aside.state, aside.setAside?.files, read('b.txt')], ['added', ['b.txt'], 'from the job\n']);
    assert.equal(git('show', `${aside.setAside?.stash}^3:b.txt`), 'the user\'s own\n');
    assert.match(git('stash', 'list'), /Relay: your changes to b\.txt, kept aside while adding/);
    assert.equal(runtime.orchestration.landingOf(job.runId), null);
  });

  test('a file the user already has, exactly as the job adds it, is not in the way: the work is added', async () => {
    world.agents.Second = { onDispatch: [{ write: { path: 'b.txt', text: 'from the job\n' } }, report({ files: ['b.txt'] })] };
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const job = start(lead, { title: 'Add b', builder: 'Second' });
    await ended(job.loopId);
    // (copied into the project already, by an agent or by hand, before the work was added)
    fs.writeFileSync(path.join(repo, 'b.txt'), 'from the job\n');
    const landed = value(await runtime.request('run.land', { runId: job.runId }) as Outcome<{ state: string; files: string[] }>);
    assert.equal(landed.state, 'added');
    assert.equal(read('b.txt'), 'from the job\n');
    assert.equal(git('status', '--porcelain', '--', 'b.txt').trim(), '');
  });

  test('an agent in a job\'s copy that writes in the project folder: what its steps named is moved into its copy and the project put back; anything else is left alone', async () => {
    const out = path.join(repo, 'docs', 'features.pdf');
    const other = path.join(repo, 'notes.txt');
    world.agents.Coder.onDispatch = [
      { tool: { id: 't1', title: `chrome --headless --print-to-pdf=${out} page.html`, kind: 'execute', status: 'completed' } },
      { write: { path: out, text: 'the pdf\n' } },
      { write: { path: other, text: 'not named by any step\n' } },
      { write: { path: 'a.txt', text: 'built\n' } },
      report({ files: ['a.txt'] }),
    ];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    world.commands = new ScriptedCommands([{ code: 0 }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const job = start(lead);
    await ended(job.loopId);
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(job.runId)?.worktreeId as string)?.path as string;
    assert.equal(fs.existsSync(out), false, 'the project is as it was');
    assert.equal(fs.readFileSync(path.join(copy, 'docs', 'features.pdf'), 'utf8'), 'the pdf\n');
    assert.equal(fs.readFileSync(other, 'utf8'), 'not named by any step\n');
    const coder = runtime.journal.listSessions().find((session) => session.agentName === 'Coder') as Session;
    assert.deepEqual(runtime.journal.listItems(coder.id).filter((item) => item.payload.noticeKind === 'outside_copy').map((item) => item.payload.files), [['docs/features.pdf']]);
    assert.equal(world.warnings('session.wrote_outside_copy').length, 1);
  });

  test('while a job\'s work is being added, no new work starts in its copy; a task\'s way of starting is kept for a restart', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    const run = runtime.orchestration.getRun(runId) as NonNullable<ReturnType<typeof runtime.orchestration.getRun>>;
    runtime.orchestrator.landing.add(runId);
    const refused = runtime.orchestrator.startTask(run, { title: 'One more thing', spec: 'x', role: 'other', agent: 'Coder' });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? '' : refused.detail ?? '', /being added to the project right now/);
    runtime.orchestrator.landing.delete(runId);
    const asked = value(runtime.orchestrator.startTask(run, { title: 'Look only', spec: 'x', role: 'other', agent: 'Critic', lookOnly: true }));
    assert.deepEqual(runtime.orchestration.taskOptions(asked.taskId), { lookOnly: true });
  });

  test('a job is not added to the project while a knowledge check still works in its copy: adding waits, and the check\'s edit goes in with the code', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }]);
    world.permissions = 'auto';
    const done: string[] = [];
    world.upkeepHost = {
      afterJob: async () => ({ mode: 'automatic', fixed: [], tasks: [{ topic: 'ingest', kind: 'quick', agent: 'Docs', title: 'Knowledge: quick check of Ingest', spec: 'Check the topic.', dir: '.relay/knowledge' }] }),
      finished: async ({ result }) => void done.push(result),
      resultOf: (reply) => (/RESULT: updated/.test(reply) ? 'updated' : undefined),
    };
    // A slow check: still at work when the job is asked to be added
    world.agents.Docs = { onDispatch: [{ wait: 1500 }, { write: { path: '.relay/knowledge/ingest/overview.md', text: 'now true\n' } }, report({ summary: 'Corrected.\nRESULT: updated' })] };
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    await waitFor('the check to be at work', () => runtime.orchestration.listRunDispatches(runId).some((dispatch) => dispatch.agentName === 'Docs' && dispatch.state === 'ready'));
    const landed = value(await runtime.request('run.land', { runId }) as Outcome<{ state: string; files: string[] }>);
    assert.deepEqual(done, ['updated']);
    assert.equal(landed.state, 'added');
    assert.equal(read('.relay/knowledge/ingest/overview.md'), 'now true\n');
    assert.equal(runtime.journal.listSessions().filter((session) => session.agentName === 'Docs').every((session) => runtime.journal.listTurns(session.id).every((turn) => turn.state === 'ended')), true);
  });

  test('work whose tests failed once combined is tested again before any later attempt to add it; a merge of the user\'s own is never touched', async () => {
    world.agents.Second = { onDispatch: [{ write: { path: 'b.txt', text: 'second\n' } }, report({ files: ['b.txt'] })] };
    // Both builds pass their own tests; combined with the first, the second fails once, then passes
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 1, tail: '  1 failing\n' }, { code: 0, tail: '  9 passing\n' }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const one = start(lead);
    const two = start(lead, { title: 'Add b', builder: 'Second' });
    await Promise.all([ended(one.loopId), ended(two.loopId)]);
    await settle(lead);
    // (with no builder on record to fix failing tests, as for work built without one: the owner is told)
    (runtime as unknown as { builderOf: () => undefined }).builderOf = () => undefined;
    const land = async (runId: string) => value(await runtime.request('run.land', { runId }) as Outcome<{ state: string; files: string[]; text: string }>);
    assert.equal((await land(one.runId)).state, 'added');
    const failed = await land(two.runId);
    assert.deepEqual([failed.state, /1 failing/.test(failed.text), fs.existsSync(path.join(repo, 'b.txt'))], ['tests_failed', true, false]);
    // A merge of the user's own is under way in the project: Relay adds nothing and leaves that merge exactly as it is
    fs.writeFileSync(path.join(repo, '.git', 'MERGE_HEAD'), `${git('rev-parse', 'HEAD').trim()}\n`);
    const during = await land(two.runId);
    assert.deepEqual([during.state, /a merge of its own under way/.test(during.text), fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), fs.existsSync(path.join(repo, 'b.txt'))], ['blocked', true, true, false]);
    fs.rmSync(path.join(repo, '.git', 'MERGE_HEAD'));
    // Trying again does not wave the failed combination through: the tests ran again (for the blocked try, and passed), and only then is it added
    const checks = runtime.orchestration.listChecks(two.runId).map((check) => check.state);
    assert.deepEqual(checks, ['passed', 'failed', 'passed']);
    const again = await land(two.runId);
    assert.deepEqual([again.state, read('b.txt')], ['added', 'second\n']);
    assert.equal(runtime.orchestration.listChecks(two.runId).length, 3);
  });

  test('a job\'s work is only added to the branch it was built from: after a switch to an unrelated branch it waits', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const job = start(lead);
    await ended(job.loopId);
    await settle(lead);
    git('checkout', '-q', '--orphan', 'elsewhere');
    git('commit', '-q', '-m', 'an unrelated line of work');
    const land = async () => value(await runtime.request('run.land', { runId: job.runId }) as Outcome<{ state: string; text: string }>);
    const refused = await land();
    assert.deepEqual([refused.state, /a different branch checked out than when this job began/.test(refused.text), read('a.txt')], ['blocked', true, 'original\n']);
    git('checkout', '-q', 'main');
    const added = await land();
    assert.deepEqual([added.state, read('a.txt').startsWith('built by ')], ['added', true]);
  });

  test('the report of a job that works in place lists what that job changed, not what the chat had already changed and not kept', async () => {
    world.records = true;
    runtime = await world.start();
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(world.dir, 'plain-')));
    fs.writeFileSync(path.join(plain, 'a.txt'), 'original\n');
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: plain }));
    // The chat changes a file of its own first, and it is not kept
    value(runtime.sessions.send(lead.id, { source: 'user', text: JSON.stringify({ steps: [{ write: { path: 'earlier.txt', text: 'from before the build\n' } }] }) }));
    await runtime.sessions.settled(lead.id);
    assert.deepEqual((value(await runtime.request('session.changes', { sessionId: lead.id }) as Outcome<{ files: { path: string }[] }>)).files.map((file) => file.path), ['earlier.txt']);
    const job = start(lead);
    await ended(job.loopId);
    await settle(lead);
    assert.equal(loopOf(job.loopId)?.state, 'approved');
    assert.equal(front(receiptOf(job.loopId), 'files'), '[a.txt]');
  });

  test('a check that never started is told apart from a failing one; an agent\'s answer is read for the command and the folders to link', () => {
    assert.equal(couldNotStart(127, 'sh: cargo: command not found\n'), true);
    assert.equal(couldNotStart(126, 'sh: ./run-checks: Permission denied\n'), true);
    assert.equal(couldNotStart(2, 'cargo test --workspace --locked --offline\nmake: cargo: No such file or directory\nmake: *** [test] Error 127\n'), true);
    assert.equal(couldNotStart(1, '1 failing\n'), false);
    assert.equal(couldNotStart(2, `${'a test line\n'.repeat(40)}make: *** [test] Error 127\n`), false);
    assert.equal(couldNotStart(0, ''), false);
    assert.equal(couldNotStart(null, ''), false);
    assert.deepEqual(checkFoundIn('I read the Makefile.\n\ncheck-command: `make test-changed`\nlink: .rebuild-qa/, `tools/env`'), { command: 'make test-changed', link: ['.rebuild-qa', 'tools/env'] });
    assert.deepEqual(checkFoundIn('check-command: npm test\nlink: none'), { command: 'npm test', link: [] });
    assert.equal(checkFoundIn('check-command: none'), undefined);
    assert.equal(checkFoundIn('Reply with:\ncheck-command: <the command>\nlink: <ignored folders>'), undefined);
    assert.equal(checkFoundIn('I could not tell.'), undefined);
  });

  test('check commands are found and their counts read; lanes match paths', () => {
    // The Plan tab's "Set the test command" writes one line into the project's rules, and nothing else changes
    assert.equal(withCheckCommand('', 'node --test calculator/'), 'check-command: node --test calculator/\n');
    assert.equal(withCheckCommand('# Rules\n\n- Be kind.\ncheck-command: npm test\n', '  node   --test calculator/ '), '# Rules\n\n- Be kind.\n\ncheck-command: node --test calculator/\n');
    assert.equal(withCheckCommand('# Rules\ncheck-command: npm test\n', ''), '# Rules\n');
    fs.writeFileSync(path.join(world.dir, 'rules-probe.md'), withCheckCommand('# Rules\n', 'make test'));
    assert.deepEqual(resolveProjectCheck(repo), { command: './run-checks', source: 'rules', label: './run-checks' });
    assert.deepEqual(resolveProjectCheck(repo, 'none'), { command: undefined, source: 'explicit', label: 'none' });
    assert.deepEqual(resolveProjectCheck(world.dir).source, 'none');
    assert.deepEqual(parseTestCounts('  431 passing (13s)\n  1 pending\n'), { passCount: 431, failCount: 0 });
    assert.deepEqual(parseTestCounts('Tests:       2 failed, 40 passed, 42 total'), { passCount: 40, failCount: 2 });
    assert.deepEqual(parseTestCounts('test result: FAILED. 5 passed; 1 failed; 0 ignored'), { passCount: 5, failCount: 1 });
    assert.deepEqual(parseTestCounts('Build succeeded.'), {});
    assert.deepEqual(
      [inLane('src/a.ts', 'src'), inLane('src/x/a.ts', 'src/**'), inLane('src/x/a.ts', 'src/*.ts'), inLane('src/a.ts', 'src/*.ts'), inLane('srcx/a.ts', 'src'), inLane('docs/a.md', '**/*.md'), inLane('a.md', '**/*.md')],
      [true, true, false, true, false, true, true],
    );
  });
});
