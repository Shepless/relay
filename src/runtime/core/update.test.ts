// test-seconds: 3
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeGitRunner } from '../git/Git';
import { OUTSIDE_SUBJECT } from './folder';
import { tidyFolder, type MergeNote } from './merge';
import { moveToRemote, pullForward, type MoveToRemoteInput, type UpToDate } from './update';

/**
 * Pull-request mode's last step on real repositories (docs/plans/relay-core.md, decision 6): a bare repository
 * beside the project is its remote, and "the pull request was merged there" is a second clone that squashes the
 * slice's branch onto main and pushes, as a host does. No network, no fake git.
 */
suite('The new core: the folder brought up to date from the remote', function () {
  this.timeout(60000);
  let dir: string;
  let project: string;
  let remote: string;
  let home: string;
  let notes: MergeNote[];
  const runner = new NodeGitRunner();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, text: string, root = project) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const read = (file: string, root = project) => fs.readFileSync(path.join(root, file), 'utf8');
  const clean = () => assert.equal(git(project, 'status', '--porcelain', '--untracked-files=all'), '', 'the folder has nothing uncommitted');
  /** A slice's branch, with its work, pushed to the remote as its pull request's branch. */
  const pushed = (name: string, files: Record<string, string>): string => {
    const copy = path.join(dir, 'copies', name);
    git(project, 'worktree', 'add', '-q', '-b', `slice/${name}`, copy, 'main');
    for (const [file, text] of Object.entries(files)) {
      write(file, text, copy);
    }
    git(copy, 'add', '-A');
    git(copy, 'commit', '-q', '-m', `work on ${name}`);
    git(copy, 'push', '-q', 'origin', `slice/${name}`);
    return `slice/${name}`;
  };
  /** The pull request is merged on the remote, as a host does it (a squash onto its main): the commit it was merged as. */
  const mergedThere = (branch: string, into = 'main'): string => {
    const host = path.join(dir, `host-${Math.random().toString(36).slice(2, 8)}`);
    git(dir, 'clone', '-q', remote, host);
    git(host, 'config', 'user.email', 'host@example.test');
    git(host, 'config', 'user.name', 'Host');
    git(host, 'checkout', '-q', '-B', into, 'origin/main');
    git(host, 'merge', '-q', '--squash', `origin/${branch}`);
    git(host, 'commit', '-q', '-m', `${branch} (#7)`);
    git(host, 'push', '-q', 'origin', into);
    return git(host, 'rev-parse', 'HEAD');
  };
  const move = (branch: string, mergeCommit: string | null, more: Partial<MoveToRemoteInput> = {}): Promise<UpToDate> => moveToRemote({ git: runner, project, main: 'main', home, remote: 'origin', mergeCommit, branch, note: (note) => notes.push(note), ...more });
  const moved = (result: UpToDate) => {
    assert.equal(result.state, 'moved', JSON.stringify(result));
    return result as Extract<UpToDate, { state: 'moved' }>;
  };

  setup(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-core-update-')));
    project = path.join(dir, 'project');
    remote = path.join(dir, 'remote.git');
    home = path.join(dir, 'relay-home');
    notes = [];
    fs.mkdirSync(project);
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'config', 'user.email', 'owner@example.test');
    git(project, 'config', 'user.name', 'Owner');
    write('a.txt', 'one\ntwo\nthree\n');
    write('b.txt', 'b\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
    git(project, 'remote', 'add', 'origin', remote);
    git(project, 'push', '-q', 'origin', 'main');
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  test('merged on the remote: the folder is fast-forwarded to the remote\'s commit; the slice\'s branch is not merged a second time', async () => {
    const branch = pushed('one', { 'a.txt': 'one\ntwo\nthree\nfour\n', 'new/c.txt': 'c\n' });
    const there = mergedThere(branch);
    const result = moved(await move(branch, there));
    assert.equal(result.commit, there, 'the slice is merged at the remote\'s merge commit');
    assert.deepEqual(result.files.sort(), ['a.txt', 'new/c.txt']);
    assert.equal(git(project, 'rev-parse', 'HEAD'), there, 'main is exactly the remote\'s main');
    assert.equal(git(project, 'rev-parse', 'HEAD'), git(project, 'rev-parse', 'origin/main'));
    assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(read('new/c.txt'), 'c\n');
    clean();
    assert.deepEqual(notes, []);
    // Asked again (a restart): nothing more is done
    assert.deepEqual(moved(await move(branch, there)).files, []);
    assert.equal(git(project, 'rev-parse', 'HEAD'), there);
  });

  test('the folder was changed outside Relay meanwhile: that is committed first and said, then brought together with the remote in a copy; nothing is lost', async () => {
    const branch = pushed('one', { 'new/c.txt': 'c\n' });
    const there = mergedThere(branch);
    write('b.txt', 'b, edited by another tool\n');
    write('notes.txt', 'new\n');
    const result = moved(await move(branch, there));
    assert.equal(result.commit, there);
    assert.equal(read('b.txt'), 'b, edited by another tool\n');
    assert.equal(read('notes.txt'), 'new\n');
    assert.equal(read('new/c.txt'), 'c\n');
    clean();
    const subjects = git(project, 'log', '--format=%s', 'main').split('\n');
    assert.ok(subjects.includes(OUTSIDE_SUBJECT), 'what was changed outside Relay is a commit of its own');
    assert.equal(execFileSync('git', ['merge-base', '--is-ancestor', there, 'HEAD'], { cwd: project }).length, 0, 'the remote\'s commit is in main');
    assert.deepEqual(notes.map((note) => note.kind), ['outside_changes']);
    assert.match(notes[0].text, /^2 files were changed outside Relay; they were committed as [0-9a-f]{7}$/);
  });

  test('a folder left on another branch, half way through a merge: put right first, then moved forward', async () => {
    const branch = pushed('one', { 'new/c.txt': 'c\n' });
    const there = mergedThere(branch);
    git(project, 'checkout', '-q', '-b', 'other');
    write('a.txt', 'theirs\n');
    git(project, 'commit', '-q', '-am', 'on other');
    git(project, 'checkout', '-q', '-b', 'third', 'main');
    write('a.txt', 'mine\n');
    git(project, 'commit', '-q', '-am', 'on third');
    assert.throws(() => git(project, 'merge', 'other'));
    const result = moved(await move(branch, there));
    assert.equal(result.commit, there);
    assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(git(project, 'rev-parse', 'HEAD'), there);
    assert.ok(notes.some((note) => note.kind === 'folder_put_right' && /Gave up a merge that was left half way/.test(note.text) && /Returned the folder from the branch third to main/.test(note.text)));
    clean();
  });

  test('cut short as the folder moves: the merge\'s own tidy-up finishes the move at the next go', async () => {
    const branch = pushed('one', { 'new/c.txt': 'c\n' });
    const there = mergedThere(branch);
    await assert.rejects(
      move(branch, there, {
        at: (now) => {
          if (now === 'marked') {
            throw new Error('cut short');
          }
        },
      }),
      /cut short/,
    );
    assert.notEqual(git(project, 'rev-parse', 'HEAD'), there, 'not moved yet');
    // (the note of the move is the merge's own: `finishMove`, through `tidyFolder`, reads it and finishes the move)
    assert.deepEqual(await tidyFolder({ git: runner, project, main: 'main', note: (note) => notes.push(note) }), {});
    assert.equal(git(project, 'rev-parse', 'HEAD'), there);
    assert.equal(read('new/c.txt'), 'c\n');
    assert.deepEqual(notes.map((note) => note.kind), ['move_finished']);
    assert.equal(moved(await move(branch, there)).commit, there);
    clean();
  });

  test('it clashes with what was changed outside Relay, or was merged into another branch: the folder is left as it is, and why is said plainly', async () => {
    // Merged into another branch of the remote than the one the project is built on
    const second = pushed('two', { 'd.txt': 'd\n' });
    const elsewhere = mergedThere(second, 'release');
    const before = git(project, 'rev-parse', 'HEAD');
    assert.deepEqual(await move(second, elsewhere), { state: 'blocked', text: 'Its pull request was merged on the remote, but not into main, the branch this project is built on, so the project folder was not changed.' });
    assert.equal(git(project, 'rev-parse', 'HEAD'), before);
    // A clash with what another tool changed in the folder
    const branch = pushed('one', { 'a.txt': 'one\ntwo\nthree, by the slice\n' });
    const there = mergedThere(branch);
    write('a.txt', 'one\ntwo\nthree, by another tool\n');
    const clash = await move(branch, there);
    assert.deepEqual(clash, { state: 'blocked', text: 'Its pull request was merged on the remote, but the project folder holds changes made outside Relay that are not there, and they clash with it in a.txt. The folder was left as it is.' });
    assert.equal(read('a.txt'), 'one\ntwo\nthree, by another tool\n');
    assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    clean();
  });

  test('on the old core: a plain pull when nothing is uncommitted; with uncommitted changes nothing is touched, and why is said', async () => {
    const branch = pushed('one', { 'new/c.txt': 'c\n' });
    const there = mergedThere(branch);
    write('b.txt', 'b, being edited\n');
    const held = await pullForward({ git: runner, project, remote: 'origin', mergeCommit: there });
    assert.deepEqual(held, { state: 'blocked', text: 'Its pull request was merged on the remote, but the project folder has changes that are not committed (b.txt), so Relay did not bring it up to date: it never writes over them.' });
    assert.equal(read('b.txt'), 'b, being edited\n');
    assert.equal(fs.existsSync(path.join(project, 'new/c.txt')), false);
    git(project, 'checkout', '-q', '--', 'b.txt');
    const result = moved(await pullForward({ git: runner, project, remote: 'origin', mergeCommit: there }));
    assert.deepEqual([result.commit, result.files], [there, ['new/c.txt']]);
    assert.equal(git(project, 'rev-parse', 'HEAD'), there);
    // Asked again: nothing more to do
    assert.deepEqual(moved(await pullForward({ git: runner, project, remote: 'origin', mergeCommit: there })).files, []);
  });
});
