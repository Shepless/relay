// test-seconds: 9
import * as assert from 'node:assert/strict';
import type { Session } from '../../shared/contracts/journal';
import type { Outcome, StoreCore } from '../store/StoreCore';
import type { ActivityEntry, FileHistoryRow } from '../../shared/contracts/slices';
import { pipelineWorld, SPEC, steps, verdictOf, waitFor } from '../core/pipelineFixture';
import { TestWorld } from '../testing/harness';

const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });

suite('The record of the work: each file changed, by whom, for which task, and why', function () {
  this.timeout(60000);
  const w = pipelineWorld();
  const { git, record, build, merged, startOn } = w;
  const spec = SPEC;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Lead'): Promise<Session> => value(await w.runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: w.repo }));

  setup(() => {
    // The builder's first try explains one of its two files (and names one it never changed); the review sends it
    // back once; its second try explains its one file
    const built = w.marker('built-once');
    const reviewed = w.marker('reviewed-once');
    w.tests.results = [{ code: 0, tail: '  3 passing\n' }, { code: 0, tail: '  4 passing\n' }];
    w.world.agents.Coder.onDispatch = steps(
      { tool: { id: 'look', title: 'Read a.txt', kind: 'read', status: 'completed' }, first: built },
      { write: { path: 'a.txt', text: 'first\n' }, first: built },
      { write: { path: 'notes.txt', text: 'notes\n' }, first: built },
      { ...report({ files: ['a.txt', 'notes.txt'], doesNow: 'It reads a file.', changes: [{ file: 'a.txt', why: 'Adds the parser.' }, { file: 'ghost.txt', why: 'Never changed.' }] }), first: built },
      { write: { path: 'a.txt', text: 'second\n' }, later: built },
      { ...report({ doesNow: 'It reads a file.', changes: [{ file: './a.txt', why: 'Handles empty input, as the review asked.' }] }), later: built },
    );
    w.world.agents.Critic.onDispatch = steps(
      { ...verdictOf('changes_needed', [{ text: 'Handle empty input.', severity: 'must' }]), first: reviewed },
      { ...verdictOf('approve'), later: reviewed },
    );
  });

  test('each turn that changed files is recorded with its agent and task; reasons come from the report; the slice commit lists them; deleting the chat keeps it all', async () => {
    await startOn();
    await build();
    await merged();
    const { runtime, repo } = w;
    const runId = record()?.runId as string;
    const lead = { id: runtime.orchestration.getRun(runId)?.coordinatorSessionId as string };
    const builds = runtime.orchestration.listTasks(runId).filter((task) => task.role === 'build');
    assert.equal(builds.length, 2);
    const coder = runtime.orchestration.listDispatches(builds[0].id)[0].sessionId as string;
    // (the review sent it back: its second try is in a fresh chat, and carries the later task)
    const again = runtime.orchestration.listDispatches(builds[1].id)[0].sessionId as string;
    assert.notEqual(again, coder);
    const sliceId = runtime.sliceRecords.get(repo, spec)?.id;
    const rows = runtime.fileChanges.ofRun(runId);
    assert.deepEqual(
      rows.map((row) => [row.agent, row.taskId, row.sessionId, row.path, row.added, row.removed, row.why, row.sliceId, row.project]),
      [
        ['Coder', builds[0].id, coder, 'a.txt', 1, 1, 'Adds the parser.', sliceId, repo],
        ['Coder', builds[0].id, coder, 'notes.txt', 1, 0, null, sliceId, repo],
        ['Coder', builds[1].id, again, 'a.txt', 1, 1, 'Handles empty input, as the review asked.', sliceId, repo],
      ],
    );
    assert.equal(new Set(rows.map((row) => row.turnId)).size, 2);
    // (a file named but never changed is left out; nothing was sent back for the one not explained: two goes, one each)
    assert.equal(rows.some((row) => row.path === 'ghost.txt'), false);
    assert.deepEqual(builds.map((task) => runtime.orchestration.listDispatches(task.id).length), [1, 1]);
    // The slice's one commit says, file by file, who changed it and why
    const merge = runtime.sliceRecords.get(repo, spec)?.mergeCommit as string;
    assert.equal(git('log', '-1', '--format=%B', merge).trim(), ['feat: 01-parser', '', '- a.txt (Coder): Adds the parser. Try 2: Handles empty input, as the review asked.', '- notes.txt (Coder): no reason given'].join('\n'));

    // Its Changes head each file with who changed it and why, from the same record (null: no reason given)
    const changes = value((await runtime.request('slice.changes', { project: repo, specPath: spec })) as Outcome<{ files: { path: string; who: string | null; why: string | null }[] } | null>);
    assert.deepEqual(changes?.files.map((file) => [file.path, file.who, file.why]), [
      ['a.txt', 'Coder', 'Adds the parser. Try 2: Handles empty input, as the review asked.'],
      ['notes.txt', 'Coder', null],
    ]);

    // Deleting the chat removes the conversation, not the record of the work
    await runtime.newCore.settled();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
    // (the records the old build loop left, made by the store's own calls: what the delete must keep too)
    const old = runtime.orchestration.createLoop({ runId, callerSessionId: lead.id, kind: 'review_loop', title: 'Add the parser', maxRounds: 3, config: {} });
    runtime.orchestration.recordReview({ runId, reviewerAgent: 'Critic', round: 1, verdict: 'approved', treeStamp: 'stamp' });
    runtime.orchestration.startCheck({ runId, command: './run-checks', treeStamp: 'stamp' });
    runtime.orchestration.endLoop(old.id, 'approved');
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
    w.world.agents.Coder.onDispatch = [{ wait: 350 }, report()];
    w.world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    w.runtime = await w.world.start();
    const { runtime } = w;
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

  test('a slice\'s Activity: plan, hand-overs, changes with reasons, tests, one entry per round of review, and the merge, in order, each with who; no step is the owner\'s', async () => {
    await startOn();
    await build();
    await merged();
    const { runtime, repo } = w;
    const runId = record()?.runId as string;
    const commit = (runtime.sliceRecords.get(repo, spec)?.mergeCommit as string).slice(0, 7);
    const asked = value((await runtime.request('slice.activity', { project: repo, specPath: spec, plan: { text: '# Parser\n\n## Acceptance\n\n- [ ] It parses.', checks: 1 } })) as Outcome<ActivityEntry[]>);
    const shown = (entries: ActivityEntry[]) => entries.map((entry) => [`${entry.step}${entry.try > 1 ? ` · try ${entry.try}` : ''}`, entry.kind, entry.actors.map((actor) => actor.name).join(' and '), entry.text.replace(/^(copy ready in) [\d.]+ s(.*?)(:.*)?$/, '$1 0.0 s$2')]);
    assert.deepEqual(shown(asked.filter((entry) => entry.kind !== 'step')), [
      ['Plan', 'plan', 'Relay', 'built it from its plan as it stood: 1 check, checked by Critic'],
      ['Build', 'handover', 'Relay', 'handed the build to Coder'],
      ['Build', 'note', 'Relay', 'copy ready in 0.0 s (a spare kept ready)'],
      ['Build', 'built', 'Coder', 'built it · 2 files +2 −1'],
      ['Test', 'passed', 'Relay', 'ran npm test · 4 passed'],
      ['Check: Small', 'handover', 'Relay', 'handed the check to Critic'],
      ['Check: Small', 'asked', 'Critic', 'asked for changes · 1 must'],
      ['Check: Small · try 2', 'sentback', 'Relay', 'sent it back to Coder with what the check found'],
      ['Check: Small · try 2', 'built', 'Coder', 'made the changes the check asked for · 1 file +1 −1'],
      ['Test · try 2', 'passed', 'Relay', 'ran npm test · 4 passed'],
      ['Check: Small · round 2 · try 2', 'handover', 'Relay', 'asked Critic to look again at its own findings'],
      ['Check: Small · round 2 · try 2', 'approved', 'Critic', 'approved'],
      ['Merged · try 2', 'note', 'Coder', 'said what it does now: It reads a file.'],
      ['Merged · try 2', 'handover', 'Relay', 'began the merge: approved by Critic in round 2'],
      ['Merged · try 2', 'added', 'Relay', `added it to the project as ${commit}`],
    ]);
    // What unfolds: the briefs, what the reviewers said, and the files with their reasons ("no reason given": null)
    const built = asked.find((entry) => entry.kind === 'built');
    // (the pipeline's entry names the files; their lines and reasons are the record's, asserted above from the rows and the slice's Changes)
    assert.deepEqual(built?.detail?.files?.map((file) => file.path), ['a.txt', 'notes.txt']);
    // (what the check found, as it was raised: a must, with no answer yet)
    assert.deepEqual(asked.find((entry) => entry.kind === 'asked')?.detail?.findings, [{ severity: 'must', where: null, text: 'Handle empty input.', state: 'open', answer: null, ruling: null }]);
    assert.equal(asked.find((entry) => entry.kind === 'sentback')?.detail?.text?.includes('Handle empty input.'), true);
    // Each agent's chat is linked while it is kept (the steps an agent took are not entries of the pipeline's Activity)
    assert.equal(built?.actors[0].sessionId, runtime.orchestration.listRunDispatches(runId)[0].sessionId);
  });

  test('a file\'s history lists every slice that changed it, newest first, with who, which try and why', async () => {
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ doesNow: 'It reads a file.', changes: [{ file: 'a.txt', why: 'For $task.' }] }));
    w.world.agents.Critic.onDispatch = steps(verdictOf('approve'));
    await startOn();
    const { runtime, repo } = w;
    const other = '.relay/milestones/m1/02-printer.md';
    for (const specPath of [spec, other]) {
      await build(specPath);
      await merged(specPath);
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
    w.world.agents.Coder.onDispatch = steps({ tool: { id: 'edit', title: 'Edit a.txt', kind: 'edit', status: 'in_progress' } }, { wait: 300 }, { write: { path: 'a.txt', text: 'built\n' } }, report({ doesNow: 'It reads a file.' }));
    await startOn();
    const { runtime, repo } = w;
    await build();
    const live = () => ((record) => (record ? runtime.sliceRecords.view(record).live : undefined))(runtime.sliceRecords.get(repo, spec));
    await waitFor('the builder to be at work', () => live() === 'Coder: Edit a.txt');
    // (its progress, the one rule: its stage, the same live line, and since its job began)
    const record = runtime.sliceRecords.get(repo, spec);
    assert.deepEqual(record && runtime.sliceRecords.view(record).progress, { stage: 'building', doing: 'Coder: Edit a.txt', since: w.events().find((event) => event.kind === 'begun')?.at });
    await merged();
    assert.equal(live(), null);
  });
  test('the chat to show for a slice: whoever works on it now, else whoever last wrote something to see; a chat with nothing to show is never offered, nor listed', async () => {
    w.world.agents.Coder.onDispatch = steps({ tool: { id: 'edit', title: 'Edit a.txt', kind: 'edit', status: 'in_progress' } }, { wait: 300 }, { write: { path: 'a.txt', text: 'built\n' } }, report({ doesNow: 'It reads a file.' }));
    w.world.agents.Critic.onDispatch = steps({ tool: { id: 'read', title: 'Read a.txt', kind: 'read', status: 'in_progress' } }, { wait: 300 }, verdictOf('approve'));
    await startOn();
    const { runtime, repo } = w;
    const lead = await open();
    const listed = async () => value((await runtime.request('sessions.list', {})) as Outcome<Session[]>);
    // What can be seen: never a notice, a hidden item or a permission Relay settled by itself
    runtime.journal.upsertItem({ sessionId: lead.id, kind: 'notice', payload: { noticeKind: 'worker', agent: 'Coder' } });
    runtime.journal.upsertItem({ sessionId: lead.id, kind: 'assistant_message', hidden: true, payload: { text: 'not shown' } });
    runtime.journal.upsertItem({ sessionId: lead.id, itemId: 'perm:1', kind: 'question', payload: { questionId: 'perm:1', questionKind: 'permission', title: 'relay: roadmap_status', options: [], state: 'answered', automatic: true } });
    assert.equal(runtime.journal.lastShown(lead.id), null);
    assert.equal((await listed()).find((session) => session.id === lead.id)?.shows, false);
    await build();
    const shown = () => ((record) => (record ? (runtime.sliceRecords.view(record).workChat ?? null) : null))(runtime.sliceRecords.get(repo, spec));
    const agentOf = (id: string | undefined) => (id ? runtime.journal.getSession(id)?.agentName : undefined);
    // While it is built: its builder's chat, not the agent in charge's, which holds nothing yet
    await waitFor('the builder\'s chat to be the one to show', () => shown()?.agent === 'Coder');
    assert.equal(agentOf(shown()?.sessionId), 'Coder');
    assert.notEqual(shown()?.sessionId, lead.id);
    assert.notEqual(shown()?.sessionId, runtime.orchestration.getRun(runtime.sliceRecords.get(repo, spec)?.runId as string)?.coordinatorSessionId);
    // While it is checked: the reviewer's
    await waitFor('the reviewer\'s chat to be the one to show', () => shown()?.agent === 'Critic');
    await merged();
    await waitFor('every chat of the job to be at rest', () => !runtime.journal.listSessions().some((session) => runtime.journal.runningTurn(session.id) || runtime.journal.queuedTurns(session.id).length));
    // At rest: the chat that last wrote something to see, of all the job's chats
    const run = runtime.sliceRecords.get(repo, spec)?.runId as string;
    // (the slice's own chat in charge is the one Relay opened for it, apart from the one opened here)
    const inCharge = runtime.orchestration.getRun(run)?.coordinatorSessionId as string;
    const chats = [...new Set([...runtime.orchestration.listRunDispatches(run).map((go) => go.sessionId as string), inCharge, lead.id])];
    const newest = chats.map((id) => ({ id, at: runtime.journal.lastShown(id) ?? -1 })).sort((a, b) => b.at - a.at)[0];
    assert.equal(newest.at > 0, true);
    assert.deepEqual(shown(), { sessionId: newest.id, agent: agentOf(newest.id) });
    // (and each chat in the list says whether it holds anything to see)
    assert.deepEqual((await listed()).filter((session) => session.shows === false).map((session) => session.id).sort(), chats.filter((id) => runtime.journal.lastShown(id) === null).sort());
  });
});

