// test-seconds: 32
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NOT_ASKED, pipelineWorld, SPEC, steps, waitFor } from './pipelineFixture';
import { LocalTestSlots } from './testSlots';
import { serviceDown } from '../product/ProductRuns';
import { activityOfLog, heldOf, progressOf, stateOf, timesOf, triesOf, type LogEvent } from './sliceLog';

/**
 * The six-state pipeline, driven through the engine with scripted agents on a real repository (docs/plans/relay-core.md,
 * stage 3). Each case is one of the ways a slice went wrong in the evidence; each ends with the slice Merged, or held
 * with one plain question, and never anything in between.
 */
suite('The new core: the slice pipeline', function () {
  this.timeout(120000);
  const w = pipelineWorld();
  const { git, subjects, read, marker, record, events, kinds, startOn, build, merged, questions } = w;

  test('the straight path: built, tested, checked and merged by Relay; the builder reports nothing, and the owner is asked nothing', async () => {
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds(), ['begun', '→building', 'build:build', 'agent_ended', 'copy', 'diff:1', '→testing', 'test:0', '→checking', 'check', 'review:review', 'agent_ended', 'verdict:approve', 'round', 'approved', 'does_now:', 'agent_ended', 'does_now', 'merge:started', 'merge:merged', '→merged']);
    assert.equal(read('a.txt'), 'built\n');
    assert.equal(subjects().length, 2, subjects().join(' | '));
    assert.equal(git('status', '--porcelain'), '');
    const slice = record();
    assert.equal(slice?.state, 'done');
    assert.equal(slice?.doesNow, 'The parser reads a file and prints its lines.');
    assert.equal(slice?.mergeCommit, git('rev-parse', '--short=7', 'HEAD'));
    assert.deepEqual(questions(), [], 'nothing was asked');
    // Its build chat is done at the merge: off "Your turn"
    assert.deepEqual(w.buildChat(), { doneAt: w.runtime.orchestration.landedAt(slice?.runId as string), yourTurn: false });
    // What the screens read: the view's derived fields, and the Activity, from the list alone
    const view = (await w.runtime.request('slices.list', { project: w.repo })) as { ok: true; value: { core?: { state: string; proof: string } }[] };
    assert.equal(view.value[0].core?.state, 'merged');
    assert.match(view.value[0].core?.proof ?? '', /^tests passed · Small check: Critic approved · merged as [0-9a-f]{7}$/);
    // Where it is, as every reader (`get`, `list`, `byId`, `view`) sees it, comes from the same event list even if the
    // raw slices.state column still lags behind: done, nothing under way, its checks approved
    w.runtime['core'].run("UPDATE slices SET state = 'reviewing' WHERE id = ?", slice?.id ?? '');
    const rawState = w.runtime['core'].get<{ state: string }>('SELECT state FROM slices WHERE id = ?', slice?.id ?? '')?.state;
    const lagging = w.runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>);
    assert.deepEqual([rawState, record()?.state, lagging.state, lagging.live, lagging.progress, lagging.core?.review.stage, lagging.detail], ['reviewing', 'done', 'done', null, null, 'approved', `merged into ${slice?.mergedInto ?? 'your branch'} as ${slice?.mergeCommit}`]);
    w.runtime['core'].run("UPDATE slices SET state = 'done' WHERE id = ?", slice?.id ?? '');
    const activity = (await w.runtime.request('slice.activity', { project: w.repo, specPath: SPEC })) as { ok: true; value: { step: string; text: string }[] };
    assert.deepEqual(activity.value.map((entry) => entry.step), ['Build', 'Build', 'Build', 'Test', 'Check: Small', 'Check: Small', 'Check: Small', 'Merged', 'Merged', 'Merged']);
    // Unchanged main skipped re-running tests in the merge copy and recorded retest_skipped
    assert.equal(w.tests.calls.some((call) => call.cwd === w.repo || /merge$/.test(call.cwd)), false);
    assert.equal(w.runtime.git.list(w.repo).some((action) => action.kind === 'retest_skipped' && action.runId === slice?.runId), true);
  });
  test('a project with its own rule for commit messages (a commit-msg hook that takes only "type(scope): subject"): every commit Relay makes there is one the rule takes; the hook is asked, never run by a commit, and changes nothing', async () => {
    // The project's rule, as tiktok has one: a hook git is set to use, that names the scopes it takes. It also writes
    // in the file it is given, as some do: that must never reach a commit
    const asked = marker('hook-asked');
    fs.mkdirSync(path.join(w.repo, '.githooks'));
    fs.writeFileSync(
      path.join(w.repo, '.githooks', 'commit-msg'),
      `#!/bin/sh\necho "$1" >> "${asked}"\nsubject=$(head -n 1 "$1")\necho "written by the hook" >> "$1"\necho "$subject" | grep -Eq '^(feat|fix|chore|docs|test|revert)\\((web|repo|docs)\\): [^ ].{0,60}$' || { echo "commit-check: \\"$subject\\": not 'type(scope): subject' with type feat|fix|chore|docs|test|revert and scope web|repo|docs" >&2; exit 1; }\n`,
      { mode: 0o755 },
    );
    git('config', 'core.hooksPath', '.githooks');
    git('add', '-A');
    execFileSync('git', ['commit', '-q', '--no-verify', '-m', 'chore(repo): add the commit rule'], { cwd: w.repo });
    fs.rmSync(asked, { force: true });
    await startOn();
    // Another tool leaves a file in the folder: Relay commits it at the merge, under the same rule
    fs.writeFileSync(path.join(w.repo, 'left-by-another-tool.txt'), 'x\n');
    await build();
    await merged();
    assert.deepEqual(subjects(), ['feat(repo): 01-parser', 'chore(repo): changes made outside Relay', 'chore(repo): add the commit rule', 'start']);
    assert.doesNotMatch(git('log', '--format=%B', 'main'), /written by the hook/);
    // The hook was asked about a file of the message alone, in a folder of its own: never git's own message file
    const files = fs.readFileSync(asked, 'utf8').trim().split('\n');
    assert.ok(files.length >= 2);
    assert.ok(files.every((file) => /relay-msg-[^/]+\/COMMIT_EDITMSG$/.test(file)), files.join(' '));
    // Nothing was refused in the end, so nothing is said of it, and nobody was asked
    assert.equal(events().some((event) => event.kind === 'note' && /rule for commit messages/.test(event.data.text)), false);
    assert.deepEqual(questions(), []);
    assert.equal(git('status', '--porcelain'), '');
  });

  test('a rule that takes no message Relay can write never stops a merge: it is committed all the same, and the slice\'s list says so', async () => {
    fs.mkdirSync(path.join(w.repo, '.githooks'));
    fs.writeFileSync(path.join(w.repo, '.githooks', 'commit-msg'), '#!/bin/sh\necho "commit-check: every subject needs a ticket, like ABC-123" >&2\nexit 1\n', { mode: 0o755 });
    git('config', 'core.hooksPath', '.githooks');
    git('add', '-A');
    execFileSync('git', ['commit', '-q', '--no-verify', '-m', 'the rule'], { cwd: w.repo });
    await startOn();
    await build();
    await merged();
    assert.deepEqual(subjects(), ['feat: 01-parser', 'the rule', 'start']);
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note' && /rule for commit messages/.test(event.data.text)).map((event) => event.data.text), ['the project\'s own rule for commit messages refused "feat: 01-parser" and Relay\'s second wording of it (commit-check: every subject needs a ticket, like ABC-123): it is committed with that message all the same']);
    assert.deepEqual(questions(), []);
  });

  test('the owner\'s data cannot be backed up because the product is not running: there is no live data to protect, so the slice is merged and its list says no backup was taken', async () => {
    // tiktok, 2026-11-30: "Your data could not be backed up: service "db" is not running", held to be tried again for ever
    fs.mkdirSync(path.join(fs.realpathSync(w.world.dir), 'records'), { recursive: true });
    fs.writeFileSync(path.join(fs.realpathSync(w.world.dir), 'records', 'run.json'), JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', backup: 'make backup' }));
    w.tests.others['make backup'] = { code: 1, tail: 'service "db" is not running' };
    await startOn();
    await build();
    await merged();
    assert.equal(w.tests.calls.filter((call) => call.command === 'make backup' && call.cwd === w.repo).length, 1, 'tried once, in the project folder');
    assert.equal(kinds().includes('merge:blocked'), false, kinds().join(' '));
    assert.equal(kinds().includes('held:retrying'), false);
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text), ['no backup of your data was taken: the product was not running']);
    assert.deepEqual(questions(), []);
  });

  test('the product runs but the service that holds its data is down (tiktok, Side Requests 09: "service \\"db\\" is not running"): no live data to protect, so it is merged at once, with a quiet note', async () => {
    fs.mkdirSync(path.join(fs.realpathSync(w.world.dir), 'records'), { recursive: true });
    fs.writeFileSync(path.join(fs.realpathSync(w.world.dir), 'records', 'run.json'), JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', backup: 'docker compose exec -T db pg_dump -U app app' }));
    w.tests.others['docker compose exec -T db pg_dump -U app app'] = { code: 1, tail: 'service "db" is not running' };
    w.world.ports[5199] = { pid: '4242', command: 'node server.js' };
    await startOn();
    await build();
    await merged();
    assert.equal(w.tests.calls.filter((call) => call.command.includes('pg_dump')).length, 1, 'tried once');
    assert.equal(kinds().includes('held:retrying'), false, kinds().join(' '));
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text), ['no backup of your data was taken: its database (db) was not running']);
    assert.equal(record()?.state, 'done');
    assert.deepEqual([serviceDown('Error: no such service: postgres', undefined), serviceDown('container wan-db-1 is not running', 'docker compose -f x.yml exec -T -u postgres db pg_dumpall'), serviceDown('pg_dump: error: out of disk', 'docker compose exec -T db pg_dump')], ['postgres', 'db', undefined]);
  });

  test('the product is running and its backup fails: the merge is held and tried again by itself, three goes; then it is merged with a loud note, and the owner is never asked', async () => {
    fs.mkdirSync(path.join(fs.realpathSync(w.world.dir), 'records'), { recursive: true });
    fs.writeFileSync(path.join(fs.realpathSync(w.world.dir), 'records', 'run.json'), JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', backup: 'make backup' }));
    w.tests.others['make backup'] = { code: 1, tail: 'pg_dump: error: out of disk' };
    // (something answers at the product's address: it runs, started outside Relay)
    w.world.ports[5199] = { pid: '4242', command: 'node server.js' };
    await startOn();
    await build();
    await merged();
    assert.equal(w.tests.calls.filter((call) => call.command === 'make backup').length, 3);
    assert.equal(kinds().filter((kind) => kind === 'merge:blocked').length, 2, kinds().join(' '));
    assert.equal(kinds().filter((kind) => kind === 'held:retrying').length, 2);
    const held = events().find((event): event is LogEvent<'held'> => event.kind === 'held');
    assert.equal(held?.data.text, 'Your data could not be backed up: pg_dump: error: out of disk.');
    assert.equal(held?.data.will, 'Relay tries again by itself.');
    // (each try said once in its Activity, by its hold, in one grammatical line)
    const said = activityOfLog(events()).map((entry) => entry.text).filter((text) => /backed up/i.test(text));
    assert.deepEqual(said.slice(0, 2), ['your data could not be backed up: pg_dump: error: out of disk. Relay tries again by itself.', 'your data could not be backed up: pg_dump: error: out of disk. Relay tries again by itself.']);
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text), ['NO BACKUP OF YOUR DATA WAS TAKEN BEFORE THIS MERGE. Relay tried 3 times and each failed. Your data could not be backed up: pg_dump: error: out of disk. Back it up from the Run page before you use what this slice changed']);
    assert.deepEqual(questions(), []);
    assert.equal(record()?.state, 'done');
  });

  test('a merge lands while the product runs: its refresh rule runs once in the project folder, and the slice\'s list says "product refreshed" after it is merged', async () => {
    // (wan-editor, 2026-11-30: the daemons kept the old code until someone restarted them by hand)
    fs.mkdirSync(path.join(fs.realpathSync(w.world.dir), 'records'), { recursive: true });
    fs.writeFileSync(path.join(fs.realpathSync(w.world.dir), 'records', 'run.json'), JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', refresh: [{ when: '*', run: 'make reload', what: 'reloaded the daemons' }] }));
    w.world.ports[5199] = { pid: '4242', command: 'node server.js' };
    w.world.refreshTiming = { settleMs: 30, answerMs: 5 };
    await startOn();
    await build();
    await merged();
    await waitFor('the refresh', () => events().some((event) => event.kind === 'refreshed'));
    assert.deepEqual(w.tests.calls.filter((call) => call.command === 'make reload').map((call) => call.cwd), [w.repo]);
    const refreshed = events().find((event): event is LogEvent<'refreshed'> => event.kind === 'refreshed');
    assert.equal(refreshed?.data.ok, true);
    assert.match(refreshed?.data.text ?? '', /^reloaded the daemons · \d+ s$/);
    assert.deepEqual(kinds().slice(-2), ['→merged', 'refreshed']);
    assert.match(w.runtime.product.view(w.repo).refresh?.line ?? '', /^Refreshed after 01 merged: reloaded the daemons · \d+ s$/);
    assert.deepEqual(questions(), []);
  });

  test('a clash at the merge: the lock is given back first, its builder settles it in its own copy as a step of the pipeline, and the slice is still merged; the owner is asked nothing', async () => {
    // (the builder settles a clash by writing the file whole, without git's markers, and ending its reply: Relay finishes the merge)
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    let changed = false;
    w.tests.before = async () => {
      if (!changed) {
        changed = true;
        fs.writeFileSync(path.join(w.repo, 'a.txt'), 'changed outside Relay\n');
      }
    };
    // Whenever its builder is given a step, nothing holds the merge lock
    const held: { reason: string; lock: number; queue: number }[] = [];
    w.runtime.pipeline.crashAt = (point) => {
      if (point === 'builder_started') {
        // (the step is about to be written: what it is for is the state it entered)
        const open = { data: { reason: events().filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1)?.data.why } };
        held.push({ reason: open?.data.reason ?? '', lock: w.runtime.orchestrator.landing.size, queue: (w.runtime as unknown as { mergeQueue: unknown[] }).mergeQueue.length });
      }
      return false;
    };
    await build();
    await merged();
    assert.deepEqual(subjects(), ['feat: 01-parser', 'chore: changes made outside Relay', 'start']);
    assert.match(read('a.txt'), /^built by /);
    assert.deepEqual(kinds().filter((kind) => /^(merge|→|build)/.test(kind)), ['→building', 'build:build', '→testing', '→checking', 'merge:started', 'merge:clash', 'merge:gave_way', '→building', 'build:clash', '→testing', '→checking', 'merge:started', 'merge:merged', '→merged']);
    assert.deepEqual(held.find((one) => one.reason === 'clash'), { reason: 'clash', lock: 0, queue: 0 }, 'the lock was given back before its builder was asked to settle the clash');
    // No separate task under the lock: its builder's own step, in its own chat, with the files named
    assert.equal(w.runtime.orchestration.listTasks(record()?.runId as string).some((task) => task.title.startsWith('Settle a clash')), false);
    const step = events().find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.reason === 'clash');
    assert.match(step?.data.brief ?? '', /both changed a\.txt/);
    assert.match(step?.data.brief ?? '', /Then end your reply\./);
    assert.doesNotMatch(step?.data.brief ?? '', /report_done/);
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text.replace(/[0-9a-f]{7}/, 'COMMIT')), ['1 file was changed outside Relay and committed as COMMIT: a.txt.', 'it changes a.txt, which work merged before it changed too: Coder settled the clash in its own copy']);
    assert.deepEqual(questions(), []);
  });

  for (const point of ['builder_started', 'agent_ended', 'measured', 'tests_ran', 'reviewer_started', 'verdicts_in', 'merge_started', 'merge_ended']) {
    test(`a crash at "${point}", then advance: the step is done again safely, the slice ends Merged, and there is one commit on main`, async () => {
      await startOn();
      let crashed = 0;
      w.runtime.pipeline.crashAt = (at) => at === point && crashed++ === 0;
      await build();
      await waitFor('the crash', () => crashed > 0);
      await w.runtime.pipeline.quiet();
      await w.runtime.pipeline.advance((record() as NonNullable<ReturnType<typeof record>>).id);
      await merged();
      assert.deepEqual(subjects(), ['feat: 01-parser', 'start'], 'one commit on main');
      const tasks = w.runtime.orchestration.listTasks(record()?.runId as string);
      assert.equal(tasks.filter((task) => task.role === 'build').length, 1, 'the builder was not started twice');
      assert.equal(tasks.filter((task) => task.role === 'review').length, 1, 'the reviewer was not started twice');
      assert.equal(kinds().filter((kind) => kind === '→merged').length, 1);
      assert.equal(kinds().filter((kind) => kind === 'merge:merged').length, 1);
    });
  }

  test('Relay is restarted while the builder works: its step is given again at the next start, and the slice is merged', async () => {
    const count = marker('coder-count');
    w.world.agents.Coder.onDispatch = steps({ wait: 60000, nth: { file: count, is: [1] }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await waitFor('the builder to be at work', () => fs.existsSync(count));
    await w.runtime.shutdown();
    w.runtime = await w.world.start();
    await merged();
    assert.equal(events().some((event) => event.kind === 'agent_ended' && !event.data.ok), true, 'the go that was cut off is on record');
    assert.deepEqual(subjects(), ['feat: 01-parser', 'start']);
  });

  test('Relay is killed while the builder works, and carries on at the next start (the product\'s way): the builder is told to simply end its reply, and a report it makes all the same wakes nobody', async () => {
    // (what a real builder did, 2026-11-29: told "report with report_done" after the restart, it did, and Lead was woken for a reply with nothing to do)
    const count = marker('coder-count');
    w.world.continueAfterRestart = true;
    w.world.agents.Coder.onDispatch = steps({ wait: 60000, nth: { file: count, is: [1] }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.world.agents.Coder.onMail = steps({ write: { path: 'a.txt', text: 'built\n' } }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'Built the parser.', doesNow: 'The parser reads a file.' } } });
    await startOn();
    await build();
    await waitFor('the builder to be at work', () => fs.existsSync(count));
    await w.runtime.shutdown();
    w.runtime = await w.world.start();
    await merged();
    assert.deepEqual(subjects(), ['feat: 01-parser', 'start']);
    const run = w.runtime.orchestration.getRun(record()?.runId as string);
    const builder = w.runtime.orchestration.listRunDispatches(run?.id as string)[0].sessionId as string;
    const told = w.runtime.journal.listItems(builder).filter((item) => item.kind === 'user_message').map((item) => String(item.payload.text));
    assert.equal(kinds().includes('copy'), true, 'how its copy was made ready is still said, though Relay restarted since it was made');
    assert.match(told[1], /^\[restart\] You were cut off/);
    assert.match(told[1], /simply end your reply/);
    assert.doesNotMatch(told[1], /report_done/);
    // Lead's chat, which is in charge of the job, was sent nothing and made no reply
    const lead = run?.coordinatorSessionId as string;
    assert.deepEqual(w.runtime.orchestration.inbox(lead).filter((message) => message.type === 'worker_done'), []);
    assert.deepEqual(w.runtime.journal.listTurns(lead), []);
    assert.equal(record()?.doesNow, 'The parser reads a file.');
    assert.deepEqual(questions(), []);
  });

  test('two slices side by side: each in its own copy, both merged, one commit each', async () => {
    const OTHER = '.relay/milestones/m1/02-other.md';
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, only: '01-parser\\.md' }, { write: { path: 'c.txt', text: 'other\n' }, only: '02-other\\.md' }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await build(OTHER);
    assert.equal(w.runtime.activeSpecs().length, 2);
    await merged();
    await merged(OTHER);
    assert.deepEqual(subjects().sort(), ['feat: 01-parser', 'feat: 02-other', 'start']);
    assert.equal(read('a.txt'), 'built\n');
    assert.equal(read('c.txt'), 'other\n');
    assert.equal(w.runtime.activeSpecs().length, 0);
    // The one merged second found main had moved on since its copy started: the other slice, by its number and commit
    const [first, second] = [SPEC, OTHER].sort((a, b) => (record(a)?.mergedAt ?? 0) - (record(b)?.mergedAt ?? 0));
    const behind = events(second).find((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'behind');
    assert.equal(events(first).some((event) => event.kind === 'merge' && event.data.step === 'behind'), false, 'main had not moved for the first');
    assert.deepEqual(behind?.data.slices?.map((slice) => [slice.tag, slice.commit]), [[first === SPEC ? '01' : '02', record(first)?.mergeCommit]]);
    assert.equal(behind?.data.commits, 1);
    assert.equal(behind?.data.base, w.runtime.worktrees?.get(w.runtime.orchestration.getRun(record(second)?.runId as string)?.worktreeId as string)?.baseCommit);
  });

  test('the owner stops a slice: it is held as stopped, its work kept; stopped is not a state', async () => {
    const count = marker('coder-count');
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, nth: { file: count, is: [1] } }, { wait: 60000 });
    await startOn();
    await build();
    await waitFor('the builder to be at work', () => fs.existsSync(count) && w.runtime.worktrees?.list().some((copy) => fs.existsSync(path.join(copy.path, 'a.txt')) && fs.readFileSync(path.join(copy.path, 'a.txt'), 'utf8') === 'built\n') === true);
    const stopped = (await w.runtime.request('slice.stop', { project: w.repo, specPath: SPEC })) as { ok: boolean; value: { problem: string | null } };
    assert.equal(stopped.value.problem, null);
    await waitFor('its record to say stopped', () => record()?.state === 'stopped');
    assert.equal(heldOf(events())?.kind, 'stopped');
    assert.equal(stateOf(events()), 'building');
    assert.equal(w.runtime.worktrees?.list().filter((copy) => copy.state === 'ready').length, 1, 'its copy, with its work, is kept');
  });

  // What the first run with real agents showed, or left to be closed (docs/plans/relay-core.md, "Proved with a real agent")

  test('the tests run on the merged result are in the slice\'s list: its Activity says them under Merged, and they are no try of its builder\'s', async () => {
    await startOn();
    // Advance main once the slice copy starts testing so merged-result tests run
    let moved = false;
    w.tests.before = async (cwd) => {
      if (!moved && /slice/.test(cwd)) {
        moved = true;
        fs.writeFileSync(path.join(w.repo, 'other.txt'), 'moved main\n');
        git('add', 'other.txt');
        git('commit', '-q', '-m', 'main moved');
      }
    };
    await build();
    await merged();
    const runs = events().filter((event): event is LogEvent<'test'> => event.kind === 'test');
    assert.deepEqual(runs.map((event) => !!event.data.merged), [false, true]);
    assert.equal(runs[1].seq > (events().find((event) => event.kind === 'merge' && event.data.step === 'started') as LogEvent).seq, true);
    assert.equal(triesOf(events()).testsFailed, 0);
    const activity = (await w.runtime.request('slice.activity', { project: w.repo, specPath: SPEC })) as { ok: true; value: { step: string; text: string }[] };
    assert.deepEqual(activity.value.filter((entry) => entry.step === 'Merged').map((entry) => entry.text.replace(/[0-9a-f]{7}/, 'COMMIT')), ['said what it does now: The parser reads a file and prints its lines.', 'began the merge: approved by Critic in round 1', 'found main had moved on: 01 started from COMMIT; 1 commit since', 'ran npm test on the merged result · passed', 'added it to the project as COMMIT']);
  });

  test('a merged result that fails once and passes when run again on the same tree is a flaky test: it is merged, with a note naming it, and no agent is called', async () => {
    // (the baseline, its copy, then the merged result: fails once, passes on the second run of the same tree)
    w.tests.results = [{ code: 0 }, { code: 0 }, { code: 1, tail: '1 failing: once merged\n' }, { code: 0 }];
    await startOn();
    let moved = false;
    w.tests.before = async (cwd) => {
      if (!moved && /slice/.test(cwd)) {
        moved = true;
        fs.writeFileSync(path.join(w.repo, 'other.txt'), 'moved main\n');
        git('add', 'other.txt');
        git('commit', '-q', '-m', 'main moved');
      }
    };
    await build();
    await merged();
    const runs = events().filter((event): event is LogEvent<'test'> => event.kind === 'test');
    assert.deepEqual(runs.map((event) => `${event.data.exit}${event.data.merged ? ' merged' : ''}${event.data.rerun ? ' again' : ''}`), ['0', '1 merged', '0 merged again']);
    assert.equal(runs[1].data.stamp, runs[2].data.stamp, 'run again on exactly the same tree');
    assert.equal(triesOf(events()).testsFailed, 0, 'a failure on the merged result is no try of its builder\'s');
    assert.deepEqual(events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text), ['flaky: the tests failed, then passed when run again on the same files (on the merged result)']);
    assert.deepEqual(kinds().filter((kind) => /^(merge|build)/.test(kind)), ['build:build', 'merge:started', 'merge:merged'], 'it did not give way, and its builder was not called');
    assert.deepEqual(events().filter((event): event is LogEvent<'merge_step'> => event.kind === 'merge_step').map((event) => event.data.name), ['tidied', 'combined', 'tested', 'moved'], 'the merge\'s own steps are on record, with their times');
    assert.deepEqual(questions(), []);
  });

  test('A\'s merged result fails twice: A gives the merge lock back at once and goes back to building in its own copy, B (approved, waiting) merges straight away, and A, fixed, joins the back of the queue and merges after B', async () => {
    const OTHER = '.relay/milestones/m1/02-other.md';
    // A builds a.txt; B, a little later, c.txt. Given A back from the merge, its builder fixes a.txt
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'A fixed\n' }, only: 'merged into main since' },
      { write: { path: 'a.txt', text: 'A\n' }, only: '01-parser\\.md', unless: NOT_ASKED },
      { wait: 300, only: '02-other\\.md', unless: NOT_ASKED },
      { write: { path: 'c.txt', text: 'B\n' }, only: '02-other\\.md', unless: NOT_ASKED },
      { say: 'It reads a file.', only: NOT_ASKED },
    );
    await startOn();
    // A's merged result fails (twice, on the same tree) for as long as it holds A's first try; nothing else ever fails
    const inMerge = (cwd: string) => /[\\/]merge$/.test(cwd);
    const aIs = (cwd: string) => (fs.existsSync(path.join(cwd, 'a.txt')) ? fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8') : '');
    w.tests.decide = (cwd) => (inMerge(cwd) && aIs(cwd) === 'A\n' ? { code: 1, tail: '1 failing: test_a\n' } : { code: 0 });
    // (A's first merge waits for B to be queued behind it, so B is seen to wait for the lock and then take it at once;
    // advance main once A begins testing so A runs merged-result tests even before B merges)
    let moved = false;
    w.tests.before = async (cwd) => {
      if (!moved && /slice/.test(cwd) && aIs(cwd) === 'A\n') {
        moved = true;
        fs.writeFileSync(path.join(w.repo, 'other.txt'), 'moved main\n');
        git('add', 'other.txt');
        git('commit', '-q', '-m', 'main moved');
      }
      if (inMerge(cwd) && aIs(cwd) === 'A\n') {
        await waitFor('B to wait for the merge lock', () => events(OTHER).some((event) => event.kind === 'merge' && event.data.step === 'waiting_lock'));
      }
    };
    const lockAt: { reason: string; lock: string[] }[] = [];
    w.runtime.pipeline.crashAt = (point, sliceId) => {
      if (point === 'builder_started' && sliceId === record()?.id) {
        // (the step is about to be written: what it is for is the state it entered)
        const open = { data: { reason: events().filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1)?.data.why } };
        lockAt.push({ reason: open?.data.reason ?? '', lock: [...w.runtime.orchestrator.landing] });
      }
      return false;
    };
    await build();
    await waitFor('A to be built', () => events().some((event) => event.kind === 'diff'));
    await build(OTHER);
    await merged(OTHER);
    await merged();
    // B went in first, then A: one commit each, A's fixed
    assert.deepEqual(subjects(), ['feat: 01-parser', 'feat: 02-other', 'main moved', 'start']);
    assert.equal(read('a.txt'), 'A fixed\n');
    assert.equal(read('c.txt'), 'B\n');
    // A: failed on the merged result twice (run again on the same tree), gave way, built again in its copy, merged
    assert.deepEqual(kinds().filter((kind) => /^(test|merge|→|build)/.test(kind)), ['→building', 'build:build', '→testing', 'test:0', '→checking', 'merge:started', 'test:1 (merged)', 'test:1 (merged)', 'merge:gave_way', '→building', 'build:tests', '→testing', 'test:0', '→checking', 'merge:started', 'test:0 (merged)', 'merge:merged', '→merged']);
    const gave = events().find((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'gave_way');
    assert.equal(gave?.data.why, 'tests');
    // (A did not hold the merge lock while its builder worked; B may have, merging meanwhile)
    const whileFixing = lockAt.find((one) => one.reason === 'tests');
    assert.ok(whileFixing, JSON.stringify(lockAt));
    assert.equal(whileFixing.lock.includes(record()?.runId as string), false, 'A gave the merge lock back before its builder was asked');
    assert.equal(whileFixing.lock.every((runId) => runId === record(OTHER)?.runId), true, JSON.stringify(whileFixing));
    // Its builder was given the failing test by name, with main brought into its copy first (B's file is there)
    const fix = events().find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.reason === 'tests');
    assert.match(fix?.data.brief ?? '', /run twice there and failed both times/);
    assert.match(fix?.data.brief ?? '', /1 failing: test_a/);
    // B waited for the lock behind A ("m1 01"), and took it as soon as A gave way: before A's builder was even started
    const bWait = events(OTHER).filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'waiting_lock');
    assert.deepEqual(bWait.map((event) => [event.data.behind, typeof event.data.ms]), [['m1 01', 'undefined'], ['m1 01', 'number']]);
    assert.ok(bWait[1].at <= (fix as LogEvent).at, 'B had the lock before A\'s builder was given its step');
    // (A, fixed, came back to the merge after B had taken the lock: B is in main before A)
    const bMerged = events(OTHER).find((event) => event.kind === 'merge' && event.data.step === 'merged') as LogEvent;
    const aMerged = events().find((event) => event.kind === 'merge' && event.data.step === 'merged') as LogEvent;
    assert.ok(bMerged.at < aMerged.at);
    // Said in A's Activity as it was
    const activity = (await w.runtime.request('slice.activity', { project: w.repo, specPath: SPEC })) as { ok: true; value: { step: string; text: string }[] };
    assert.equal(activity.value.some((entry) => entry.text === 'merge: gave way (its merged result failed) · back to building'), true, activity.value.map((entry) => entry.text).join('\n'));
    assert.deepEqual(questions(), []);
  });

  test('test slots: with one slot on this computer, no two of Relay\'s test runs ever overlap, across slices and with another project\'s run; the slice that waits says so in its line and its list', async () => {
    const slots = new LocalTestSlots(1);
    w.world.testSlots = slots;
    const OTHER = '.relay/milestones/m1/02-other.md';
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, only: '01-parser\\.md', unless: NOT_ASKED }, { write: { path: 'c.txt', text: 'other\n' }, only: '02-other\\.md', unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    // Each run of the tests takes a moment, so two that could overlap would
    w.tests.before = () => new Promise((resolve) => setTimeout(resolve, 60));
    // Another project's engine holds the one slot while this one builds (as the main process's queue would)
    const other = slots.for('tiktok');
    const release = await other.take('the tests of M2 11');
    await build();
    await waitFor('the slice to wait for the other project\'s run', () => events().some((event) => event.kind === 'merge' && event.data.step === 'waiting_slot'));
    assert.equal(progressOf(events()), 'waiting for the tests of M2 11 in tiktok to finish');
    const view = (await w.runtime.request('slices.list', { project: w.repo })) as { ok: true; value: { specPath: string; core?: { line: string } }[] };
    assert.equal(view.value.find((one) => one.specPath === SPEC)?.core?.line, 'waiting for the tests of M2 11 in tiktok to finish');
    assert.equal(w.tests.running, 0, 'nothing of this project ran while the other held the slot');
    await new Promise((resolve) => setTimeout(resolve, 120));
    release();
    await build(OTHER);
    await merged();
    await merged(OTHER);
    assert.equal(w.tests.most, 1, 'never two of Relay\'s test runs at once');
    const waits = events().filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'waiting_slot');
    assert.equal(waits[0].data.behind, 'the tests of M2 11 in tiktok');
    assert.ok((waits.find((event) => event.data.ms !== undefined)?.data.ms ?? 0) >= 90, JSON.stringify(waits));
    assert.ok(timesOf(events(), Date.now()).waitingTests >= 90);
    assert.deepEqual(slots.counts, { holding: 0, waiting: 0 }, 'every slot was given back');
  });

  test('a clash retry starts fresh and compact: a new chat, the clash files, and a stat of its own side only, never the files main brought in', async () => {
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    let changed = false;
    w.tests.before = async () => {
      if (!changed) {
        changed = true;
        fs.writeFileSync(path.join(w.repo, 'a.txt'), 'changed outside Relay\n');
        fs.writeFileSync(path.join(w.repo, 'b.txt'), 'main moved b too\n');
      }
    };
    await build();
    await merged();
    const goes = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build');
    assert.deepEqual(goes.map((event) => event.data.reason), ['build', 'clash']);
    const dispatches = w.runtime.orchestration.listRunDispatches(record()?.runId as string);
    const sessionOf = (taskId: string) => dispatches.find((dispatch) => dispatch.taskId === taskId)?.sessionId;
    assert.ok(sessionOf(goes[0].data.taskId));
    assert.notEqual(sessionOf(goes[1].data.taskId), sessionOf(goes[0].data.taskId), 'a clash starts a fresh chat');
    const brief = goes[1].data.brief ?? '';
    assert.match(brief, /both changed a\.txt/);
    assert.match(brief, /You start this in a fresh session/);
    assert.match(brief, /Your own work, as committed before main was brought in[^\n]*\n\n```\n a\.txt \| 2 \+-\n 1 file changed/);
    assert.doesNotMatch(brief, /b\.txt/, 'what main brought in is not listed as its work');
    assert.deepEqual(questions(), []);
  });
});
