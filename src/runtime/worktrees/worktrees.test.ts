import { Consents } from '../store/Consents';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import type { Worktrees } from './Worktrees';
import type { GitJob } from '../../shared/contracts/git';

async function waitFor(what: string, check: () => boolean, ms = 10000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

suite('Worktrees', function () {
  this.timeout(40000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const write = (file: string, text: string, root = repo) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName: string, cwd = repo): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd }));
  const startRun = (lead: Session, title: string, worktree?: 'run' | 'current' | 'new') => {
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: title })) as { runId: string };
    const { taskId } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title, spec: 'edit a.txt' })) as { taskId: string };
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder', worktree }));
    return { runId, taskId };
  };
  const done = (taskId: string) => waitFor(`task ${taskId}`, () => ['completed', 'failed'].includes(runtime.orchestration.getTask(taskId)?.state ?? ''));
  const trees = () => runtime.worktrees as Worktrees;

  setup(async () => {
    world = new TestWorld();
    repo = path.join(world.dir, 'ws');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@localhost');
    git(repo, 'config', 'user.name', 'Test');
    write('.gitignore', 'node_modules/\n.env\n.setup-ran\n');
    write('a.txt', 'original\n');
    write('sub/b.txt', 'b\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'start');
    world.agents.Coder.onDispatch = [
      { write: { path: 'a.txt', text: 'from $task\n' } },
      { write: { path: 'only-$task', text: 'mine\n' } },
      { wait: 200 },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['a.txt'] } } },
    ];
    runtime = await world.start();
  });
  teardown(() => world.shutdown());

  test('two copies started at once under the same branch name both get made, each on a branch of its own', async () => {
    const [one, two] = await Promise.all([trees().create({ folder: repo, label: 'a', branch: 'slice/setup' }), trees().create({ folder: repo, label: 'b', branch: 'slice/setup' })]);
    const branches = [value(one).branch, value(two).branch].sort();
    assert.deepEqual(branches, ['slice/setup', 'slice/setup-2']);
  });

  test('a copy whose setup command fails is not left behind: its folder and its branch go', async () => {
    write('.relay/worktrees.json', JSON.stringify({ setup: 'exit 3' }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'setup that fails');
    for (const folder of [repo, fs.realpathSync(repo)]) {
      runtime.consents.set(Consents.commandKey('setup', folder, 'exit 3'), 'setup', 'allow');
    }
    const made = await trees().create({ folder: repo, label: 'broken', branch: 'slice/broken' });
    assert.equal(made.ok, false);
    const row = trees().list().find((worktree) => worktree.branch === 'slice/broken');
    assert.equal(row?.state, 'failed');
    assert.equal(fs.existsSync(row?.path ?? ''), false, 'its folder is gone');
    assert.equal(git(repo, 'branch', '--list', 'slice/broken').trim(), '', 'its branch is gone');
  });

  test('two runs at once, editing the same path, give two independent diffs and leave the main checkout alone', async () => {
    const leadOne = await open('Lead');
    const leadTwo = await open('Lead');
    const one = startRun(leadOne, 'Run one');
    const two = startRun(leadTwo, 'Run two');
    await Promise.all([done(one.taskId), done(two.taskId)]);
    await runtime.orchestrator.quiet();

    const [first, second] = [one, two].map((run) => trees().get(runtime.orchestration.getRun(run.runId)?.worktreeId as string));
    assert.ok(first && second && first.id !== second.id);
    assert.deepEqual([first.state, second.state, first.step], ['ready', 'ready', 'done']);
    assert.notEqual(first.path, second.path);
    assert.ok(first.path.startsWith(path.join(world.dir, 'worktrees')) && first.branch.startsWith('relay/run-one-'));

    // Each run sees its own edit of the same file, and only its own files
    assert.equal(fs.readFileSync(path.join(first.path, 'a.txt'), 'utf8'), `from ${one.taskId}\n`);
    assert.equal(fs.readFileSync(path.join(second.path, 'a.txt'), 'utf8'), `from ${two.taskId}\n`);
    assert.deepEqual(value(await trees().diff(first.id)), [
      { path: 'a.txt', status: 'modified', added: 1, removed: 1 },
      { path: `only-${one.taskId}`, status: 'added', added: 1, removed: 0 },
    ]);
    assert.deepEqual(value(await trees().diff(second.id)), [
      { path: 'a.txt', status: 'modified', added: 1, removed: 1 },
      { path: `only-${two.taskId}`, status: 'added', added: 1, removed: 0 },
    ]);
    // The checkout the user works in was not touched
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
    assert.equal(git(repo, 'status', '--porcelain'), '');

    // A second worker of the same run shares its run's worktree
    const { taskId: again } = value(runtime.orchestrator.taskCreate(leadOne.id, { runId: one.runId, title: 'more', spec: 's' })) as { taskId: string };
    value(runtime.orchestrator.workerStart(leadOne.id, { taskId: again, agent: 'Coder' }));
    await done(again);
    const workers = runtime.orchestration.listRunDispatches(one.runId).map((dispatch) => runtime.journal.getSession(dispatch.sessionId as string) as Session);
    assert.deepEqual(workers.map((session) => [session.worktreeId, session.cwd]), [
      [first.id, first.path],
      [first.id, first.path],
    ]);
    assert.equal(trees().list().length, 2);
  });

  test('a fresh worktree is made usable: shared folders linked, ignored files copied, setup run once the user allows it', async () => {
    write('node_modules/dep/index.js', 'module.exports = 1;\n');
    write('.env', 'SECRET=1\n');
    write('.relay/worktrees.json', JSON.stringify({ link: ['node_modules', 'sub', '../outside'], copy: ['.env', 'a.txt', 'missing.txt'], setup: 'echo ran > .setup-ran' }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'settings');
    const lead = await open('Lead');
    const one = startRun(lead, 'Needs setup');
    await done(one.taskId);
    await runtime.orchestrator.quiet();
    const first = trees().get(runtime.orchestration.getRun(one.runId)?.worktreeId as string);
    assert.ok(first);
    assert.equal(fs.lstatSync(path.join(first.path, 'node_modules')).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(path.join(first.path, 'node_modules')), fs.realpathSync(path.join(repo, 'node_modules')));
    // A tracked folder is not linked, a tracked file is not "copied": both are simply in the worktree
    assert.equal(fs.lstatSync(path.join(first.path, 'sub')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(first.path, '.env'), 'utf8'), 'SECRET=1\n');
    // What was linked and copied is not part of what the run changed
    assert.deepEqual(value(await trees().diff(first.id)).map((file) => file.path), ['a.txt', `only-${one.taskId}`]);

    // The setup command waits for the user: asked as a card, never run unasked
    assert.equal(first.step, 'setup_needs_consent');
    assert.equal(fs.existsSync(path.join(first.path, '.setup-ran')), false);
    const card = runtime.journal.listItems(lead.id).find((item) => item.kind === 'question');
    assert.match(String(card?.payload.title), /echo ran > \.setup-ran/);
    await runtime.sessions.settled(lead.id);
    assert.equal(runtime.journal.getSession(lead.id)?.state, 'needs_user');
    value(runtime.sessions.answer(lead.id, card?.itemId as string, { optionId: 'always' }));
    await waitFor('the setup to run', () => fs.existsSync(path.join(first.path, '.setup-ran')));
    await waitFor('the step', () => trees().get(first.id)?.step === 'done');
    assert.deepEqual(runtime.consents.list().map((answer) => [answer.label, answer.value]), [['Run "echo ran > .setup-ran" in new worktrees of ws', 'allow']]);

    // The answer stands: the next worktree is set up without asking
    const two = startRun(lead, 'Second run');
    await done(two.taskId);
    const second = trees().get(runtime.orchestration.getRun(two.runId)?.worktreeId as string);
    assert.ok(second);
    assert.deepEqual([second.step, fs.readFileSync(path.join(second.path, '.setup-ran'), 'utf8')], ['done', 'ran\n']);
    assert.equal(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question').length, 1);
  });

  test('finishing: unmerged work is not removed without a yes; a merge that conflicts merges nothing; a clean merge lands', async () => {
    const lead = await open('Lead');
    const one = startRun(lead, 'Clean');
    const two = startRun(lead, 'Conflicts');
    await Promise.all([done(one.taskId), done(two.taskId)]);
    await runtime.orchestrator.quiet();
    const clean = trees().get(runtime.orchestration.getRun(one.runId)?.worktreeId as string);
    const clash = trees().get(runtime.orchestration.getRun(two.runId)?.worktreeId as string);
    assert.ok(clean && clash);

    assert.deepEqual(await trees().remove(clean.id), { ok: false, reason: 'conflict', detail: 'this worktree holds work that has not been merged; removing it would throw that work away' });
    assert.equal(fs.existsSync(clean.path), true);

    const merged = value(await trees().merge(clean.id, 'Run one: edit a.txt'));
    assert.deepEqual([merged.merged, merged.files.map((file) => file.path)], [true, ['a.txt', `only-${one.taskId}`]]);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), `from ${one.taskId}\n`);
    assert.match(git(repo, 'log', '--oneline', '-1'), /Run one: edit a\.txt/);
    const removed = value(await trees().remove(clean.id));
    assert.deepEqual([removed.state, fs.existsSync(clean.path), git(repo, 'branch', '--list', clean.branch)], ['removed', false, '']);

    // The second run changed the same line: its merge is refused whole
    const before = git(repo, 'rev-parse', 'HEAD');
    const refused = await trees().merge(clash.id, 'Run two');
    assert.equal(refused.ok, false);
    // (with what git said, rather than a guess)
    assert.match(refused.ok ? '' : refused.detail, /nothing was merged: .+\.$/);
    assert.deepEqual([git(repo, 'rev-parse', 'HEAD'), git(repo, 'status', '--porcelain'), fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')], [before, '', `from ${one.taskId}\n`]);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false);
    // Its work is still there, on its branch, until the user says to throw it away
    assert.equal((await trees().remove(clash.id)).ok, false);
    assert.equal(value(await trees().remove(clash.id, { discard: true })).state, 'removed');
    assert.deepEqual(trees().list().map((worktree) => worktree.state), ['removed', 'removed']);
    assert.equal(git(repo, 'worktree', 'list').trim().split('\n').length, 1);
  });

  test('a project\'s own rule for commit messages: Relay\'s message it refuses is reworded by an agent before anything is committed, in the copy and in the merge; one that cannot be reworded is refused in the rule\'s words, with nothing half done', async () => {
    // The project's rule, in a hooks folder of its own (as core.hooksPath sets): a subject must start with "feat: "
    write('.githooks/commit-msg', '#!/bin/sh\nhead -n 1 "$1" | grep -Eq "^feat: " || { echo "commit-check: not a feat: subject" >&2; exit 1; }\n');
    fs.chmodSync(path.join(repo, '.githooks/commit-msg'), 0o755);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: a rule for messages');
    git(repo, 'config', 'core.hooksPath', '.githooks');
    const asked: { message: string; refusal: string }[] = [];
    trees().reword = async ({ message, refusal }) => (asked.push({ message, refusal }), `feat: ${message.toLowerCase()}`);
    const lead = await open('Lead');
    const one = startRun(lead, 'Tidy');
    await done(one.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(one.runId)?.worktreeId as string);
    assert.ok(copy);
    const merged = value(await trees().merge(copy.id, 'Add the tidy step'));
    assert.equal(merged.merged, true);
    // Asked once, told what the rule said; the same message is not asked for again
    assert.deepEqual(asked.map((one) => [one.message, /not a feat: subject/.test(one.refusal)]), [['Add the tidy step', true]]);
    // (the merge, and the copy's commit it brought in: read by parent, since `log -2` orders a commit made in the same
    // second as the one before it either way)
    assert.deepEqual([git(repo, 'log', '--format=%s', '-1', 'HEAD').trim(), git(repo, 'log', '--format=%s', '-1', 'HEAD^2').trim()], ['feat: add the tidy step', 'feat: add the tidy step']);

    // No agent can write one that passes: nothing is committed, and the reason is the rule's own
    trees().reword = async () => 'still wrong';
    const two = startRun(lead, 'Again');
    await done(two.taskId);
    await runtime.orchestrator.quiet();
    const other = trees().get(runtime.orchestration.getRun(two.runId)?.worktreeId as string);
    assert.ok(other);
    const before = git(repo, 'rev-parse', 'HEAD');
    const refused = await trees().merge(other.id, 'Something else');
    assert.match(refused.ok ? '' : refused.detail, /the project's own rule for commit messages \(\.githooks\/commit-msg\) refused it.*not a feat: subject/s);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
    // (and nothing committed in its copy either: its work is left as it was, to add once a message passes)
    assert.equal(git(other.path, 'rev-parse', 'HEAD'), before);
    assert.notEqual(git(other.path, 'status', '--porcelain').trim(), '');
  });

  test('a project whose rule wants Conventional Commits (tiktok\'s tools/commit-check.sh): Relay\'s own message is given the form the rule asks for by Relay itself, with no agent asked, so bringing the project\'s latest into a job\'s copy never fails on its message', async () => {
    // The rule as tiktok writes it: `type(scope): subject` from fixed lists, 72 characters at most
    write('.githooks/commit-msg', '#!/bin/sh\nsubject=$(head -n 1 "$1")\nprintf "%s" "$subject" | grep -Eq "^(feat|fix|chore|docs|test)(\\((backend|frontend|main)\\))?!?: [^ ].*$" || { echo "commit-check: message: \\"$subject\\": not \'type(scope): subject\' with type feat|fix|chore|docs|test and scope backend|frontend|main" >&2; exit 1; }\n[ ${#subject} -le 72 ] || { echo "commit-check: subject is ${#subject} characters; the limit is 72" >&2; exit 1; }\n');
    fs.chmodSync(path.join(repo, '.githooks/commit-msg'), 0o755);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'chore: a rule for messages');
    git(repo, 'config', 'core.hooksPath', '.githooks');
    const asked: string[] = [];
    trees().reword = async ({ message }) => (asked.push(message), undefined);
    const lead = await open('Lead');
    const one = startRun(lead, 'Tidy');
    await done(one.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(one.runId)?.worktreeId as string);
    assert.ok(copy);
    // The project moves on while the job's work waits: its latest is brought into the job's copy before the merge
    write('other.txt', 'the project moved on\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: the project moved on');
    assert.equal(value(await trees().commit(copy.id, 'Tidy the notes')).committed, true);
    assert.equal(git(copy.path, 'log', '--format=%s', '-1').trim(), 'chore: tidy the notes');
    const synced = await trees().sync(copy.id);
    assert.equal(synced.ok, true, JSON.stringify(synced));
    const subject = git(copy.path, 'log', '--format=%s', '-1').trim();
    assert.match(subject, /^chore: merge your project's latest \([0-9a-f]{7}\) into /);
    assert.ok(subject.length <= 72, subject);
    const merged = value(await trees().merge(copy.id, 'Add the tidy step for every kind of note the list can show today'));
    assert.equal(merged.merged, true);
    assert.deepEqual(asked, [], 'no agent was asked to reword anything');
    for (const line of git(repo, 'log', '--format=%s', '-4').trim().split('\n')) {
      assert.match(line, /^(feat|fix|chore|docs|test)(\((backend|frontend|main)\))?!?: \S/, line);
      assert.ok(line.length <= 72, line);
    }
  });

  test('.relay/ has one live copy, the project\'s own: Relay keeps it committed by itself (only it, the owner\'s staging left alone, code hooks not run, the message rule kept, never mid-merge), and a copy\'s edits there go to it, never into the job', async () => {
    // The project's own rules: a commit-msg rule ("feat: ..."), and a pre-commit hook for code that would refuse anything
    write('.githooks/commit-msg', '#!/bin/sh\nhead -n 1 "$1" | grep -Eq "^feat: " || { echo "not a feat: subject" >&2; exit 1; }\n');
    write('.githooks/pre-commit', '#!/bin/sh\n[ -e "$(git rev-parse --git-common-dir)/lint-refuses" ] || exit 0\necho "the code linter refuses" >&2\nexit 1\n');
    fs.chmodSync(path.join(repo, '.githooks/commit-msg'), 0o755);
    fs.chmodSync(path.join(repo, '.githooks/pre-commit'), 0o755);
    write('.relay/knowledge/sums/sums.md', 'one\n');
    write('.relay/roadmap.md', '- [ ] 01-parser\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--no-verify', '-m', 'feat: rules and a topic');
    git(repo, 'config', 'core.hooksPath', '.githooks');
    trees().reword = async ({ message }) => `feat: ${message.toLowerCase()}`;
    // (the code linter refuses every commit for now: Relay's own commit does not run it)
    fs.writeFileSync(path.join(repo, '.git', 'lint-refuses'), '');

    // Relay's folder changes, and the owner has something staged of their own: only .relay/ is committed, by Relay
    write('.relay/knowledge/sums/sums.md', 'one\ntwo\n');
    write('mine.txt', 'staged by the owner\n');
    git(repo, 'add', 'mine.txt');
    assert.equal(await trees().keepRelay(repo), true);
    assert.equal(git(repo, 'log', '-1', '--format=%s').trim(), "feat: relay: keep the project's plans and knowledge");
    assert.equal(git(repo, 'show', '--name-only', '--format=', 'HEAD').trim(), '.relay/knowledge/sums/sums.md');
    assert.equal(git(repo, 'status', '--porcelain').trim(), 'A  mine.txt');
    // Nothing more to commit: nothing is made
    assert.equal(await trees().keepRelay(repo), false);
    git(repo, 'reset', '-q', '--', 'mine.txt');
    fs.rmSync(path.join(repo, 'mine.txt'));
    fs.rmSync(path.join(repo, '.git', 'lint-refuses'));

    // A copy is made with Relay's folder as it is now (committed first)
    write('.relay/roadmap.md', '- [x] 01-parser\n');
    const lead = await open('Lead');
    world.agents.Coder.onDispatch = [
      { write: { path: 'a.txt', text: 'from $task\n' } },
      // (it edits Relay's folder too: a topic nobody changed since, and the roadmap, which the project changes meanwhile)
      { write: { path: '.relay/knowledge/sums/sums.md', text: 'one\ntwo\nthree\n' } },
      { write: { path: '.relay/roadmap.md', text: '- [x] 01-parser\n- [ ] 02-printer\n' } },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['a.txt'] } } },
    ];
    const one = startRun(lead, 'Parser');
    await done(one.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(one.runId)?.worktreeId as string);
    assert.ok(copy);
    assert.equal(git(repo, 'status', '--porcelain', '--', '.relay').trim(), '', 'committed before the copy was made');
    // Relay's folder is never the job's work
    assert.deepEqual(value(await trees().diff(copy.id)).map((file) => file.path), ['a.txt']);
    assert.deepEqual((await trees().unmerged(copy.id))?.files, ['a.txt']);
    write('.relay/roadmap.md', '- [x] 01-parser\n- [ ] 03-owner\n');
    // Added: the job's merge holds its code only; the topic went to the project's own, the roadmap (changed there since) did not
    const merged = value(await trees().merge(copy.id, 'Parser'));
    assert.deepEqual(merged.files.map((file) => file.path), ['a.txt']);
    assert.equal(git(repo, 'diff', '--name-only', 'HEAD^1', 'HEAD').trim(), 'a.txt');
    assert.equal(fs.readFileSync(path.join(repo, '.relay/knowledge/sums/sums.md'), 'utf8'), 'one\ntwo\nthree\n');
    assert.equal(fs.readFileSync(path.join(repo, '.relay/roadmap.md'), 'utf8'), '- [x] 01-parser\n- [ ] 03-owner\n');
    assert.ok(runtime.git.forRun(one.runId).some((action) => action.kind === 'relay_folder' && /roadmap\.md \(left out/.test(action.detail ?? '')));
    // Then kept committed as usual; but never while a merge of the owner's is under way
    fs.writeFileSync(path.join(repo, '.git', 'MERGE_HEAD'), git(repo, 'rev-parse', 'HEAD'));
    assert.equal(await trees().keepRelay(repo), false);
    fs.rmSync(path.join(repo, '.git', 'MERGE_HEAD'));
    assert.equal(await trees().keepRelay(repo), true);
    assert.equal(git(repo, 'status', '--porcelain').trim(), '');
  });

  test('a folder Relay linked into a copy (node_modules) is never part of the job\'s work, even where .gitignore does not cover a link; one committed by an older Relay is taken out', async () => {
    write('node_modules/dep/index.js', 'module.exports = 1;\n');
    write('.relay/worktrees.json', JSON.stringify({ link: ['node_modules'] }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'settings');
    const lead = await open('Lead');
    const linked = async () => {
      const run = startRun(lead, 'With deps');
      await done(run.taskId);
      await runtime.orchestrator.quiet();
      const copy = trees().get(runtime.orchestration.getRun(run.runId)?.worktreeId as string) as NonNullable<ReturnType<Worktrees['get']>>;
      assert.equal(fs.lstatSync(path.join(copy.path, 'node_modules')).isSymbolicLink(), true);
      return copy;
    };
    // (".gitignore" says node_modules/, which git does not apply to a link)
    const first = await linked();
    value(await trees().commit(first.id, 'With deps'));
    assert.equal(git(first.path, 'ls-tree', '-r', '--name-only', first.branch, '--', 'node_modules').trim(), '');
    value(await trees().merge(first.id, 'With deps'));
    assert.equal(fs.lstatSync(path.join(repo, 'node_modules')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(repo, 'node_modules', 'dep', 'index.js'), 'utf8'), 'module.exports = 1;\n');

    // A copy whose branch already has the link committed (as older Relays did): it is taken out before adding
    const second = await linked();
    git(second.path, 'add', '-A', '--force');
    git(second.path, 'commit', '-q', '-m', 'work, with the link');
    assert.notEqual(git(second.path, 'ls-tree', second.branch, '--', 'node_modules').trim(), '');
    value(await trees().merge(second.id, 'With deps again'));
    assert.equal(git(repo, 'ls-tree', 'HEAD', '--', 'node_modules').trim(), '');
    assert.equal(fs.lstatSync(path.join(repo, 'node_modules')).isSymbolicLink(), false);
    assert.equal(fs.existsSync(path.join(repo, 'node_modules', 'dep', 'index.js')), true);
  });

  test('your own uncommitted changes in the way: carried over on top when they do not overlap the job\'s; named when they do; set aside in a named stash when asked', async () => {
    const lines = (...changed: [number, string][]) => ['1', '2', '3', '4', '5', '6', '7'].map((line, at) => changed.find(([index]) => index === at)?.[1] ?? line).join('\n') + '\n';
    write('notes.txt', lines());
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'notes');
    const report = { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['notes.txt'] } } };
    const lead = await open('Lead');
    const build = async (text: string) => {
      world.agents.Coder.onDispatch = [{ write: { path: 'notes.txt', text } }, report];
      const run = startRun(lead, 'Notes');
      await done(run.taskId);
      await runtime.orchestrator.quiet();
      return trees().get(runtime.orchestration.getRun(run.runId)?.worktreeId as string) as NonNullable<ReturnType<Worktrees['get']>>;
    };
    const read = () => fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8');
    const stashes = () => git(repo, 'stash', 'list').trim();

    // The job changes line 2, you line 6: the job goes in and your change is back on top, still uncommitted
    const first = await build(lines([1, 'job']));
    write('notes.txt', lines([5, 'yours']));
    const carried = value(await trees().merge(first.id, 'Notes one'));
    assert.deepEqual([carried.merged, carried.carried, carried.setAside], [true, ['notes.txt'], undefined]);
    assert.equal(read(), lines([1, 'job'], [5, 'yours']));
    assert.equal(git(repo, 'show', 'HEAD:notes.txt'), lines([1, 'job']));
    assert.deepEqual([git(repo, 'status', '--porcelain').trim(), stashes()], ['M notes.txt', '']);
    git(repo, 'checkout', '--', 'notes.txt');

    // Both change line 2: nothing is merged, and the file is named with why
    const second = await build(lines([1, 'job again']));
    write('notes.txt', lines([1, 'yours too']));
    const head = git(repo, 'rev-parse', 'HEAD');
    const refused = await trees().merge(second.id, 'Notes two');
    assert.equal(refused.ok, false);
    assert.equal(refused.ok ? '' : refused.detail, "in the way: notes.txt. Your uncommitted changes to it overlap the job's own changes, so Relay cannot simply put yours back on top.");
    assert.deepEqual([git(repo, 'rev-parse', 'HEAD'), read(), stashes()], [head, lines([1, 'yours too']), '']);

    // Asked to set them aside: the job goes in, and yours wait in a stash named for what happened, nothing lost
    const aside = value(await trees().merge(second.id, 'Notes two', { setAside: true }));
    assert.equal(read(), lines([1, 'job again']));
    assert.deepEqual(aside.setAside?.files, ['notes.txt']);
    assert.match(stashes(), /Relay: your changes to notes\.txt, kept aside while adding "Notes two"/);
    assert.equal(git(repo, 'show', `${aside.setAside?.stash}:notes.txt`), lines([1, 'yours too']));
    assert.equal(git(repo, 'status', '--porcelain').trim(), '');
  });

  test('every git action is recorded for the user; what is certainly safe goes by itself (an identical stash, a finished copy holding nothing), the rest is listed as left behind', async () => {
    write('node_modules/dep/index.js', 'module.exports = 1;\n');
    write('notes.txt', '1\n2\n3\n4\n5\n');
    write('.relay/worktrees.json', JSON.stringify({ link: ['node_modules'] }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'notes');
    world.agents.Coder.onDispatch = [{ write: { path: 'notes.txt', text: '1\njob\n3\n4\n5\n' } }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['notes.txt'] } } }];
    const lead = await open('Lead');
    const job = startRun(lead, 'Notes');
    await done(job.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(job.runId)?.worktreeId as string) as NonNullable<ReturnType<Worktrees['get']>>;

    // Added with your own (non-overlapping) change carried over: each step is recorded, newest first
    write('notes.txt', '1\n2\n3\n4\nyours\n');
    value(await trees().merge(copy.id, 'Notes'));
    const kinds = () => runtime.git.list(fs.realpathSync(repo)).map((action) => `${action.place}:${action.kind}`);
    assert.deepEqual(kinds(), ['checkout:carried', 'checkout:added', 'copy:committed', 'copy:copy_made']);
    assert.match(runtime.git.list(fs.realpathSync(repo))[1].text, /^Added the job's work to main, 1 file$/);

    // Two stashes of Relay's: one exactly what your files hold now goes by itself; the other stays, with what differs
    const relayStash = (text: string, label: string) => {
      write('notes.txt', text);
      git(repo, 'stash', 'push', '-q', '-m', `Relay: your changes to notes.txt, kept aside while adding "${label}"`, '--', 'notes.txt');
    };
    relayStash('older\n', 'One');
    relayStash('1\njob\n3\n4\nyours\n', 'Two');
    write('scratch.txt', 'a stash of your own\n');
    git(repo, 'stash', 'push', '-q', '-m', 'mine, not Relay\'s', '--include-untracked');
    write('notes.txt', '1\njob\n3\n4\nyours\n');
    // (the finished job's copy holds nothing but Relay's own node_modules link)
    value(runtime.orchestration.setRunState(job.runId, 'completed'));
    const view = await runtime.git.view(repo);
    assert.deepEqual(view.leftovers.map((left) => [left.kind, left.files, left.differs]), [['stash', ['notes.txt'], ['notes.txt']]]);
    assert.match(git(repo, 'stash', 'list'), /mine, not Relay's/);
    assert.equal(git(repo, 'stash', 'list').trim().split('\n').length, 2);
    assert.equal(trees().get(copy.id)?.state, 'removed');
    assert.deepEqual(view.actions.slice(0, 2).map((action) => [action.kind, action.text]), [
      ['copy_removed', "Removed a finished job's copy of the project, by itself: it held nothing that is not in your project"],
      ['dropped', 'Dropped a stash of your changes to 1 file by itself: it was exactly what your files hold now'],
    ]);
    // The one that differs goes only when asked, and only if it is Relay's
    assert.equal(await runtime.git.drop(fs.realpathSync(repo), 'not-a-stash'), 'That is not one of the stashes Relay made, or it is gone already.');
    const told: string[] = [];
    const listening = runtime.onChange((event) => event.table === 'git_actions' && told.push(event.op));
    assert.equal(await runtime.git.drop(fs.realpathSync(repo), view.leftovers[0].id), null);
    assert.deepEqual([git(repo, 'stash', 'list').trim().split('\n').length, runtime.git.list(fs.realpathSync(repo))[0].kind], [1, 'dropped']);
    // Screens are told at once; and a second click on the same row (before it went) is not an error
    assert.deepEqual(told, ['insert']);
    listening();
    assert.equal(await runtime.git.drop(fs.realpathSync(repo), view.leftovers[0].id), null);
  });

  test('a dry run says, before adding, which of your uncommitted edits combine with a job\'s work and which overlap it, touching nothing', async () => {
    write('notes.txt', '1\n2\n3\n4\n5\n6\n7\n');
    write('other.txt', 'a\nb\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'notes');
    world.agents.Coder.onDispatch = [
      { write: { path: 'notes.txt', text: '1\njob\n3\n4\n5\n6\n7\n' } },
      { write: { path: 'other.txt', text: 'a\njob\n' } },
      { write: { path: 'new.txt', text: 'from the job\n' } },
      { write: { path: 'same.txt', text: 'identical\n' } },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['notes.txt'] } } },
    ];
    const lead = await open('Lead');
    const job = startRun(lead, 'Notes');
    await done(job.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(job.runId)?.worktreeId as string) as NonNullable<ReturnType<Worktrees['get']>>;
    // Yours: a different line of notes.txt, the same line of other.txt, your own new.txt, and same.txt exactly as the job has it
    write('notes.txt', '1\n2\n3\n4\n5\n6\nyours\n');
    write('other.txt', 'a\nyours\n');
    write('new.txt', 'mine\n');
    write('same.txt', 'identical\n');
    write('untouched.txt', 'only yours\n');
    const before = git(repo, 'status', '--porcelain');
    const preview = await trees().preview(copy.id);
    assert.deepEqual(
      Object.fromEntries((preview?.yours ?? []).map((file) => [file.path, file.state])),
      { 'notes.txt': 'combines', 'other.txt': 'overlaps', 'new.txt': 'overlaps', 'same.txt': 'same' },
    );
    assert.equal(git(repo, 'status', '--porcelain'), before);
    assert.equal(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), '1\n2\n3\n4\n5\n6\nyours\n');
    // The runtime asks it of every job still under way
    const previews = await runtime.git.previews(fs.realpathSync(repo));
    assert.deepEqual(previews.map((entry) => [entry.runId, entry.yours.length]), [[job.runId, 4]]);
  });

  test('a job\'s git for its side panel: its copy, where it started, its commits and files (Relay\'s link apart), a dry run of adding it, and what Relay did', async () => {
    write('node_modules/dep/index.js', 'module.exports = 1;\n');
    write('notes.txt', '1\n2\n3\n');
    write('.relay/worktrees.json', JSON.stringify({ link: ['node_modules'] }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'Start the notes');
    world.agents.Coder.onDispatch = [{ write: { path: 'notes.txt', text: '1\njob\n3\n' } }, { write: { path: 'added.txt', text: 'new\n' } }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['notes.txt'] } } }];
    const lead = await open('Lead');
    const job = startRun(lead, 'Notes');
    await done(job.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(job.runId)?.worktreeId as string) as NonNullable<ReturnType<Worktrees['get']>>;
    write('notes.txt', '1\nyours\n3\n');
    const read = async () => value((await runtime.request('git.job', { runId: job.runId })) as Outcome<GitJob | null>) as GitJob;
    const before = await read();
    assert.deepEqual([before.worktreeId, before.branch, before.startedFrom.subject, before.yourBranch, before.behind, before.commits.length, before.uncommitted], [copy.id, copy.branch, 'Start the notes', 'main', 0, 0, 2]);
    assert.deepEqual(before.files.map((file) => [file.path, file.added, file.removed]).sort(), [['added.txt', null, null], ['notes.txt', 1, 1]]);
    assert.deepEqual([before.links, before.tested, before.preview], [['node_modules'], null, [{ path: 'notes.txt', state: 'overlaps' }]]);
    assert.deepEqual(before.actions.map((action) => action.kind), ['copy_made']);
    // Committed in its copy, and your branch moves on: both are said
    value(await trees().commit(copy.id, 'Notes: the job'));
    git(repo, 'stash', 'push', '-q', '--', 'notes.txt');
    write('later.txt', 'later\n');
    git(repo, 'add', 'later.txt');
    git(repo, 'commit', '-q', '-m', 'Later work of yours');
    const after = await read();
    assert.deepEqual([after.commits.map((commit) => commit.subject), after.uncommitted, after.behind, after.preview], [['Notes: the job'], 0, 1, []]);
    assert.deepEqual(after.actions.map((action) => action.kind), ['copy_made', 'committed']);
    // A job without a copy has nothing to show
    assert.equal(value((await runtime.request('git.job', { runId: 'no-such-job' })) as Outcome<GitJob | null>), null);
  });

  test('a job\'s changes line by line, from git: in its copy as they are now (new files too, Relay\'s link left out), then who and why once committed, then as merged', async () => {
    write('node_modules/dep/index.js', 'module.exports = 1;\n');
    write('notes.txt', '1\n2\n3\n');
    write('.relay/worktrees.json', JSON.stringify({ link: ['node_modules'] }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'Start the notes');
    world.agents.Coder.onDispatch = [{ write: { path: 'notes.txt', text: '1\njob\n3\n' } }, { write: { path: 'added.txt', text: 'new\n' } }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['notes.txt'] } } }];
    const lead = await open('Lead');
    const job = startRun(lead, 'Notes');
    await done(job.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(job.runId)?.worktreeId as string) as NonNullable<ReturnType<Worktrees['get']>>;
    const now = await trees().changes(copy.id);
    assert.equal(now?.from, 'copy');
    assert.equal(now?.tip, null);
    assert.deepEqual(now?.files.map((file) => [file.path, file.status, file.added, file.removed, file.who]).sort(), [['added.txt', 'added', 1, 0, null], ['notes.txt', 'changed', 1, 1, null]]);
    const notes = now?.files.find((file) => file.path === 'notes.txt');
    assert.deepEqual(notes?.hunks[0].lines.map((line) => `${line.kind}${line.old ?? '·'}/${line.new ?? '·'} ${line.text}`), [' 1/1 1', '-2/· 2', '+·/2 job', ' 3/3 3']);
    // Committed: each file says who changed it and why, from its commit
    value(await trees().commit(copy.id, 'Notes: the job'));
    const committed = await trees().changes(copy.id);
    assert.deepEqual(committed?.files.map((file) => [file.path, file.why]).sort(), [['added.txt', 'Notes: the job'], ['notes.txt', 'Notes: the job']]);
    assert.ok(committed?.files.every((file) => file.who));
    // Merged: what the merge brought into the project
    const merged = value(await trees().merge(copy.id, 'Add the notes'));
    assert.ok(merged.commit, JSON.stringify(merged));
    const into = await runtime.git.merged(repo, merged.commit as string);
    assert.equal(into?.from, 'merge');
    assert.deepEqual(into?.files.map((file) => [file.path, file.added, file.removed, file.why]).sort(), [['added.txt', 1, 0, 'Notes: the job'], ['notes.txt', 1, 1, 'Notes: the job']]);
  });

  test('a clash is left in the worktree for an agent to settle: markers still there means it is undone; settled files are committed by Relay and the work carries on', async () => {
    write('notes.txt', '1\n2\n3\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'notes');
    world.agents.Coder.onDispatch = [{ write: { path: 'notes.txt', text: '1\nthe job\n3\n' } }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['notes.txt'] } } }];
    const lead = await open('Lead');
    const job = startRun(lead, 'Notes');
    await done(job.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(job.runId)?.worktreeId as string) as NonNullable<ReturnType<Worktrees['get']>>;
    value(await trees().commit(copy.id, 'Notes: the job'));
    // The project moves on, changing the same line
    write('notes.txt', '1\nthe project\n3\n');
    git(repo, 'commit', '-q', '-am', 'the project changes line 2');
    const inCopy = (...args: string[]) => git(copy.path, ...args);
    const text = () => fs.readFileSync(path.join(copy.path, 'notes.txt'), 'utf8');

    // Left under way, with git's markers, for an agent
    assert.deepEqual(value(await trees().sync(copy.id, { keep: true })), { updated: false, clash: ['notes.txt'] });
    assert.match(text(), /^<<<<<<< /m);
    // The agent left the markers: not settled, and the worktree is as it was before
    assert.equal(await trees().settled(copy.id), false);
    assert.deepEqual([text(), inCopy('status', '--porcelain').trim(), fs.existsSync(path.join(repo, '.git', 'worktrees', path.basename(copy.path), 'MERGE_HEAD'))], ['1\nthe job\n3\n', '', false]);

    // Again, and this time the agent settles the file but does not stage or commit it: Relay finishes the merge
    value(await trees().sync(copy.id, { keep: true }));
    fs.writeFileSync(path.join(copy.path, 'notes.txt'), '1\nthe job and the project\n3\n');
    assert.equal(await trees().settled(copy.id), true);
    assert.deepEqual([text(), inCopy('status', '--porcelain').trim()], ['1\nthe job and the project\n3\n', '']);
    assert.equal(inCopy('rev-list', '--count', `HEAD..${git(repo, 'rev-parse', 'HEAD').trim()}`).trim(), '0');
    // It is up to date now, so it merges
    assert.deepEqual(value(await trees().sync(copy.id)), { updated: false, clash: [] });
    value(await trees().merge(copy.id, 'Notes'));
    assert.equal(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), '1\nthe job and the project\n3\n');
  });

  test('settled() checks ancestry against the commit sync() merged even when main advances concurrently', async () => {
    write('notes.txt', '1\n2\n3\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'notes');
    world.agents.Coder.onDispatch = [{ write: { path: 'notes.txt', text: '1\nthe job\n3\n' } }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'edited', files: ['notes.txt'] } } }];
    const lead = await open('Lead');
    const job = startRun(lead, 'Notes');
    await done(job.taskId);
    await runtime.orchestrator.quiet();
    const copy = trees().get(runtime.orchestration.getRun(job.runId)?.worktreeId as string) as NonNullable<ReturnType<Worktrees['get']>>;
    value(await trees().commit(copy.id, 'Notes: the job'));
    // Commit C1 clashes on notes.txt
    write('notes.txt', '1\nthe project\n3\n');
    git(repo, 'commit', '-q', '-am', 'C1');
    const syncedHead = git(repo, 'rev-parse', 'HEAD').trim();
    assert.deepEqual(value(await trees().sync(copy.id, { keep: true })), { updated: false, clash: ['notes.txt'] });
    // Another slice advances main to C2 concurrently while the builder resolves C1
    write('other.txt', 'from another slice\n');
    git(repo, 'add', 'other.txt');
    git(repo, 'commit', '-q', '-m', 'C2');
    // Builder resolves notes.txt and commits the merge itself (clearing MERGE_HEAD)
    fs.writeFileSync(path.join(copy.path, 'notes.txt'), '1\nboth\n3\n');
    git(copy.path, 'add', 'notes.txt');
    git(copy.path, 'commit', '-q', '--no-edit');
    // settled() succeeds against syncedHead (C1) rather than failing against moving live HEAD (C2)
    assert.equal(await trees().settled(copy.id, syncedHead), true);
  });

  test('"current" works in the coordinator\'s folder; a folder outside git is worked in place, with a warning', async () => {
    const lead = await open('Lead');
    const here = startRun(lead, 'In place', 'current');
    await done(here.taskId);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), `from ${here.taskId}\n`);
    assert.equal(runtime.orchestration.getRun(here.runId)?.worktreeId, null);
    assert.equal(trees().list().length, 0);

    const plain = path.join(world.dir, 'plain');
    fs.mkdirSync(plain);
    const outside = await open('Lead', plain);
    const loose = startRun(outside, 'No git');
    await done(loose.taskId);
    assert.equal(fs.readFileSync(path.join(plain, 'a.txt'), 'utf8'), `from ${loose.taskId}\n`);
    assert.deepEqual(
      runtime.journal.listItems(outside.id).filter((item) => item.payload.noticeKind === 'no_git').map((item) => item.payload.text),
      ['This folder is not in git, so this run works in place. Running another run here at the same time is not safe.'],
    );
    assert.equal(trees().list().length, 0);
  });
});
