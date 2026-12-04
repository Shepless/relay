// test-seconds: 10
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeGitRunner } from '../git/Git';
import { OUTSIDE_SUBJECT, unstageRelay } from './folder';
import { mergeSlice, type MergeInput, type MergeNote, type MergeResult } from './merge';

/**
 * The new core's merge on real repositories (docs/plans/relay-core.md, rule 1): every case is a scratch repository
 * made with git itself, no network, no fake git. The folder named `project` stands for the owner's project folder.
 */
suite('The new core: the merge', function () {
  this.timeout(60000);
  let dir: string;
  let project: string;
  let home: string;
  let notes: MergeNote[];
  const runner = new NodeGitRunner();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, text: string, root = project) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const read = (file: string, root = project) => fs.readFileSync(path.join(root, file), 'utf8');
  const subjects = () => git(project, 'log', '--format=%s', 'main').split('\n');
  const clean = () => assert.equal(git(project, 'status', '--porcelain', '--untracked-files=all'), '', 'the folder has nothing uncommitted');
  /** A slice's finished copy: a worktree on its own branch, cut from main, with its work committed. */
  const slice = (name: string, files: Record<string, string>): { branch: string; copy: string } => {
    const copy = path.join(dir, 'copies', name);
    git(project, 'worktree', 'add', '-q', '-b', `slice/${name}`, copy, 'main');
    for (const [file, text] of Object.entries(files)) {
      write(file, text, copy);
    }
    git(copy, 'add', '-A');
    git(copy, 'commit', '-q', '-m', `work on ${name}`);
    return { branch: `slice/${name}`, copy };
  };
  const merge = (branch: string, more: Partial<MergeInput> = {}): Promise<MergeResult> => mergeSlice({ git: runner, project, main: 'main', branch, message: `Slice ${branch}\n\n- a.txt (Coder): why it changed`, home, note: (note) => notes.push(note), ...more });
  const merged = (result: MergeResult) => {
    assert.equal(result.state, 'merged', JSON.stringify(result));
    return result as Extract<MergeResult, { state: 'merged' }>;
  };

  setup(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-core-merge-')));
    project = path.join(dir, 'project');
    home = path.join(dir, 'relay-home');
    notes = [];
    fs.mkdirSync(project);
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'config', 'user.email', 'owner@example.test');
    git(project, 'config', 'user.name', 'Owner');
    write('.gitignore', 'ignored/\n*.log\n');
    write('a.txt', 'one\ntwo\nthree\n');
    write('b.txt', 'b\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'start');
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  test('a clean folder: main gets one commit for the slice, with its message, and the folder holds it', async () => {
    const before = git(project, 'rev-parse', 'HEAD');
    const { branch } = slice('one', { 'a.txt': 'one\ntwo\nthree\nfour\n', 'new/c.txt': 'c\n' });
    const result = merged(await merge(branch));
    assert.equal(result.again, false);
    assert.deepEqual(result.files.sort(), ['a.txt', 'new/c.txt']);
    assert.equal(git(project, 'rev-parse', 'HEAD'), result.commit);
    assert.equal(git(project, 'rev-parse', 'HEAD^'), before, 'one commit, straight on top of main');
    assert.equal(git(project, 'log', '-1', '--format=%B').trim(), `Slice ${branch}\n\n- a.txt (Coder): why it changed`);
    assert.equal(git(project, 'log', '-1', '--format=%P').split(' ').length, 1, 'not a merge commit');
    assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(read('a.txt'), 'one\ntwo\nthree\nfour\n');
    assert.equal(read('new/c.txt'), 'c\n');
    clean();
    assert.deepEqual(notes, []);
    assert.equal(fs.existsSync(path.join(home)) ? git(project, 'worktree', 'list').split('\n').some((line) => line.includes('relay-home')) : false, false, 'the merge copy is gone');
  });

  test('a file edited in the folder outside Relay is committed first, by Relay, as "Changes made outside Relay", and said afterwards', async () => {
    const { branch } = slice('one', { 'a.txt': 'one\ntwo\nthree\nfour\n' });
    write('b.txt', 'b, edited by another tool\n');
    merged(await merge(branch));
    assert.deepEqual(subjects().slice(0, 3), [`Slice ${branch}`, OUTSIDE_SUBJECT, 'start']);
    assert.equal(git(project, 'log', '-1', '--format=%an <%ae>', 'HEAD^'), 'Relay <relay@relay.local>');
    assert.match(git(project, 'log', '-1', '--format=%b', 'HEAD^'), /- b\.txt/);
    assert.equal(read('b.txt'), 'b, edited by another tool\n');
    assert.equal(read('a.txt'), 'one\ntwo\nthree\nfour\n');
    clean();
    assert.equal(notes.length, 1);
    assert.equal(notes[0].kind, 'outside_changes');
    assert.equal(notes[0].detail, 'b.txt');
    assert.equal(notes[0].text, `1 file was changed outside Relay; it was committed as ${git(project, 'rev-parse', '--short=7', 'HEAD^')}`);
  });

  test('a file staged in the folder, and one git does not know yet, are committed the same way; what git ignores is left alone', async () => {
    const { branch } = slice('one', { 'a.txt': 'ONE\ntwo\nthree\n' });
    write('staged.txt', 'staged by another tool\n');
    git(project, 'add', 'staged.txt');
    write('fresh/untracked.txt', 'never added\n');
    write('ignored/cache.bin', 'not work\n');
    write('run.log', 'not work\n');
    merged(await merge(branch));
    assert.deepEqual(git(project, 'show', '--name-only', '--format=', 'HEAD^').split('\n').sort(), ['fresh/untracked.txt', 'staged.txt']);
    assert.equal(notes[0].text.startsWith('2 files were changed outside Relay; they were committed as '), true);
    assert.equal(read('ignored/cache.bin'), 'not work\n');
    assert.equal(read('run.log'), 'not work\n');
    assert.equal(git(project, 'ls-files', '--', 'ignored', 'run.log'), '');
    clean();
  });

  test('the folder on another branch: it is returned to main, what was uncommitted comes along and is committed, and the branch is kept', async () => {
    const { branch } = slice('one', { 'a.txt': 'one\ntwo\nthree\nfour\n' });
    git(project, 'checkout', '-q', '-b', 'somebody/else');
    write('other.txt', 'on the other branch\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'work on another branch');
    write('b.txt', 'b, uncommitted on the other branch\n');
    merged(await merge(branch));
    assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.deepEqual(subjects().slice(0, 3), [`Slice ${branch}`, OUTSIDE_SUBJECT, 'start']);
    assert.equal(read('b.txt'), 'b, uncommitted on the other branch\n');
    assert.equal(git(project, 'log', '-1', '--format=%s', 'somebody/else'), 'work on another branch');
    assert.equal(fs.existsSync(path.join(project, 'other.txt')), false, 'main never got the other branch\'s commit');
    assert.equal(notes[0].kind, 'folder_put_right');
    assert.match(notes[0].text, /Returned the folder from the branch somebody\/else to main/);
    clean();
  });

  test('the folder on another branch with changes that cannot come along: they are committed on that branch, and nothing is lost', async () => {
    const { branch } = slice('one', { 'new.txt': 'new\n' });
    git(project, 'checkout', '-q', '-b', 'somebody/else');
    write('a.txt', 'changed on the branch\n');
    git(project, 'commit', '-q', '-am', 'a on the branch');
    write('a.txt', 'changed again, uncommitted\n');
    merged(await merge(branch));
    assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(read('a.txt'), 'one\ntwo\nthree\n');
    assert.equal(git(project, 'show', 'somebody/else:a.txt'), 'changed again, uncommitted');
    assert.equal(git(project, 'log', '-1', '--format=%s', 'somebody/else'), OUTSIDE_SUBJECT);
    assert.match(git(project, 'for-each-ref', '--format=%(refname)', 'refs/relay/kept'), /refs\/relay\/kept\//);
    clean();
  });

  test('a single commit checked out with no branch: its commits get a branch, and the folder returns to main', async () => {
    const { branch } = slice('one', { 'new.txt': 'new\n' });
    git(project, 'checkout', '-q', '--detach');
    write('loose.txt', 'committed on no branch\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'on no branch');
    const loose = git(project, 'rev-parse', 'HEAD');
    merged(await merge(branch));
    assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(git(project, 'rev-parse', `relay/kept-${loose.slice(0, 7)}`), loose);
    clean();
  });

  test('a merge somebody left half way in the folder is given up, with the files as found kept, and the slice goes in', async () => {
    const { branch } = slice('one', { 'new.txt': 'new\n' });
    git(project, 'checkout', '-q', '-b', 'theirs');
    write('a.txt', 'theirs\n');
    git(project, 'commit', '-q', '-am', 'theirs');
    git(project, 'checkout', '-q', 'main');
    write('a.txt', 'ours\n');
    git(project, 'commit', '-q', '-am', 'ours');
    assert.throws(() => git(project, 'merge', 'theirs'));
    assert.match(read('a.txt'), /<<<<<<< /);
    merged(await merge(branch));
    assert.equal(fs.existsSync(path.join(project, '.git', 'MERGE_HEAD')), false);
    assert.equal(read('a.txt'), 'ours\n');
    assert.equal(read('new.txt'), 'new\n');
    assert.match(notes[0].text, /Gave up a merge that was left half way/);
    const kept = /refs\/relay\/kept\/\S+/.exec(notes[0].detail ?? '')?.[0] as string;
    assert.match(git(project, 'show', `${kept}:a.txt`), /<<<<<<< /, 'the half-made merge is kept as it was found');
    clean();
  });

  test('a rebase somebody left half way in the folder is given up too', async () => {
    const { branch } = slice('one', { 'new.txt': 'new\n' });
    git(project, 'checkout', '-q', '-b', 'theirs');
    write('a.txt', 'theirs\n');
    git(project, 'commit', '-q', '-am', 'theirs');
    git(project, 'checkout', '-q', 'main');
    write('a.txt', 'ours\n');
    git(project, 'commit', '-q', '-am', 'ours');
    git(project, 'checkout', '-q', 'theirs');
    assert.throws(() => git(project, 'rebase', 'main'));
    merged(await merge(branch));
    assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(read('a.txt'), 'ours\n');
    assert.equal(git(project, 'show', 'theirs:a.txt'), 'theirs');
    clean();
  });

  test('a clash with the slice\'s files is named for its builder, and the folder is never left half-merged; settled in the copy, it goes in', async () => {
    const { branch, copy } = slice('one', { 'a.txt': 'one\ntwo, by the slice\nthree\n' });
    write('a.txt', 'one\ntwo, outside Relay\nthree\n');
    const result = await merge(branch);
    assert.deepEqual(result, { state: 'clash', files: ['a.txt'] });
    assert.deepEqual(subjects().slice(0, 2), [OUTSIDE_SUBJECT, 'start'], 'the outside change is committed; the slice is not in');
    assert.equal(read('a.txt'), 'one\ntwo, outside Relay\nthree\n');
    assert.equal(fs.existsSync(path.join(project, '.git', 'MERGE_HEAD')), false);
    clean();
    // (its builder, in ITS copy: main is brought in, the clash settled, committed)
    assert.throws(() => git(copy, 'merge', 'main'));
    write('a.txt', 'one\ntwo, by the slice and outside Relay\nthree\n', copy);
    git(copy, 'add', '-A');
    git(copy, 'commit', '-q', '--no-edit');
    merged(await merge(branch));
    assert.equal(read('a.txt'), 'one\ntwo, by the slice and outside Relay\nthree\n');
    assert.deepEqual(subjects().slice(0, 3), [`Slice ${branch}`, OUTSIDE_SUBJECT, 'start']);
    assert.equal(git(project, 'log', '-1', '--format=%P').split(' ').length, 1, 'still one plain commit for the slice');
    clean();
  });

  test('two slices that changed the same lines: the second clashes with the first, in the copy, not in the folder', async () => {
    const first = slice('one', { 'a.txt': 'one\ntwo, first\nthree\n' });
    const second = slice('two', { 'a.txt': 'one\ntwo, second\nthree\n' });
    merged(await merge(first.branch));
    assert.deepEqual(await merge(second.branch), { state: 'clash', files: ['a.txt'] });
    assert.equal(read('a.txt'), 'one\ntwo, first\nthree\n');
    clean();
  });

  test('tests that fail on the merged result: the output goes back, and the folder is untouched', async () => {
    const before = git(project, 'rev-parse', 'HEAD');
    const { branch } = slice('one', { 'a.txt': 'broken\n' });
    let ranIn = '';
    const result = await merge(branch, {
      test: async (copy) => {
        ranIn = copy;
        assert.equal(read('a.txt', copy), 'broken\n', 'the tests run on the merged result');
        return { ok: false, output: '1 failing', command: 'npm test' };
      },
    });
    assert.deepEqual(result, { state: 'tests_failed', output: '1 failing', command: 'npm test' });
    assert.notEqual(ranIn, project);
    assert.equal(ranIn.startsWith(home), true, 'in a copy under Relay\'s own folder');
    assert.equal(git(project, 'rev-parse', 'HEAD'), before);
    assert.equal(read('a.txt'), 'one\ntwo\nthree\n');
    clean();
    assert.equal(fs.existsSync(ranIn), false, 'the merge copy is gone');
  });

  test('the merge copy is made ready before the tests, and a copy that cannot be made ready stops the merge without blaming the slice', async () => {
    const { branch } = slice('one', { 'a.txt': 'fine\n' });
    const order: string[] = [];
    const result = await merge(branch, { furnish: async () => (order.push('furnish'), 'Relay could not install it.'), test: async () => (order.push('test'), { ok: true }) });
    assert.deepEqual(result, { state: 'blocked', text: 'Relay could not install it.' });
    assert.deepEqual(order, ['furnish']);
    assert.equal(read('a.txt'), 'one\ntwo\nthree\n');
  });

  test('tests that cannot be run at all are the recipe\'s fault, never the slice\'s: the merge stops with that said, and the folder is untouched', async () => {
    const { branch } = slice('one', { 'a.txt': 'fine\n' });
    assert.deepEqual(await merge(branch, { test: async () => ({ ok: false, recipe: 'The project\'s tests could not be run.' }) }), { state: 'blocked', text: 'The project\'s tests could not be run.' });
    assert.equal(read('a.txt'), 'one\ntwo\nthree\n');
    clean();
  });

  test('a backup that cannot be taken stops the merge before the folder moves', async () => {
    const { branch } = slice('one', { 'a.txt': 'fine\n' });
    assert.deepEqual(await merge(branch, { beforeMove: async () => 'Your data could not be backed up.' }), { state: 'blocked', text: 'Your data could not be backed up.' });
    assert.equal(read('a.txt'), 'one\ntwo\nthree\n');
    clean();
  });

  test('held for a backup and tried again: the merged result is the same, so its tests are not run a second time; a result that changed is tested', async () => {
    const { branch } = slice('one', { 'a.txt': 'fine\n' });
    const trees = new Set<string>();
    const passed = { has: (tree: string) => trees.has(tree), add: (tree: string) => void trees.add(tree) };
    let ran = 0;
    const test = async () => (ran++, { ok: true as const });
    assert.deepEqual(await merge(branch, { test, passed, beforeMove: async () => 'Your data could not be backed up.' }), { state: 'blocked', text: 'Your data could not be backed up.' });
    assert.deepEqual(await merge(branch, { test, passed, beforeMove: async () => 'Your data could not be backed up.' }), { state: 'blocked', text: 'Your data could not be backed up.' });
    assert.equal(ran, 1, 'the pass stands for the same merged result');
    // The project moved on meanwhile: what would be merged is another result, and is tested
    write('b.txt', 'b, outside\n');
    merged(await merge(branch, { test, passed }));
    assert.equal(ran, 2);
    assert.equal(read('a.txt'), 'fine\n');
    clean();
  });

  for (const step of ['tidied', 'merged_in_copy', 'tested', 'marked', 'moved'] as const) {
    test(`cut short at "${step}" and run again: the slice is in exactly once, and the folder is whole`, async () => {
      const { branch } = slice('one', { 'a.txt': 'one\ntwo\nthree\nfour\n', 'c.txt': 'c\n' });
      write('b.txt', 'b, outside\n');
      await assert.rejects(
        merge(branch, {
          at: (now) => {
            if (now === step) {
              throw new Error('cut short');
            }
          },
        }),
        /cut short/,
      );
      const again = merged(await merge(branch));
      assert.equal(again.again, step === 'marked' || step === 'moved', 'found already done only when the folder had been told to move');
      assert.deepEqual(subjects(), [`Slice ${branch}`, OUTSIDE_SUBJECT, 'start']);
      assert.equal(git(project, 'rev-parse', 'HEAD'), again.commit);
      assert.equal(read('a.txt'), 'one\ntwo\nthree\nfour\n');
      assert.equal(read('c.txt'), 'c\n');
      assert.equal(fs.existsSync(path.join(project, '.git', 'relay-move.json')), false);
      assert.equal(git(project, 'for-each-ref', 'refs/relay/moving'), '');
      clean();
      // (and a third go changes nothing)
      const third = merged(await merge(branch));
      assert.equal(third.commit, again.commit);
      assert.deepEqual(subjects(), [`Slice ${branch}`, OUTSIDE_SUBJECT, 'start']);
    });
  }

  test('a move cut short half way through its files: the files are finished, and a file changed outside Relay meanwhile is kept and committed as one', async () => {
    const { branch } = slice('one', { 'a.txt': 'one\ntwo\nthree\nfour\n', 'c.txt': 'c\n' });
    await assert.rejects(
      merge(branch, {
        at: (now) => {
          if (now === 'marked') {
            throw new Error('cut short');
          }
        },
      }),
    );
    const move = JSON.parse(read('.git/relay-move.json')) as { from: string; to: string };
    assert.equal(git(project, 'rev-parse', 'HEAD'), move.from);
    // (as a checkout cut short leaves it: one file of the new commit written, the rest not, the branch not moved)
    write('c.txt', 'c\n');
    write('b.txt', 'b, by another tool while Relay was down\n');
    const again = merged(await merge(branch));
    assert.equal(again.again, true);
    assert.equal(again.commit, move.to);
    assert.deepEqual(subjects(), [OUTSIDE_SUBJECT, `Slice ${branch}`, 'start']);
    assert.equal(read('a.txt'), 'one\ntwo\nthree\nfour\n');
    assert.equal(read('b.txt'), 'b, by another tool while Relay was down\n');
    assert.deepEqual(git(project, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['b.txt']);
    clean();
  });

  test('a project with no remote merges like any other, and one with a remote is never pushed to or fetched from', async () => {
    assert.equal(git(project, 'remote'), '');
    merged(await merge(slice('one', { 'a.txt': 'first\n' }).branch));
    const remote = path.join(dir, 'remote.git');
    git(dir, 'init', '-q', '--bare', remote);
    git(project, 'remote', 'add', 'origin', remote);
    git(project, 'push', '-q', 'origin', 'main');
    const there = git(remote, 'rev-parse', 'main');
    merged(await merge(slice('two', { 'b.txt': 'second\n' }).branch));
    assert.equal(git(remote, 'rev-parse', 'main'), there, 'the remote is as it was');
    assert.equal(git(remote, 'for-each-ref', 'refs/relay'), '');
    assert.notEqual(git(project, 'rev-parse', 'main'), there);
  });

  test('the project\'s hooks never run for Relay\'s commits, its merge or its checkout, even ones that would refuse', async () => {
    const ran = path.join(dir, 'hook-ran');
    for (const hook of ['pre-commit', 'commit-msg', 'prepare-commit-msg', 'pre-merge-commit', 'post-merge', 'post-checkout', 'post-commit', 'pre-rebase', 'reference-transaction']) {
      write(`.git/hooks/${hook}`, `#!/bin/sh\necho ${hook} >> "${ran}"\nexit 1\n`);
      fs.chmodSync(path.join(project, '.git', 'hooks', hook), 0o755);
    }
    // (made with the hooks out of the way, as a builder's own copy is under the new core)
    const copy = path.join(dir, 'copies', 'one');
    git(project, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '-b', 'slice/one', copy, 'main');
    write('a.txt', 'by the slice\n', copy);
    git(copy, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-am', 'work');
    write('b.txt', 'b, outside\n');
    git(project, '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '-b', 'elsewhere');
    merged(await merge('slice/one', { test: async () => ({ ok: true }) }));
    assert.equal(fs.existsSync(ran), false, fs.existsSync(ran) ? `hooks ran: ${fs.readFileSync(ran, 'utf8')}` : '');
    assert.deepEqual(subjects().slice(0, 2), ['Slice slice/one', OUTSIDE_SUBJECT]);
    clean();
  });

  test('Relay\'s own leftovers staged in the index (.relay/ entries left by the records\' move) are unstaged, never committed as outside work', async () => {
    // As tiktok was on 2026-11-29: .relay/ tracked, files changed and staged since, then the records moved out: the
    // move's commit no longer holds .relay/, the index still does, and the files are gone from the disk
    write('.relay/rules.md', 'rules\n');
    write('.relay/knowledge/topic.md', 'topic\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'with records');
    write('.relay/rules.md', 'rules, staged since\n');
    git(project, 'add', '-A');
    write('.relay/rules.md', 'rules, changed again on disk\n');
    const tree = git(project, 'ls-tree', 'HEAD').split('\n').filter((line) => !line.endsWith('\t.relay')).join('\n');
    const without = execFileSync('git', ['mktree'], { cwd: project, input: `${tree}\n`, encoding: 'utf8' }).trim();
    git(project, 'update-ref', 'refs/heads/main', execFileSync('git', ['commit-tree', without, '-p', 'HEAD', '-m', 'Relay: moved its records out of the project'], { cwd: project, encoding: 'utf8' }).trim());
    fs.appendFileSync(path.join(project, '.gitignore'), '.relay/\n');
    git(project, 'add', '.gitignore');
    git(project, 'commit', '-q', '-m', 'ignore .relay', '--only', '.gitignore');
    fs.rmSync(path.join(project, '.relay'), { recursive: true });
    assert.match(git(project, 'status', '--porcelain'), /^AD? \.relay\//m, 'the leftovers are staged');
    // (what the old move ran is refused by git, which is how they were left: an entry differs from both the commit and the file)
    write('.relay/rules.md', 'on disk again\n');
    assert.throws(() => git(project, 'rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', '.relay'), /staged content different from both the/);
    fs.rmSync(path.join(project, '.relay'), { recursive: true });

    const { branch } = slice('one', { 'a.txt': 'by the slice\n' });
    merged(await merge(branch));
    assert.deepEqual(subjects().slice(0, 2), [`Slice ${branch}`, 'ignore .relay'], 'no commit of outside changes: there were none');
    assert.equal(git(project, 'ls-files', '--', '.relay'), '');
    assert.deepEqual(notes.map((note) => note.kind), ['leftovers_unstaged']);
    assert.match(notes[0].text, /Took 2 leftover entries/);
    clean();
    assert.equal(await unstageRelay(runner, project), 0, 'nothing left to take out');
  });

  test('while .relay/ is still part of what is committed, its entries are the project\'s own and are left alone', async () => {
    write('.relay/rules.md', 'rules\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'with records');
    write('.relay/rules.md', 'staged\n');
    git(project, 'add', '-A');
    assert.equal(await unstageRelay(runner, project), 0);
    assert.equal(git(project, 'ls-files', '--', '.relay'), '.relay/rules.md');
  });

  test('a branch that holds nothing new merges nothing, and a branch that is gone says so', async () => {
    const copy = path.join(dir, 'copies', 'empty');
    git(project, 'worktree', 'add', '-q', '-b', 'slice/empty', copy, 'main');
    assert.deepEqual(await merge('slice/empty'), { state: 'nothing' });
    assert.deepEqual(await merge('slice/never-was'), { state: 'blocked', text: "The slice's branch (slice/never-was) is gone, so there is nothing to merge." });
    assert.deepEqual(subjects(), ['start']);
  });

  test('the folder changes while the tests run: the merge is worked out again on what it holds now', async () => {
    const { branch } = slice('one', { 'a.txt': 'by the slice\n' });
    let runs = 0;
    merged(
      await merge(branch, {
        test: async () => {
          if (++runs === 1) {
            write('b.txt', 'b, written while the tests ran\n');
          }
          return { ok: true };
        },
      }),
    );
    assert.equal(runs, 2);
    assert.deepEqual(subjects().slice(0, 2), [`Slice ${branch}`, OUTSIDE_SUBJECT]);
    assert.equal(read('b.txt'), 'b, written while the tests ran\n');
    clean();
  });

  test('preTested with unchanged main and matching tree skips furnish and test, emits retest_skipped note, and fast-forwards', async () => {
    const base = git(project, 'rev-parse', 'HEAD');
    const { branch, copy } = slice('one', { 'a.txt': 'one\ntwo\nthree\nfour\n' });
    const tree = git(copy, 'rev-parse', 'HEAD^{tree}');
    const trees = new Set<string>();
    const passed = { has: (one: string) => trees.has(one), add: (one: string) => void trees.add(one) };
    let furnished = 0;
    let ran = 0;
    const result = merged(
      await merge(branch, {
        preTested: { base, tree },
        passed,
        furnish: async () => (furnished++, undefined),
        test: async () => (ran++, { ok: true }),
      }),
    );
    assert.equal(result.retestSkipped, true);
    assert.equal(furnished, 0);
    assert.equal(ran, 0);
    assert.equal(trees.has(tree), false, 'preTested skip does not pollute passed cache');
    assert.equal(git(project, 'rev-parse', 'HEAD'), result.commit);
    assert.equal(git(project, 'rev-parse', 'HEAD^'), base);
    assert.equal(read('a.txt'), 'one\ntwo\nthree\nfour\n');
    assert.equal(notes.length, 1);
    assert.equal(notes[0].kind, 'retest_skipped');
    assert.equal(notes[0].ref, result.commit.slice(0, 7));
    clean();
  });

  test('preTested held at beforeMove then main receives an empty commit still re-runs tests on retry', async () => {
    const base = git(project, 'rev-parse', 'HEAD');
    const { branch, copy } = slice('one', { 'a.txt': 'one\ntwo\nthree\nfour\n' });
    const tree = git(copy, 'rev-parse', 'HEAD^{tree}');
    const trees = new Set<string>();
    const passed = { has: (one: string) => trees.has(one), add: (one: string) => void trees.add(one) };
    let furnished = 0;
    let ran = 0;
    const held = await merge(branch, {
      preTested: { base, tree },
      passed,
      furnish: async () => (furnished++, undefined),
      test: async () => (ran++, { ok: true }),
      beforeMove: async () => 'Your data could not be backed up.',
    });
    assert.deepEqual(held, { state: 'blocked', text: 'Your data could not be backed up.' });
    assert.equal(furnished, 0);
    assert.equal(ran, 0);
    assert.equal(trees.has(tree), false);

    // main advances with --allow-empty: squashed tree hash stays identical, yet main HEAD moved
    git(project, 'commit', '--allow-empty', '-q', '-m', 'empty commit on main');
    const retried = merged(
      await merge(branch, {
        preTested: { base, tree },
        passed,
        furnish: async () => (furnished++, undefined),
        test: async () => (ran++, { ok: true }),
      }),
    );
    assert.equal(retried.retestSkipped, undefined);
    assert.equal(furnished, 1);
    assert.equal(ran, 1);
    assert.equal(trees.has(tree), true);
    clean();
  });

  test('runtime-test.mjs calibrates default RELAY_TEST_JOBS without oversubscribing small hosts and reads each long file its own seconds', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const runtimeTest = require(path.join(repoRoot, 'scripts', 'runtime-test.mjs')) as {
      LONG?: unknown;
      testSeconds(source: string): number | undefined;
      sourceOf(rel: string, root?: string): string | undefined;
      resolveTestJobs(cores: number, envJobs?: string): number;
    };
    assert.equal(runtimeTest.resolveTestJobs(1), 1);
    assert.equal(runtimeTest.resolveTestJobs(2), 1);
    assert.equal(runtimeTest.resolveTestJobs(4), 3);
    assert.equal(runtimeTest.resolveTestJobs(6), 5);
    assert.equal(runtimeTest.resolveTestJobs(8), 8);
    assert.equal(runtimeTest.resolveTestJobs(12), 12);
    assert.equal(runtimeTest.resolveTestJobs(6, '3'), 3);
    assert.equal(runtimeTest.resolveTestJobs(6, '1'), 1);
    assert.equal(runtimeTest.resolveTestJobs(6, ''), 5);
    assert.equal(runtimeTest.resolveTestJobs(6, '0'), 5);
    // (no central table: each long file says its seconds in its own first lines)
    assert.equal(runtimeTest.LONG, undefined);
    const { testSeconds, sourceOf } = runtimeTest;
    assert.equal(testSeconds('// test-seconds: 90\nimport x;\n'), 90);
    assert.equal(testSeconds('/** header */\n\n// test-seconds: 2.5\n'), 2.5);
    assert.equal(testSeconds('import x;\n'), undefined, 'a file with no marker runs whole');
    assert.equal(testSeconds('// test-seconds: 0\n'), undefined);
    assert.equal(testSeconds('// test-seconds: soon\n'), undefined);
    assert.equal(testSeconds('a\nb\nc\nd\ne\n// test-seconds: 9\n'), undefined, 'only the first lines count');
    assert.equal(testSeconds("const s = 'x // test-seconds: 9';\n"), undefined);
    assert.equal(sourceOf('runtime/core/merge.test.js', repoRoot), path.join(repoRoot, 'src', 'runtime', 'core', 'merge.test.ts'));
    assert.equal(sourceOf('runtime/core/nothing-here.test.js', repoRoot), undefined);
    // (this file is one of the long ones, and its compiled test maps back to it)
    assert.equal(testSeconds(fs.readFileSync(sourceOf('runtime/core/merge.test.js', repoRoot)!, 'utf8')), 10);
  });

  test('preTested when main has moved (intervening commit or outside change) still runs furnish and test', async () => {
    const base = git(project, 'rev-parse', 'HEAD');
    const first = slice('one', { 'a.txt': 'one\ntwo\nthree\nfour\n' });
    const firstTree = git(first.copy, 'rev-parse', 'HEAD^{tree}');
    // An intervening commit lands on main before slice one merges
    const other = slice('other', { 'b.txt': 'b, changed on main\n' });
    merged(await merge(other.branch));

    let furnished = 0;
    let ran = 0;
    const result1 = merged(
      await merge(first.branch, {
        preTested: { base, tree: firstTree },
        furnish: async () => (furnished++, undefined),
        test: async () => (ran++, { ok: true }),
      }),
    );
    assert.equal(result1.retestSkipped, undefined);
    assert.equal(furnished, 1);
    assert.equal(ran, 1);
    assert.equal(notes.some((note) => note.kind === 'retest_skipped'), false);
    clean();

    // Outside change in the project folder committed by tidyFolder also advances main past preTested.base
    const base2 = git(project, 'rev-parse', 'HEAD');
    const second = slice('two', { 'a.txt': 'one\ntwo\nthree\nfive\n' });
    const secondTree = git(second.copy, 'rev-parse', 'HEAD^{tree}');
    write('b.txt', 'b, edited outside Relay\n');
    let furnished2 = 0;
    let ran2 = 0;
    const result2 = merged(
      await merge(second.branch, {
        preTested: { base: base2, tree: secondTree },
        furnish: async () => (furnished2++, undefined),
        test: async () => (ran2++, { ok: true }),
      }),
    );
    assert.equal(result2.retestSkipped, undefined);
    assert.equal(furnished2, 1);
    assert.equal(ran2, 1);
    assert.deepEqual(notes.map((note) => note.kind), ['outside_changes']);
    clean();
  });

  test('preTested with unchanged main but mismatched tree or unknown base runs furnish and test', async () => {
    const base = git(project, 'rev-parse', 'HEAD');
    const { branch } = slice('one', { 'a.txt': 'changed in slice\n' });
    const staleTree = git(project, 'rev-parse', 'HEAD^{tree}');
    let furnished = 0;
    let ran = 0;
    const result = merged(
      await merge(branch, {
        preTested: { base, tree: staleTree },
        furnish: async () => (furnished++, undefined),
        test: async () => (ran++, { ok: true }),
      }),
    );
    assert.equal(result.retestSkipped, undefined);
    assert.equal(furnished, 1);
    assert.equal(ran, 1);
    assert.deepEqual(notes, []);
    clean();

    const second = slice('two', { 'b.txt': 'second\n' });
    const secondTree = git(second.copy, 'rev-parse', 'HEAD^{tree}');
    let furnished2 = 0;
    let ran2 = 0;
    const result2 = merged(
      await merge(second.branch, {
        preTested: { base: '0000000000000000000000000000000000000000', tree: secondTree },
        furnish: async () => (furnished2++, undefined),
        test: async () => (ran2++, { ok: true }),
      }),
    );
    assert.equal(result2.retestSkipped, undefined);
    assert.equal(furnished2, 1);
    assert.equal(ran2, 1);
    clean();
  });
});
