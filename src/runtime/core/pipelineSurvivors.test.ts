// test-seconds: 30
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { ProductView } from '../../shared/contracts/product';
import type { ActivityEntry, SliceKnowledge } from '../../shared/contracts/slices';
import { useRecordsRoot } from '../records';
import { MIGRATIONS } from '../store/migrations';
import { StoreCore } from '../store/StoreCore';
import type { Outcome } from '../store/StoreCore';
import { NOT_ASKED, pipelineWorld, SPEC, steps, waitFor } from './pipelineFixture';
import { heldOf, SliceLog, type LogEvent } from './sliceLog';

/**
 * Facts about Relay that hold whatever builds a slice, rebuilt on the one pipeline from the tests that once proved them
 * through the old build loop (`reviewLoop.test.ts`), with the same assertions where the pipeline has the same thing.
 */
suite('The new core: what survives the old build loop', function () {
  this.timeout(120000);
  const w = pipelineWorld();
  const { git, read, marker, record, events, startOn, build, merged } = w;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const leadOf = (specPath = SPEC) => w.runtime.journal.getSession(w.runtime.orchestration.getRun(record(specPath)?.runId as string)?.coordinatorSessionId as string) as Session;
  const open = async (agentName = 'Lead'): Promise<Session> => value(await w.runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: w.repo }));
  const asked = () => w.runtime.journal.listSessions().flatMap((session) => w.runtime.journal.listItems(session.id)).filter((item) => item.kind === 'question');
  const upkeepFor = (spec: string) => (w.world.milestones = [{ key: 'm1', title: 'Milestone one', slices: [spec] }]);

  test('deleting a chat removes it and its helpers for good, not its jobs\' records; the files and other chats are untouched', async () => {
    // (the builder is slow to start: the chat is asked to go while it is at work)
    w.world.agents.Coder.onDispatch = steps({ wait: 400 }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'The parser reads a file and prints its lines.', only: NOT_ASKED });
    await startOn();
    const other = await open('Lead');
    value(w.runtime.sessions.send(other.id, { source: 'user', text: 'say hi' }));
    await build();
    const lead = leadOf();
    const runId = record()?.runId as string;
    // Refused while anyone in it is working
    await waitFor('the builder to start', () => w.runtime.orchestration.listRunDispatches(runId).some((dispatch) => dispatch.state === 'ready'));
    const refused = await w.runtime.request('session.delete', { sessionId: lead.id });
    assert.equal(refused.ok, false);
    await merged();
    await w.runtime.newCore.settled();
    await w.runtime.orchestrator.quiet();
    await w.runtime.sessions.settled(lead.id);
    await w.runtime.sessions.settled(other.id);
    const helpers = w.runtime.journal.listSessions().filter((session) => session.parentSessionId === lead.id).map((session) => session.id);
    assert.equal(helpers.length >= 2, true, `${helpers.length} helpers`);

    const removed = await w.runtime.request('session.delete', { sessionId: lead.id });
    assert.deepEqual(removed.ok && removed.value.sessions.sort(), [lead.id, ...helpers].sort());
    assert.deepEqual(w.runtime.journal.listSessions().map((session) => session.id), [other.id]);
    // (the record of the work stays with its slice: the job, its tasks and what was done in it)
    assert.deepEqual([w.runtime.orchestration.listRuns().length, w.runtime.journal.listItems(lead.id).length], [1, 0]);
    assert.equal(w.runtime.orchestration.getRun(runId)?.state === 'failed', false);
    assert.equal(record()?.state, 'done');
    // The project's files are as the merge left them
    assert.equal(read('a.txt'), 'built\n');
    // The other chat is whole, and the Dashboard still builds
    assert.equal(w.runtime.journal.listItems(other.id).length > 0, true);
    assert.equal((await w.runtime.request('dashboard.get', {})).ok, true);
    assert.equal((await w.runtime.request('session.delete', { sessionId: lead.id })).ok, false);
  });

  test('what a job writes under .relay/ (a plan, knowledge) goes to the project\'s own .relay/ by itself, kept committed there: it is never asked about, and no tests run for it', async () => {
    const plan = '.relay/milestones/v2/01-tape.md';
    // (a project that keeps its plans in its own .relay/, as Relay's own does: only then is it Relay's to commit there)
    useRecordsRoot((project) => path.join(project, '.relay'));
    w.world.agents.Coder.onDispatch = steps({ write: { path: plan, text: '# Tape\n\n## Acceptance\n\n- [ ] It keeps a tape\n' }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'It keeps a tape.', only: NOT_ASKED });
    await startOn();
    await build();
    await merged();
    await waitFor('the plan to be in the project', () => fs.existsSync(path.join(w.repo, plan)), 20000);
    for (let tries = 0; tries < 40 && git('status', '--porcelain', '--', '.relay/milestones').trim(); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      await w.runtime.keepRelayFolder();
    }
    assert.equal(git('status', '--porcelain', '--', '.relay/milestones').trim(), '', 'committed, not left as a change of the user\'s');
    // (a copy holding nothing else has nothing to add: work reaches the project only as a slice)
    const copy = w.runtime.worktrees?.list().find((candidate) => candidate.runId === record()?.runId);
    assert.equal(!copy || copy.state === 'removed' || !(await w.runtime.worktrees?.hasUnmergedWork(copy.id)), true);
    // (only the pipeline's own runs, on the baseline, the slice's copy and the merge: adding plan files needs none)
    assert.deepEqual(w.tests.calls.map((call) => path.basename(call.cwd).replace(/^slice-.*/, 'slice')), ['baseline', 'slice', 'merge']);
    assert.deepEqual(asked(), []);
    assert.equal(w.world.events('question.asked').length, 0);
  });

  test('after a slice is merged, the knowledge that covers what it changed is checked against the merged code and corrected, by itself: nobody is asked, the merge does not wait for it, and its Activity says how it went', async () => {
    upkeepFor(SPEC);
    const seen: unknown[] = [];
    const done: unknown[] = [];
    // The upkeep agent corrects the topic, in a chat of its own
    const check = JSON.stringify({ steps: [{ write: { path: '.relay/knowledge/ingest/overview.md', text: 'now true\n' } }, { say: 'Corrected.\nRESULT: updated' }] });
    w.world.upkeepHost = {
      afterJob: async ({ folder, changed, renames }) => {
        seen.push([folder === w.repo, changed, renames]);
        return { fixed: [], tasks: [{ topic: 'ingest', kind: 'quick', agent: 'Docs', title: 'Knowledge: quick check of Ingest', spec: check, dir: '.relay/knowledge', route: { runner: 'Tool', runnerKind: 'generic', why: 'A quick knowledge check runs on a fast model.', tag: 'quick knowledge check' } }] };
      },
      // (the slice is in the project by the time its knowledge is checked: the merge never waited for it)
      finished: async ({ task, result }) => void done.push([task.topic, task.kind, result, w.runtime.sliceRecords.get(w.repo, SPEC)?.state]),
      resultOf: (reply) => (/RESULT: updated/.test(reply) ? 'updated' : /RESULT: needs deep research/.test(reply) ? 'needs_deep' : undefined),
    };
    // (an agent that otherwise only looks, as Researcher does: upkeep is the one job it may change files for)
    w.world.agents.Docs = {};
    w.world.settings.Docs = { access: 'read' };
    await startOn();
    await build();
    await waitFor('the slice to be merged', () => record()?.state === 'done', 20000);
    await waitFor('its knowledge to be checked', () => done.length === 1, 20000);
    await w.runtime.upkeep.quiet();
    await w.runtime.orchestrator.quiet();
    // It was told what the merge changed, in the project's own folder, and the topic is corrected where knowledge is kept
    assert.deepEqual(seen, [[true, ['a.txt'], []]]);
    assert.deepEqual(done, [['ingest', 'quick', 'updated', 'done']]);
    assert.equal(read('.relay/knowledge/ingest/overview.md'), 'now true\n');
    assert.match(read('a.txt'), /^built/);
    // Nobody was asked anything: there is no card about knowledge, in any chat
    assert.deepEqual(asked(), []);
    // It ran in a chat of its own, on what the task asked for; writing the topic is not a read-only agent breaking its rule
    const docs = w.runtime.journal.listSessions().find((session) => session.agentName === 'Docs') as Session;
    assert.equal((docs.runner?.route as { tag: string }).tag, 'quick knowledge check');
    assert.equal(w.world.warnings('session.read_only_broken').length, 0);
    // The slice's Activity says it, after its merge, in one line
    await waitFor('the line in its list', () => events().some((event) => event.kind === 'note' && event.data.text.startsWith('kept the knowledge up to date')));
    const activity = value((await w.runtime.request('slice.activity', { project: w.repo, specPath: SPEC })) as Outcome<ActivityEntry[]>);
    assert.deepEqual(activity.filter((entry) => entry.step === 'Merged' && entry.kind === 'note' && entry.text.startsWith('kept the knowledge')).map((entry) => [entry.actors.map((actor) => actor.name).join(), entry.text]), [['Relay', 'kept the knowledge up to date · 1 topic checked, 1 updated']]);
  });

  test('a knowledge check that fails after a merge is tried once more later, and then only logged: never a card for the owner; one check runs at a time in a project', async () => {
    upkeepFor(SPEC);
    const results: string[] = [];
    let atOnce = 0;
    let most = 0;
    // Two topics. The first one's agent stops dead the first time it is asked, and answers the second time; the other's never answers
    const first = marker('asked-once');
    const flaky = JSON.stringify({ steps: [{ first, exit: 1 }, { later: first, say: 'Nothing to change.\nRESULT: still true' }] });
    const dead = JSON.stringify({ steps: [{ exit: 1 }] });
    const task = (topic: string, script: string) => ({ topic, kind: 'quick' as const, agent: 'Docs', title: `Knowledge: quick check of ${topic}`, spec: script, dir: '.relay/knowledge' });
    w.world.upkeepHost = {
      afterJob: async () => ({ fixed: [], tasks: [task('ingest', flaky), task('parser', dead)] }),
      started: ({ sessionId }) => void (sessionId && (most = Math.max(most, ++atOnce))),
      finished: async ({ task: ended, result }) => void (atOnce--, results.push(`${ended.topic}: ${result}`)),
      resultOf: (reply) => (/RESULT: still true/.test(reply) ? 'still_true' : undefined),
    };
    w.world.agents.Docs = {};
    await startOn();
    await build();
    await waitFor('the slice to be merged', () => record()?.state === 'done', 20000);
    await waitFor('both checks tried twice', () => results.length === 4, 30000);
    await w.runtime.upkeep.quiet();
    assert.deepEqual(results, ['ingest: failed', 'parser: failed', 'ingest: still_true', 'parser: failed']);
    assert.equal(most, 1, 'never two checks of one project at once');
    // Said in the slice's Activity once it is settled, and logged; nothing is asked of the owner
    await waitFor('the line in its list', () => events().some((event) => event.kind === 'note' && event.data.text.startsWith('kept the knowledge up to date')));
    const said = events().filter((event): event is LogEvent<'note'> => event.kind === 'note' && event.data.text.startsWith('kept the knowledge up to date')).map((event) => event.data.text);
    assert.deepEqual(said, ['kept the knowledge up to date · 1 topic checked, 0 updated, 1 could not be checked']);
    assert.equal(w.world.warnings('upkeep.retry_later').length, 1);
    assert.equal(w.world.warnings('upkeep.gave_up').length, 1);
    assert.deepEqual(asked(), []);
    assert.equal(record()?.state, 'done');
  });

  test('the knowledge given to the agents that worked on a slice is listed by agent: its chat from the build\'s start on, and each agent given a task', async () => {
    await startOn();
    const given = async () => value((await w.runtime.request('slice.knowledge', { project: w.repo, specPath: SPEC })) as Outcome<SliceKnowledge[]>);
    assert.deepEqual(await given(), []);
    await build();
    await merged();
    const runId = record()?.runId as string;
    const lead = leadOf();
    const store = w.runtime.orchestration;
    // (what its chat was given before the build began is not the build's)
    const began = w.world.time;
    w.world.time = 1;
    store.recordKnowledgeDelivery({ sessionId: lead.id, packName: 'before', packHash: 'h0', characters: 100 });
    w.world.time = began + 1000;
    const workers = store.listTasks(runId).map((task) => ({ role: task.role, sessionId: store.listDispatches(task.id).at(-1)?.sessionId as string }));
    const builder = workers.find((worker) => worker.role === 'build') as { sessionId: string };
    const reviewer = workers.find((worker) => worker.role === 'review') as { sessionId: string };
    store.recordKnowledgeDelivery({ sessionId: lead.id, packName: 'parser#contents', packHash: 'h1', characters: 400 });
    w.world.time += 1000;
    store.recordKnowledgeDelivery({ sessionId: builder.sessionId, packName: 'parser', packHash: 'h1', characters: 8000 });
    // (asked for again, unchanged: not sent a second time, and that is counted)
    store.recordKnowledgeDelivery({ sessionId: builder.sessionId, packName: 'parser', packHash: 'h1', characters: 8000 });
    w.world.time += 1000;
    store.recordKnowledgeDelivery({ sessionId: reviewer.sessionId, packName: 'parser', packHash: 'h1', characters: 8000 });
    assert.deepEqual((await given()).map((row) => [row.agent, row.role, row.topic, row.full, row.characters, row.notResent, row.current, row.runId === runId]), [
      [lead.agentName, 'lead', 'parser', false, 400, 0, true, true],
      [w.runtime.journal.getSession(builder.sessionId)?.agentName, 'build', 'parser', true, 8000, 1, true, true],
      [w.runtime.journal.getSession(reviewer.sessionId)?.agentName, 'review', 'parser', true, 8000, 0, true, true],
    ]);
    // Another project's slice of the same path is not this one's
    assert.deepEqual(value((await w.runtime.request('slice.knowledge', { project: '/elsewhere', specPath: SPEC })) as Outcome<SliceKnowledge[]>), []);
  });

  test('the project\'s .relay/ is kept committed by Relay on its own: all of it, and nothing else; what the owner has staged stays staged', async () => {
    w.world.milestones = [{ key: 'm1', title: 'Milestone one', slices: [SPEC, '.relay/milestones/m1/02-later.md'] }];
    // (the project keeps its plans in its own .relay/, committed)
    useRecordsRoot((project) => path.join(project, '.relay'));
    fs.mkdirSync(path.join(w.repo, '.relay'), { recursive: true });
    fs.writeFileSync(path.join(w.repo, '.relay', 'rules.md'), '# Rules\n');
    git('add', '.relay/rules.md');
    git('commit', '-q', '-m', 'rules');
    await startOn();
    await build();
    await waitFor('the slice to be done', () => record()?.state === 'done', 20000);
    // As the host does once a slice is done: the roadmap is ticked and a topic's contents rewritten, in the project's folder.
    // The owner has a change of their own too
    fs.mkdirSync(path.join(w.repo, '.relay/knowledge/sums'), { recursive: true });
    fs.writeFileSync(path.join(w.repo, '.relay/knowledge/sums/README.md'), 'About 1k tokens in all.\n');
    fs.writeFileSync(path.join(w.repo, '.relay/roadmap.md'), '- [x] 01-parser\n');
    fs.writeFileSync(path.join(w.repo, 'mine.txt'), 'the owner is half way through this\n');
    // An agent's file the owner tweaked by hand is Relay's to keep too; something they staged of their own stays theirs
    fs.mkdirSync(path.join(w.repo, '.relay/agents'), { recursive: true });
    fs.writeFileSync(path.join(w.repo, '.relay/agents/Coder.agent.md'), '---\nname: Coder\n---\nBe brief.\n');
    fs.writeFileSync(path.join(w.repo, 'staged.txt'), 'staged by the owner\n');
    git('add', 'staged.txt');
    await w.runtime.keepRelayFolder();
    // (the slice's receipt is written about now too: it goes in this commit or the next)
    for (let tries = 0; tries < 40 && git('status', '--porcelain', '--', '.relay').trim(); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      await w.runtime.keepRelayFolder();
    }
    assert.equal(git('status', '--porcelain', '--', '.relay').trim(), '');
    const kept = git('log', '--format=%H %s', '-4').split('\n').find((line) => /Relay: keep the project's plans and knowledge$/.test(line))?.split(' ')[0];
    assert.ok(kept, 'committed by Relay on its own');
    assert.match(git('show', '--stat', '--format=', kept as string), /\.relay\/agents\/Coder\.agent\.md[\s\S]*\.relay\/knowledge\/sums\/README\.md[\s\S]*\.relay\/roadmap\.md/);
    assert.deepEqual(git('status', '--porcelain').trim().split('\n'), ['A  staged.txt', '?? mine.txt']);
  });

  test('a job copy left by the old version: one holding work becomes a Side Requests slice "Bring in: …", its work kept on its branch; an empty one is removed; nothing twice', async () => {
    await startOn();
    const lead = await open();
    // Two jobs from a plain chat, as the old version left them: one holds a.txt changed in its copy, one changes nothing
    const job = async (objective: string, change: boolean) => {
      const made = value(w.runtime.orchestrator.runCreate(lead.id, { objective }) as Outcome<{ runId: string }>);
      const copy = value(await (w.runtime.worktrees as NonNullable<typeof w.runtime.worktrees>).create({ folder: w.repo, label: 'job', runId: made.runId }));
      w.runtime.orchestration.setRunWorktree(made.runId, copy.id);
      if (change) {
        fs.writeFileSync(path.join(copy.path, 'a.txt'), 'built by the old version\n');
      }
      return { runId: made.runId, copyId: copy.id, branch: copy.branch };
    };
    const full = await job('Tidy the parser\nand say why', true);
    const empty = await job('Look around', false);
    const copyOf = (id: string) => w.runtime.worktrees?.get(id);
    assert.deepEqual([copyOf(full.copyId)?.state, copyOf(empty.copyId)?.state], ['ready', 'ready']);
    const saved: { root: string; title: string; plan: string }[] = [];
    // (the host saves it as an agent's slice_save does: see the plan's own test)
    const addSlice = async (root: string, slice: { title: string; plan: string }) => (saved.push({ root, ...slice }), { specPath: '.relay/milestones/side-requests/01-bring-in.md' });
    // A slice that could not be saved leaves the copy as it was, to be tried again at the next start
    assert.equal(await w.runtime.bringInJobCopies(async () => ({ problem: 'the roadmap could not be read' })), 0);
    assert.deepEqual([copyOf(full.copyId)?.state, w.runtime.orchestration.getRun(full.runId)?.state], ['ready', 'active']);
    assert.equal(await w.runtime.bringInJobCopies(addSlice), 1);
    assert.deepEqual(saved.map((one) => [one.root, one.title]), [[w.repo, 'Bring in: Tidy the parser']]);
    const branch = full.branch;
    assert.match(saved[0].plan, new RegExp(`^## Outcome\\n\\nThe work of the earlier chat job "Tidy the parser", kept on the branch \`${branch}\`, is in the project\\.$`, 'm'));
    assert.match(saved[0].plan, /^- \[ \] The project's tests pass with this change \(proof: tests\)$/m);
    assert.match(saved[0].plan, new RegExp(`^- \\[ \\] Merge the branch \`${branch}\` into this slice's copy and settle any clash; change nothing else\\.$`, 'm'));
    // Its work is all on its branch, kept, with the copy left in place (removing it would delete the branch)
    assert.match(git('show', `${branch}:a.txt`), /^built by /);
    assert.equal(copyOf(full.copyId)?.state, 'ready');
    assert.equal(git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).trim().length, 40);
    // The empty one is gone; both jobs are closed
    assert.equal(copyOf(empty.copyId)?.state, 'removed');
    assert.deepEqual([w.runtime.orchestration.getRun(full.runId)?.state, w.runtime.orchestration.getRun(empty.runId)?.state], ['completed', 'completed']);
    // A second start does nothing again
    assert.equal(await w.runtime.bringInJobCopies(addSlice), 0);
    assert.equal(saved.length, 1);
  });

  test('the product is run for the owner from its recipe, from the project itself with their real data (a milestone has no branch to run from); one at a time; a start that fails says why', async () => {
    w.world.milestones = [{ key: 'm1', title: 'Milestone one', slices: [SPEC, '.relay/milestones/m1/02-later.md'] }];
    // (the recipe is kept in the project's own .relay/)
    useRecordsRoot((project) => path.join(project, '.relay'));
    await startOn();
    const get = async () => value((await w.runtime.request('product.get', { project: w.repo })) as Outcome<ProductView>);
    // No recipe yet: nothing to run, and that is said
    assert.deepEqual([(await get()).recipe, (await get()).run], [null, null]);
    assert.equal(value((await w.runtime.request('product.start', { project: w.repo, target: 'main' })) as Outcome<ProductView>).run?.reason, 'Relay does not know how to run this project yet.');
    // The recipe, as Lead writes it once; and the owner's content, which is not in git
    fs.mkdirSync(path.join(w.repo, '.relay'), { recursive: true });
    fs.writeFileSync(path.join(w.repo, '.relay', 'run.json'), JSON.stringify({ start: 'npm start', stop: 'npm stop', url: 'http://localhost:5173', content: ['data', '../outside'] }));
    fs.mkdirSync(path.join(w.repo, 'data'));
    fs.writeFileSync(path.join(w.repo, 'data', 'app.db'), 'the real content\n');
    fs.writeFileSync(path.join(w.repo, '.gitignore'), 'data/\n');

    // main: from the project's own folder, on the real content
    const main = value((await w.runtime.request('product.start', { project: w.repo, target: 'main' })) as Outcome<ProductView>);
    assert.deepEqual([main.run?.state, main.run?.target, main.run?.url, main.run?.copied, main.targets.map((target) => target.key)], ['running', 'main', 'http://localhost:5173', false, ['main']]);
    assert.deepEqual(w.tests.calls.filter((call) => call.command === 'npm start').at(-1), { cwd: w.repo, command: 'npm start' });

    // Once a slice is in, there is still only the project to run: a milestone is a group of slices, with no branch
    await build();
    await waitFor('the slice to be done', () => record()?.state === 'done', 20000);
    assert.deepEqual((await get()).targets, [{ key: 'main', title: 'main (what is merged)', kind: 'main' }]);
    assert.deepEqual([(await get()).run?.target, (await get()).run?.copied], ['main', false]);

    // Stopped; and a start that fails says why in a line, with its output kept to read
    assert.equal(value((await w.runtime.request('product.stop', { project: w.repo })) as Outcome<ProductView>).run?.state, 'stopped');
    w.tests.others['npm start'] = { code: 1, tail: 'Pulling images\nError: port 5173 is already allocated.\n' };
    const failed = value((await w.runtime.request('product.start', { project: w.repo, target: 'main' })) as Outcome<ProductView>);
    assert.deepEqual([failed.run?.state, failed.run?.reason], ['failed', 'Start it failed: Error: port 5173 is already allocated']);
    assert.match(value((await w.runtime.request('product.log', { project: w.repo })) as Outcome<{ log: string }>).log, /Pulling images/);
  });

  test('a reviewer required by a path rule is added, with the rule that asked for them', async () => {
    w.world.agents.Security = { onDispatch: steps({ relay: { tool: 'verdict', args: { verdict: 'approve' } } }) };
    w.world.requiredReviewers = (files) => (files.includes('a.txt') ? [{ agent: 'Security', reason: 'pack "auth" requires Security for a.txt' }] : []);
    await startOn();
    await build();
    await merged();
    // (a path rule that names reviewers makes the change risky: a second opinion is asked too)
    const check = events().find((event): event is LogEvent<'check'> => event.kind === 'check');
    assert.equal(check?.data.tier, 'risky');
    assert.deepEqual(check?.data.seats.map((seat) => [seat.agent, seat.reason]).sort(), [
      ['Critic', 'a risky change: a second opinion from another model family'],
      ['Critic', 'named in its plan'],
      ['Security', 'pack "auth" requires Security for a.txt'],
    ].sort());
  });

  test('a slice is started by Relay itself: its pipeline runs with nobody asked to start it; built again after it failed, its builder is told what happened last time', async () => {
    w.tests.results = [{ code: 0 }, { code: 1, tail: '  7 passing\n  2 failing\n' }];
    await startOn();
    const first = value(await w.runtime.slices.start({ specPath: SPEC, cwd: w.repo, agentName: 'Lead' }));
    // No kickoff for the Lead to act on (D.1): the pipeline is under way, with the Coder building and the plan's reviewer named
    assert.deepEqual(w.runtime.journal.listItems(first.session.id).filter((item) => item.kind === 'user_message'), []);
    const brief = (runId: string) => w.runtime.orchestration.listTasks(runId).find((task) => task.role === 'build')?.spec ?? '';
    await waitFor('its build', () => !!brief(first.runId));
    // (the plan's real page, under the records: never a path that is not there in the builder's copy)
    assert.match(brief(first.runId), new RegExp(`^Build the roadmap slice whose plan is at /\\S+/${SPEC.replace(/^\.relay\//, '').replace(/\./g, '\\.')}\\. Read the plan first\\.`));
    assert.equal(brief(first.runId).includes('earlier run'), false);
    await w.held('owner');
    await w.runtime.newCore.settled();

    const second = value(await w.runtime.slices.start({ specPath: SPEC, cwd: w.repo, agentName: 'Lead' }));
    assert.notEqual(second.runId, first.runId);
    await waitFor('its build', () => !!brief(second.runId));
    const told = brief(second.runId);
    assert.ok(told.includes(`An earlier run of this slice (${first.runId}) did not end approved:`), told);
    // (what failed is said in the brief itself: the builder is never sent to read a receipt)
    assert.doesNotMatch(told, /receipt/i);
    assert.ok(told.includes('Its last project check failed: `npm test` (exit code 1, 2 failed and 7 passed).'), told);
    assert.equal(w.runtime.orchestration.getRun(second.runId)?.specPath, SPEC);
  });

  test('an agent in a job\'s copy that writes in the project folder: what its steps named is moved into its copy and the project put back; anything else is left alone', async () => {
    const out = path.join(w.repo, 'docs', 'features.pdf');
    const other = path.join(w.repo, 'notes.txt');
    w.world.agents.Coder.onDispatch = steps(
      { tool: { id: 't1', title: `chrome --headless --print-to-pdf=${out} page.html`, kind: 'execute', status: 'completed' }, unless: NOT_ASKED },
      { write: { path: out, text: 'the pdf\n' }, unless: NOT_ASKED },
      { write: { path: other, text: 'not named by any step\n' }, unless: NOT_ASKED },
      { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED },
      { say: 'The parser reads a file and prints its lines.', only: NOT_ASKED },
    );
    await startOn();
    // (held before the merge, so the copy and the project can be looked at as the builder left them)
    let copyPath = '';
    w.tests.before = async (cwd) => void (/slice/.test(cwd) && (copyPath = cwd));
    await build();
    await waitFor('its builder to have ended', () => !!copyPath);
    assert.equal(fs.existsSync(out), false, 'the project is as it was');
    assert.equal(fs.readFileSync(path.join(copyPath, 'docs', 'features.pdf'), 'utf8'), 'the pdf\n');
    assert.equal(fs.readFileSync(other, 'utf8'), 'not named by any step\n');
    const coder = w.runtime.journal.listSessions().find((session) => session.agentName === 'Coder') as Session;
    assert.deepEqual(w.runtime.journal.listItems(coder.id).filter((item) => item.payload.noticeKind === 'outside_copy').map((item) => item.payload.files), [['docs/features.pdf']]);
    assert.equal(w.world.warnings('session.wrote_outside_copy').length, 1);
    await merged();
  });

  test('while a job\'s work is being added, no new work starts in its copy; a task\'s way of starting is kept for a restart', async () => {
    // (the job is at work: its tests are held while it is looked at)
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inTests = false;
    w.tests.before = async (cwd) => {
      if (/slice/.test(cwd)) {
        inTests = true;
        await gate;
      }
    };
    await startOn();
    await build();
    await waitFor('its tests to be at work', () => inTests);
    const runId = record()?.runId as string;
    const run = w.runtime.orchestration.getRun(runId) as NonNullable<ReturnType<typeof w.runtime.orchestration.getRun>>;
    w.runtime.orchestrator.landing.add(runId);
    const refused = w.runtime.orchestrator.startTask(run, { title: 'One more thing', spec: 'x', role: 'other', agent: 'Coder' });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? '' : refused.detail ?? '', /being added to the project right now/);
    w.runtime.orchestrator.landing.delete(runId);
    const started = value(w.runtime.orchestrator.startTask(run, { title: 'Look only', spec: 'x', role: 'other', agent: 'Critic', lookOnly: true }));
    assert.deepEqual(w.runtime.orchestration.taskOptions(started.taskId), { lookOnly: true });
    release();
    await w.runtime.orchestrator.stopRun(runId);
  });
  test('the owner stops a build: it is stopped, not failed, and its next build carries on in the same copy, from its work', async () => {
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'half.txt', text: 'half done\n' } }, { wait: 60000 });
    await startOn();
    await build();
    const copyOf = () => w.runtime.worktrees?.list().find((copy) => copy.runId === record()?.runId);
    await waitFor('the half-done work in its copy', () => { const copy = copyOf(); return !!copy && fs.existsSync(path.join(copy.path, 'half.txt')); });
    const stop = async () => {
      const answer = await w.runtime.request('slice.stop', { project: w.repo, specPath: SPEC });
      return answer.ok ? answer.value.problem : `refused: ${answer.error.issues.join(' ')}`;
    };
    assert.equal(await stop(), null);
    await waitFor('its record to say stopped', () => record()?.state === 'stopped');
    assert.equal(heldOf(events())?.kind, 'stopped');
    // (the pipeline's own word for carrying on: the owner is told a build again goes on from the kept work)
    assert.match(heldOf(events())?.will ?? '', /carry on from that work/);
    // (stopped again: there is nothing under way to stop)
    assert.match(String(await stop()), /not being built/);
    const kept = copyOf()?.id as string;
    const firstRun = record()?.runId as string;
    await waitFor('its job to be stopped', () => w.runtime.orchestration.getRun(firstRun)?.state === 'stopped');
    await build();
    await waitFor('a new run', () => record()?.runId !== firstRun);
    const second = record()?.runId as string;
    assert.equal(w.runtime.orchestration.getRun(second)?.worktreeId, kept, 'the new build works in the copy that holds the stopped work');
    assert.equal(w.runtime.worktrees?.get(kept)?.runId, second);
    await stop();
  });
});

suite('The slices the pipeline still has to move', () => {
  test('with 200 finished slices and 2 in progress, the 2 are found from the state on their rows, not from any list', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-unfinished-'));
    const core = new StoreCore({ path: path.join(tmp, 'relay.db'), clock: { now: () => 0 }, migrations: MIGRATIONS });
    try {
      const row = (id: string, coreState: string) => core.run("INSERT INTO slices (id, project, spec_path, state, core_state, created_at, updated_at) VALUES (?, '/p', ?, 'running', ?, 0, 0)", id, `${id}.md`, coreState);
      for (let i = 0; i < 200; i++) {
        row(`done-${i}`, i % 2 ? 'merged' : 'released');
        // (a list that says otherwise: read, it would make each of them unfinished)
        core.run("INSERT INTO slice_log (slice_id, seq, at, kind, data_json) VALUES (?, 1, 0, 'state', '{\"to\":\"building\"}')", `done-${i}`);
      }
      row('one', 'building');
      row('two', 'checking');
      assert.deepEqual(new SliceLog(core).unfinished(), ['one', 'two']);
    } finally {
      core.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
