import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome, StoreCore } from '../store/StoreCore';
import type { ActivityEntry, FileHistoryRow } from '../../shared/contracts/slices';
import { ScriptedCommands, TestWorld } from '../testing/harness';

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

suite('The record of the work: each file changed, by whom, for which task, and why', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const spec = '.relay/milestones/v1/parser.md';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Lead'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: repo }));

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    // The builder's first try explains one of its two files (and names one it never changed); the review sends it
    // back once; its second try, in the same chat, explains its one file
    const built = path.join(world.dir, 'built-once');
    const reviewed = path.join(world.dir, 'reviewed-once');
    world.agents.Coder.onDispatch = [
      { tool: { id: 'look', title: 'Read a.txt', kind: 'read', status: 'completed' }, first: built },
      { write: { path: 'a.txt', text: 'first\n' }, first: built },
      { write: { path: 'notes.txt', text: 'notes\n' }, first: built },
      { ...report({ files: ['a.txt', 'notes.txt'], changes: [{ file: 'a.txt', why: 'Adds the parser.' }, { file: 'ghost.txt', why: 'Never changed.' }] }), first: built },
      { write: { path: 'a.txt', text: 'second\n' }, later: built },
      { ...report({ changes: [{ file: './a.txt', why: 'Handles empty input, as the review asked.' }] }), later: built },
    ];
    world.agents.Critic.onDispatch = [
      { ...report({ verdict: 'changes_needed', summary: 'Handle empty input.' }), first: reviewed },
      { ...report({ verdict: 'approved' }), later: reviewed },
    ];
  });
  teardown(() => world.shutdown());

  test('each turn that changed files is recorded with its agent and task; reasons come from the report; the slice commit lists them; deleting the chat keeps it all', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '  3 passing\n' }, { code: 0, tail: '  4 passing\n' }, { code: 0, tail: '  4 passing\n' }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { loopId: string; runId: string };
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    const builds = runtime.orchestration.listTasks(runId).filter((task) => task.role === 'build');
    assert.equal(builds.length, 2);
    const coder = runtime.orchestration.listDispatches(builds[0].id)[0].sessionId as string;
    // (one chat for both tries: the later turn carries the later task)
    assert.equal(runtime.orchestration.listDispatches(builds[1].id)[0].sessionId, coder);
    const sliceId = runtime.sliceRecords.get(repo, spec)?.id;
    const rows = runtime.fileChanges.ofRun(runId);
    assert.deepEqual(
      rows.map((row) => [row.agent, row.taskId, row.sessionId, row.path, row.added, row.removed, row.why, row.sliceId, row.project]),
      [
        ['Coder', builds[0].id, coder, 'a.txt', 1, 1, 'Adds the parser.', sliceId, repo],
        ['Coder', builds[0].id, coder, 'notes.txt', 1, 0, null, sliceId, repo],
        ['Coder', builds[1].id, coder, 'a.txt', 1, 1, 'Handles empty input, as the review asked.', sliceId, repo],
      ],
    );
    assert.equal(new Set(rows.map((row) => row.turnId)).size, 2);
    // (a file named but never changed is left out; nothing was sent back for the one not explained: two goes, one each)
    assert.equal(rows.some((row) => row.path === 'ghost.txt'), false);
    assert.deepEqual(builds.map((task) => runtime.orchestration.listDispatches(task.id).length), [1, 1]);
    // The slice's one commit says, file by file, who changed it and why
    const merge = runtime.sliceRecords.get(repo, spec)?.mergeCommit as string;
    assert.equal(git('log', '-1', '--format=%B', merge).trim(), ['Add the parser', '', '- a.txt (Coder): Adds the parser. Try 2: Handles empty input, as the review asked.', '- notes.txt (Coder): no reason given'].join('\n'));

    // Its Changes head each file with who changed it and why, from the same record (null: no reason given)
    const changes = value((await runtime.request('slice.changes', { project: repo, specPath: spec })) as Outcome<{ files: { path: string; who: string | null; why: string | null }[] } | null>);
    assert.deepEqual(changes?.files.map((file) => [file.path, file.who, file.why]), [
      ['a.txt', 'Coder', 'Adds the parser. Try 2: Handles empty input, as the review asked.'],
      ['notes.txt', 'Coder', null],
    ]);

    // Deleting the chat removes the conversation, not the record of the work
    await runtime.reviewLoop.quiet();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
    const core = (runtime as unknown as { core: StoreCore }).core;
    const counts = () => ['runs', 'tasks', 'dispatches', 'reviews', 'checks', 'loops', 'file_changes', 'slice_evidence'].map((table) => core.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0);
    const before = counts();
    assert.equal(before.every((n) => n > 0), true, before.join(' '));
    const removed = await runtime.request('session.delete', { sessionId: lead.id });
    assert.equal(removed.ok, true);
    assert.deepEqual(counts(), before);
    assert.deepEqual(runtime.journal.listSessions().map((session) => session.id), []);
    assert.deepEqual([runtime.journal.listItems(lead.id).length, runtime.journal.listItems(coder).length, runtime.journal.getSession(coder)], [0, 0, undefined]);
    assert.deepEqual(runtime.fileChanges.ofRun(runId).map((row) => row.why), rows.map((row) => row.why));
    // (asked again, it is not there to delete)
    assert.equal((await runtime.request('session.delete', { sessionId: lead.id })).ok, false);
  });

  test('one writer at a time in a copy: a second builder is refused while one is at work in it; a reviewer is not', async () => {
    world.permissions = 'auto';
    world.agents.Coder.onDispatch = [{ wait: 1500 }, report()];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    runtime = await world.start();
    const lead = await open();
    const run = runtime.orchestration.createRun({ objective: 'Two at once', coordinatorSessionId: lead.id });
    const first = value(runtime.orchestrator.startTask(run, { title: 'Build it', spec: 'Build', role: 'build', agent: 'Coder' }));
    await waitFor('the first builder to be at work', () => runtime.orchestration.getDispatch(first.dispatchId)?.state === 'ready');
    const second = value(runtime.orchestrator.startTask(runtime.orchestration.getRun(run.id) as typeof run, { title: 'Build it too', spec: 'Build', role: 'build', agent: 'Coder' }));
    const review = value(runtime.orchestrator.startTask(runtime.orchestration.getRun(run.id) as typeof run, { title: 'Review it', spec: 'Read it', role: 'review', agent: 'Critic' }));
    const ended = await second.ended;
    assert.deepEqual([ended.kind, ended.kind === 'ended' && ended.reason, runtime.orchestration.getDispatch(second.dispatchId)?.lastError], ['ended', 'copy_in_use', 'copy_in_use']);
    assert.equal((await review.ended).kind, 'reported');
    assert.equal((await first.ended).kind, 'reported');
  });

  test('a slice\'s Activity: plan, hand-overs, changes with reasons, tests, one entry per round of review, your review and the merge, in order, each with who', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '  3 passing\n' }, { code: 0, tail: '  4 passing\n' }, { code: 0, tail: '  4 passing\n' }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    world.outcomeReview = 'slice';
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { loopId: string; runId: string };
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    await waitFor('the slice to wait for the owner', () => runtime.sliceRecords.get(repo, spec)?.state === 'awaiting');
    runtime.sliceRecords.approve(repo, spec);
    await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    const commit = (runtime.sliceRecords.get(repo, spec)?.mergeCommit as string).slice(0, 7);
    const revision = (runtime.sliceRecords.revisions(repo, spec)[0].commit as string).slice(0, 7);
    const asked = value((await runtime.request('slice.activity', { project: repo, specPath: spec, plan: { text: '# Parser\n\n## Acceptance\n\n- [ ] It parses.', checks: 1, agreed: true } })) as Outcome<ActivityEntry[]>);
    const shown = (entries: ActivityEntry[]) => entries.map((entry) => [`${entry.step}${entry.try > 1 ? ` · try ${entry.try}` : ''}`, entry.kind, entry.actors.map((actor) => actor.name).join(' and '), entry.text]);
    assert.deepEqual(shown(asked.filter((entry) => entry.kind !== 'step')), [
      ['Plan', 'plan', 'You', 'agreed the plan · 1 check'],
      ['Build', 'handover', 'Relay', 'handed the build to Lead'],
      ['Build', 'handover', 'Lead', 'handed it to Coder, with Critic to review it'],
      ['Build', 'built', 'Coder', 'built it · 2 files +2 −1'],
      ['Test', 'passed', 'Relay', 'ran ./run-checks · 3 passed'],
      // (one file and one line, tested: the quick evidence check; its second look is at its own point only)
      ['Check: Small', 'handover', 'Relay', 'handed the quick evidence check to Critic · fast model, low effort'],
      ['Check: Small', 'asked', 'Critic', 'asked for changes · 1 must'],
      ['Build · try 2', 'sentback', 'Relay', 'sent it back to Coder with the 1 finding · try 2 of 3'],
      ['Build · try 2', 'built', 'Coder', 'fixed what the check asked for · 1 file +1 −1'],
      ['Test · try 2', 'passed', 'Relay', 'ran ./run-checks · 4 passed'],
      ['Check: Small · round 2 · try 2', 'handover', 'Relay', 'asked Critic to look again at its own 1 point, with the change since'],
      ['Check: Small · round 2 · try 2', 'approved', 'Critic', 'approved · its 1 must fixed'],
      ['Your Review · try 2', 'yours', 'Relay', `put R1 up for your review · ${revision}`],
      ['Your Review · try 2', 'youapproved', 'You', 'approved R1'],
      ['Merging · try 2', 'added', 'Relay', `added it to the project as ${commit} · 2 files`],
    ]);
    // What unfolds: the briefs, what the reviewers said, and the files with their reasons ("no reason given": null)
    const built = asked.find((entry) => entry.kind === 'built');
    assert.deepEqual(built?.detail?.files, [{ path: 'a.txt', added: 1, removed: 1, why: 'Adds the parser.' }, { path: 'notes.txt', added: 1, removed: 0, why: null }]);
    // (what the check found, as it was raised: a must, with no answer yet)
    assert.deepEqual(asked.find((entry) => entry.kind === 'asked')?.detail?.findings, [{ severity: 'must', where: null, text: 'Handle empty input.', state: 'fixed', answer: null, ruling: null }]);
    assert.equal(asked.find((entry) => entry.kind === 'sentback')?.detail?.text?.includes('Handle empty input.'), true);
    // Every step: the file the builder read, under the step it led to; each agent's chat is linked while it is kept
    assert.deepEqual(shown(asked.filter((entry) => entry.kind === 'step')), [['Build', 'step', 'Coder', 'read a.txt']]);
    assert.equal(asked.indexOf(asked.find((entry) => entry.kind === 'step') as ActivityEntry) < asked.indexOf(built as ActivityEntry), true);
    assert.equal(built?.actors[0].sessionId, runtime.orchestration.listRunDispatches(runId)[0].sessionId);
  });

  test('a file\'s history lists every slice that changed it, newest first, with who, which try and why', async () => {
    world.permissions = 'auto';
    world.autoMerge = true;
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 0 }, { code: 0 }]);
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ changes: [{ file: 'a.txt', why: 'For $task.' }] })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    runtime = await world.start();
    const lead = await open();
    const other = '.relay/milestones/v1/printer.md';
    for (const [title, specPath] of [['Add the parser', spec], ['Add the printer', other]]) {
      const { loopId } = value(runtime.reviewLoop.start(lead.id, { title, spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath })) as { loopId: string };
      await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
      await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, specPath)?.state === 'done');
    }
    const history = value((await runtime.request('file.history', { project: repo, path: 'a.txt' })) as Outcome<FileHistoryRow[]>);
    assert.deepEqual(history.map((row) => [row.specPath, row.agent, row.try, row.added, row.removed, /^For \S+\.$/.test(row.why ?? '')]), [
      [other, 'Coder', 1, 1, 1, true],
      [spec, 'Coder', 1, 1, 1, true],
    ]);
    assert.equal(history[0].at > history[1].at, true);
    assert.deepEqual(value((await runtime.request('file.history', { project: repo, path: 'nothing.txt' })) as Outcome<FileHistoryRow[]>), []);
  });

  test('the live line: what the slice\'s agent at work is doing this minute, on its record; nothing once no agent is replying', async () => {
    world.permissions = 'auto';
    world.commands = new ScriptedCommands([{ code: 0 }]);
    world.agents.Coder.onDispatch = [{ tool: { id: 'edit', title: 'Edit a.txt', kind: 'edit', status: 'in_progress' } }, { wait: 1500 }, report()];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { loopId: string };
    const live = () => ((record) => (record ? runtime.sliceRecords.view(record).live : undefined))(runtime.sliceRecords.get(repo, spec));
    await waitFor('the builder to be at work', () => live() === 'Coder: Edit a.txt');
    // (its progress, the one rule: its stage, the same live line, and since its job began)
    const record = runtime.sliceRecords.get(repo, spec);
    assert.deepEqual(record && runtime.sliceRecords.view(record).progress, { stage: 'building', doing: 'Coder: Edit a.txt', since: runtime.orchestration.getRun(record?.runId ?? '')?.createdAt });
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    await waitFor('no live line once it is no longer being built', () => runtime.sliceRecords.get(repo, spec)?.state === 'merging');
    assert.equal(live(), null);
  });
  test('the chat to show for a slice: whoever works on it now, else whoever last wrote something to see; a chat with nothing to show is never offered, nor listed', async () => {
    world.permissions = 'auto';
    world.commands = new ScriptedCommands([{ code: 0 }]);
    world.agents.Coder.onDispatch = [{ tool: { id: 'edit', title: 'Edit a.txt', kind: 'edit', status: 'in_progress' } }, { wait: 1200 }, report()];
    world.agents.Critic.onDispatch = [{ tool: { id: 'read', title: 'Read a.txt', kind: 'read', status: 'in_progress' } }, { wait: 1200 }, report({ verdict: 'approved' })];
    runtime = await world.start();
    const lead = await open();
    const listed = async () => value((await runtime.request('sessions.list', {})) as Outcome<Session[]>);
    // What can be seen: never a notice, a hidden item or a permission Relay settled by itself
    runtime.journal.upsertItem({ sessionId: lead.id, kind: 'notice', payload: { noticeKind: 'worker', agent: 'Coder' } });
    runtime.journal.upsertItem({ sessionId: lead.id, kind: 'assistant_message', hidden: true, payload: { text: 'not shown' } });
    runtime.journal.upsertItem({ sessionId: lead.id, itemId: 'perm:1', kind: 'question', payload: { questionId: 'perm:1', questionKind: 'permission', title: 'relay: roadmap_status', options: [], state: 'answered', automatic: true } });
    assert.equal(runtime.journal.lastShown(lead.id), null);
    assert.equal((await listed()).find((session) => session.id === lead.id)?.shows, false);
    const { loopId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { loopId: string };
    const shown = () => ((record) => (record ? (runtime.sliceRecords.view(record).workChat ?? null) : null))(runtime.sliceRecords.get(repo, spec));
    const agentOf = (id: string | undefined) => (id ? runtime.journal.getSession(id)?.agentName : undefined);
    // While it is built: its builder's chat, not the agent in charge's, which holds nothing yet
    await waitFor('the builder\'s chat to be the one to show', () => shown()?.agent === 'Coder');
    assert.equal(agentOf(shown()?.sessionId), 'Coder');
    assert.notEqual(shown()?.sessionId, lead.id);
    // While it is checked: the reviewer's
    await waitFor('the reviewer\'s chat to be the one to show', () => shown()?.agent === 'Critic');
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    await waitFor('it to be no longer being built', () => runtime.sliceRecords.get(repo, spec)?.state === 'merging');
    await waitFor('every chat of the job to be at rest', () => !runtime.journal.listSessions().some((session) => runtime.journal.runningTurn(session.id) || runtime.journal.queuedTurns(session.id).length));
    // At rest: the chat that last wrote something to see, of all the job's chats
    const run = runtime.sliceRecords.get(repo, spec)?.runId as string;
    const chats = [...new Set([...runtime.orchestration.listRunDispatches(run).map((go) => go.sessionId as string), lead.id])];
    const newest = chats.map((id) => ({ id, at: runtime.journal.lastShown(id) ?? -1 })).sort((a, b) => b.at - a.at)[0];
    assert.equal(newest.at > 0, true);
    assert.deepEqual(shown(), { sessionId: newest.id, agent: agentOf(newest.id) });
    // (and each chat in the list says whether it holds anything to see)
    assert.deepEqual((await listed()).filter((session) => session.shows === false).map((session) => session.id), chats.filter((id) => runtime.journal.lastShown(id) === null));
  });
});