suite('The record of the work is written whole', () => {
  test('when one file\'s reason cannot be written, none of the turn\'s files or reasons are kept and no screen is told', () => {
    const world = new TestWorld();
    try {
      const runtime = world.open();
      const { journal, orchestration } = runtime;
      const ok = <T>(outcome: Outcome<T>): T => (outcome as { ok: true; value: T }).value;
      // Given a builder's turn in a job's own copy that changed two files, and a report explaining both
      const lead = journal.createSession({ agentName: 'Lead', runnerKind: 'fake', cwd: '/p' });
      const coder = journal.createSession({ agentName: 'Coder', runnerKind: 'fake', cwd: '/p', worktreeId: 'copy' });
      const run = orchestration.createRun({ objective: 'Build it', coordinatorSessionId: lead.id });
      const task = orchestration.createTask({ runId: run.id, title: 'Build it', spec: 'Build', role: 'build' });
      ok(orchestration.createDispatch({ taskId: task.id, agentName: 'Coder', sessionId: coder.id }));
      for (const state of ['ready', 'dispatched'] as const) {
        ok(orchestration.setTaskState(task.id, state));
      }
      ok(orchestration.setTaskState(task.id, 'completed', { result: { changes: [{ file: 'a.txt', why: 'Adds a.' }, { file: 'b.txt', why: 'Adds b.' }] } }));
      const turn = ok(journal.createTurn({ sessionId: coder.id, source: 'mail' }));
      ok(journal.setTurnState(turn.id, 'running'));
      journal.upsertItem({ sessionId: coder.id, itemId: `${turn.id}:edits`, turnId: turn.id, kind: 'notice', payload: { files: [{ path: 'a.txt', added: 1, removed: 0 }, { path: 'b.txt', added: 2, removed: 0 }] } });
      const ended = ok(journal.setTurnState(turn.id, 'ended'));
      // (writing the second file's reason fails, after the first was written)
      runtime.core.run(`CREATE TEMP TRIGGER no_reason BEFORE UPDATE OF why ON file_changes WHEN NEW.path = 'b.txt' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      const heard: string[] = [];
      runtime.core.onChange((event) => heard.push(event.table));

      // When the turn's end is recorded
      assert.throws(() => runtime.fileChanges.turnEnded(journal.getSession(coder.id) as Session, ended), /disk full/);

      // Then nothing of it is kept, and no change notice was raised
      assert.deepEqual(runtime.fileChanges.ofRun(run.id), []);
      assert.deepEqual(heard, []);
    } finally {
      world.dispose();
    }
  });
});
