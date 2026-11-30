import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Plan } from '../../shared/contracts/plan';
import { NodeGitRunner } from '../../runtime/git/Git';
import { useRecordsRoot } from '../../runtime/records';
import { Runtime } from '../../runtime/Runtime';
import { addProject, forgetProjectData, listProjects, projectHome, projectId, rememberRemoved, removedProjects, removeProject } from '../projectList';
import { copiesOf, keptDir, removalOf, restoreKept, takeOut } from './removal';

/**
 * Removing a project from Relay, on scripted repositories (the owner, 2026-11-30, docs/design/mockups/question-cards.html,
 * B): every promise the drawer makes is kept. The folder's files never change, a slice's unfinished work kept for later
 * comes back exactly, and deleting Relay's data leaves nothing of it under Relay's home.
 */
suite('Removing a project from Relay: what the drawer promises is what happens', function () {
  this.timeout(60000);
  let tmp: string;
  let root: string;
  let home: string;
  let runtime: Runtime;
  const before = process.env.RELAY_HOME;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

  /** Every file in a folder but its .git, with its bytes: what "nothing in the folder's files changes" is held to. */
  const filesOf = (folder: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (at: string) => {
      for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
        const full = path.join(at, entry.name);
        if (entry.name === '.git') {
          continue;
        }
        if (entry.isDirectory()) {
          walk(full);
        } else {
          out[path.relative(folder, full)] = fs.readFileSync(full).toString('base64');
        }
      }
    };
    walk(folder);
    return out;
  };
  /** The plan, the chats and the history as the store holds them. */
  const storeOf = (one: Runtime) => ({
    chats: one.journal.listSessions().map((session) => ({ id: session.id, agent: session.agentName, cwd: session.cwd, items: one.journal.listItems(session.id).map((item) => [item.itemId, item.kind, item.payload]) })),
    slices: one.sliceRecords.list(root).map((record) => [record.specPath, record.state, record.runId, one.sliceRecords.history(root, record.specPath).map((event) => [event.kind, event.state, event.text])]),
    runs: one.orchestration.listRuns().map((run) => [run.id, run.objective, run.specPath, run.state]),
    copies: (one.worktrees?.list() ?? []).map((copy) => [copy.id, copy.path, copy.branch, copy.state, copy.baseCommit]),
  });
  const SPEC = '.relay/milestones/m1/01-tidy.md';
  const planWith = (state: string, runId: string): Plan => ({ milestones: [{ id: 'm1', tag: 'M1', title: 'Tidy', slices: [{ specPath: SPEC, specFile: '01-tidy.md', title: 'Tidy the parser', checked: false, record: { state, runId } }] }] }) as never;

  setup(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-remove-')));
    process.env.RELAY_HOME = path.join(tmp, 'relay-home');
    root = path.join(tmp, 'project');
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    git('config', 'user.email', 'owner@example.com');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    fs.writeFileSync(path.join(root, 'b.txt'), 'b\n');
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored.log\n');
    git('add', '-A');
    git('commit', '-qm', 'start');
    // (the owner's own work in the folder, never committed, and a file git ignores: none of it may change)
    fs.writeFileSync(path.join(root, 'a.txt'), 'a, changed by the owner\n');
    fs.writeFileSync(path.join(root, 'notes.md'), 'mine\n');
    fs.writeFileSync(path.join(root, 'ignored.log'), 'log\n');
    home = projectHome(projectId(root));
    fs.mkdirSync(home, { recursive: true });
    useRecordsRoot((project) => (project === root ? path.join(home, 'records') : path.join(project, '.relay')));
    runtime = new Runtime({ storePath: path.join(home, 'relay.db'), worktreesHome: path.join(process.env.RELAY_HOME, 'worktrees') });
  });
  teardown(async () => {
    await runtime.shutdown().catch(() => undefined);
    useRecordsRoot((project) => path.join(project, '.relay'));
    if (before === undefined) {
      delete process.env.RELAY_HOME;
    } else {
      process.env.RELAY_HOME = before;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** One slice mid-build: its job, its record, its copy on its own branch with a commit, a change, a deletion and a new file. */
  async function midBuild(): Promise<{ runId: string; copy: string; branch: string; head: string }> {
    const chat = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: root });
    runtime.journal.setSessionState(chat.id, 'idle');
    const run = runtime.orchestration.createRun({ objective: 'Tidy the parser', coordinatorSessionId: chat.id, specPath: SPEC });
    runtime.sliceRecords.attach(run);
    const made = await runtime.worktrees?.create({ folder: root, label: 'tidy', runId: run.id });
    assert.ok(made?.ok);
    const copy = made.value.path;
    const inCopy = (...args: string[]) => execFileSync('git', args, { cwd: copy, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(copy, 'c.txt'), 'committed in the copy\n');
    inCopy('add', 'c.txt');
    inCopy('-c', 'user.email=b@example.com', '-c', 'user.name=Builder', 'commit', '-qm', 'part one');
    fs.writeFileSync(path.join(copy, 'a.txt'), 'a, changed by the builder\n');
    fs.rmSync(path.join(copy, 'b.txt'));
    fs.writeFileSync(path.join(copy, 'new.txt'), 'new, not added yet\n');
    return { runId: run.id, copy, branch: made.value.branch, head: inCopy('rev-parse', 'HEAD') };
  }

  test('kept for later: the copy and its branch go, the work is saved with Relay\'s data, and adding the folder again brings it back exactly; the folder never changes', async () => {
    const built = await midBuild();
    const folder = filesOf(root);
    const store = storeOf(runtime);
    const deps = { runtime, plan: () => planWith('building', built.runId), root, home, copiesHome: runtime.copiesHome, git: new NodeGitRunner() };
    const view = await removalOf(deps);
    assert.deepEqual(view.unfinished, [{ specPath: SPEC, where: 'M1 · 01', title: 'Tidy the parser', kind: 'building' }]);
    assert.ok(view.sizes.copies > 0, 'the copy is counted');
    const done = await takeOut(deps, 'later', 'keep');
    assert.ok('said' in done);
    assert.match(done.said, /^The work of M1 · 01 was kept for later\. project was removed from Relay\. Nothing in its folder’s files changed\./);
    // Gone from the project's git: the copy's folder, git's record of it, Relay's branch and refs; and every copy of Relay's
    assert.equal(fs.existsSync(built.copy), false);
    assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
    assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/main');
    assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/relay/', 'refs/relay-kept/'), '');
    for (const copies of copiesOf(runtime.copiesHome as string, root)) {
      assert.equal(fs.existsSync(copies), false, copies);
    }
    assert.deepEqual(filesOf(root), folder, 'nothing in the folder changed');
    assert.ok(fs.existsSync(path.join(keptDir(home), 'kept.json')));
    // Added again: a new engine on the same data puts the work back before it starts
    await runtime.shutdown();
    runtime = new Runtime({ storePath: path.join(home, 'relay.db'), worktreesHome: path.join(process.env.RELAY_HOME as string, 'worktrees') });
    const back = await restoreKept(new NodeGitRunner(), home);
    assert.deepEqual(back.problems, []);
    assert.equal(back.restored.length, 1);
    const inCopy = (...args: string[]) => execFileSync('git', args, { cwd: built.copy, encoding: 'utf8' }).trim();
    assert.equal(inCopy('rev-parse', 'HEAD'), built.head, 'its branch where it was');
    assert.equal(inCopy('symbolic-ref', '--short', 'HEAD'), built.branch);
    assert.equal(fs.readFileSync(path.join(built.copy, 'c.txt'), 'utf8'), 'committed in the copy\n');
    assert.equal(fs.readFileSync(path.join(built.copy, 'a.txt'), 'utf8'), 'a, changed by the builder\n');
    assert.equal(fs.existsSync(path.join(built.copy, 'b.txt')), false);
    assert.equal(fs.readFileSync(path.join(built.copy, 'new.txt'), 'utf8'), 'new, not added yet\n');
    assert.deepEqual(execFileSync('git', ['status', '--porcelain'], { cwd: built.copy, encoding: 'utf8' }).split('\n').filter(Boolean).sort(), [' D b.txt', ' M a.txt', '?? new.txt'], 'what was not committed is not committed');
    assert.equal(fs.existsSync(keptDir(home)), false, 'nothing left kept once it is back');
    assert.deepEqual(storeOf(runtime), store, 'the plan, the chats and the history are as they were');
    assert.deepEqual(filesOf(root), folder, 'nothing in the folder changed');
  });

  test('discarded with Relay\'s data deleted: the slice goes back to Planned, and nothing of the project is left under Relay\'s home; the folder never changes', async () => {
    const built = await midBuild();
    const folder = filesOf(root);
    const id = projectId(root);
    const deps = { runtime, plan: () => planWith('building', built.runId), root, home, copiesHome: runtime.copiesHome, git: new NodeGitRunner() };
    const done = await takeOut(deps, 'discard', 'delete');
    assert.ok('said' in done);
    assert.match(done.said, /^The work of M1 · 01 was discarded; it is back in Planned\. project was removed from Relay, and Relay’s data for it was deleted \(.+ freed\)\. Nothing in its folder’s files changed\.$/);
    assert.deepEqual(runtime.sliceRecords.list(root), [], 'no record: Planned');
    await runtime.shutdown();
    forgetProjectData(id);
    const left: string[] = [];
    const walk = (at: string) => {
      for (const entry of fs.existsSync(at) ? fs.readdirSync(at, { withFileTypes: true }) : []) {
        left.push(path.join(at, entry.name));
        if (entry.isDirectory()) {
          walk(path.join(at, entry.name));
        }
      }
    };
    walk(process.env.RELAY_HOME as string);
    const slugs = copiesOf(runtime.copiesHome as string, root).map((one) => path.basename(one));
    assert.deepEqual(left.filter((one) => one.includes(id) || slugs.some((slug) => one.includes(slug))), []);
    assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/main');
    assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
    assert.deepEqual(filesOf(root), folder, 'nothing in the folder changed');
  });

  test('a project with nothing unfinished: the drawer says so, and removing it keeping its data changes nothing in the folder', async () => {
    const folder = filesOf(root);
    const deps = { runtime, plan: () => ({ milestones: [] }) as never, root, home, copiesHome: runtime.copiesHome, git: new NodeGitRunner() };
    assert.deepEqual((await removalOf(deps)).unfinished, []);
    const done = await takeOut(deps, 'later', 'keep');
    assert.ok('said' in done);
    assert.match(done.said, /^project was removed from Relay\. Nothing in its folder’s files changed\. Relay kept its data/);
    assert.equal(fs.existsSync(keptDir(home)), false);
    assert.deepEqual(filesOf(root), folder);
  });

  test('removed with its data kept, a project is listed to be added again; adding the same folder again finds its data by the folder, and it leaves that list', () => {
    const entry = addProject(root);
    assert.equal(entry.id, projectId(root));
    removeProject(entry.id);
    rememberRemoved(entry);
    assert.deepEqual(removedProjects().map((one) => one.root), [root]);
    assert.deepEqual(listProjects(), []);
    const again = addProject(root);
    assert.equal(again.id, entry.id, 'the same id: the same data');
    assert.equal(projectHome(again.id), home);
    assert.deepEqual(removedProjects(), []);
    // (deleted: gone from the list too)
    removeProject(again.id);
    rememberRemoved(again);
    forgetProjectData(again.id);
    assert.deepEqual(removedProjects(), []);
    assert.equal(fs.existsSync(home), false);
  });
});
