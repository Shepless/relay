// test-seconds: 3
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeGitRunner } from '../git/Git';
import { lookCopies, lookCopyPath, lookScratchPath, makeLookCopy, refreshLookCopy, removeLookCopy } from './lookCopy';

suite('A look-only chat\'s own copy of the project (real git)', function () {
  this.timeout(30000);
  let dir: string;
  let project: string;
  const git = new NodeGitRunner();
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const commit = (message: string) => {
    run(project, 'add', '-A');
    run(project, '-c', 'user.name=T', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', message);
    return run(project, 'rev-parse', 'HEAD');
  };

  setup(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-look-')));
    project = path.join(dir, 'project');
    fs.mkdirSync(project);
    run(project, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(project, 'a.txt'), 'one\n');
    fs.writeFileSync(path.join(project, 'b.txt'), 'bee\n');
    fs.writeFileSync(path.join(project, '.gitignore'), 'out/\n');
    commit('start');
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a copy is set to the merged commit, including one made after the clone; the agent\'s own files stay; the project is untouched', async () => {
    const copy = lookCopyPath(path.join(dir, 'home'), project, 's1');
    assert.equal(path.basename(path.dirname(copy)), 'look');
    assert.equal(await makeLookCopy(git, project, copy), undefined);
    assert.equal(await refreshLookCopy(git, copy, 'main', run(project, 'rev-parse', 'HEAD')), undefined);
    assert.equal(fs.readFileSync(path.join(copy, 'a.txt'), 'utf8'), 'one\n');

    // (the agent: changes and deletes tracked files, makes untracked and ignored ones, commits, stashes, branches, sets config)
    fs.writeFileSync(path.join(copy, 'a.txt'), 'changed\n');
    fs.rmSync(path.join(copy, 'b.txt'));
    fs.writeFileSync(path.join(copy, 'notes.md'), 'mine\n');
    fs.mkdirSync(path.join(copy, 'out'));
    fs.writeFileSync(path.join(copy, 'out', 'x'), 'built\n');
    const projectBefore = [run(project, 'for-each-ref'), run(project, 'stash', 'list'), fs.readFileSync(path.join(project, '.git', 'config'), 'utf8'), run(project, 'status', '--short')];
    run(copy, '-c', 'user.name=A', '-c', 'user.email=a@localhost', 'commit', '-qam', 'agent');
    fs.writeFileSync(path.join(copy, 'a.txt'), 'again\n');
    run(copy, 'stash', '-q');
    run(copy, 'branch', 'side');
    run(copy, 'config', 'agent.setting', 'yes');
    assert.deepEqual([run(project, 'for-each-ref'), run(project, 'stash', 'list'), fs.readFileSync(path.join(project, '.git', 'config'), 'utf8'), run(project, 'status', '--short')], projectBefore);
    assert.equal(run(copy, 'remote'), '');

    // (the project moves on with no fetch; the copy is set to it)
    fs.writeFileSync(path.join(project, 'a.txt'), 'merged\n');
    const merged = commit('merge');
    assert.equal(await refreshLookCopy(git, copy, 'main', merged), undefined);
    assert.equal(fs.readFileSync(path.join(copy, 'a.txt'), 'utf8'), 'merged\n');
    assert.equal(fs.readFileSync(path.join(copy, 'b.txt'), 'utf8'), 'bee\n');
    assert.equal(run(copy, 'rev-parse', 'HEAD'), merged);
    assert.equal(fs.readFileSync(path.join(copy, 'notes.md'), 'utf8'), 'mine\n');
    assert.equal(fs.readFileSync(path.join(copy, 'out', 'x'), 'utf8'), 'built\n');

    await removeLookCopy(copy);
    assert.equal(fs.existsSync(copy), false);
  });

  test('copies are made on first use, set before each reply, made again (false) when gone, and removed', async () => {
    const home = path.join(dir, 'home');
    const copies = lookCopies({ home, git, wanted: (session) => session.id !== 'own', mainOf: async () => 'main' });
    const chat = { id: 'c1', cwd: project };
    assert.equal(await copies.ready({ id: 'own', cwd: project }), undefined);
    const copy = (await copies.ready(chat)) as string;
    assert.equal(copy, lookCopyPath(home, project, 'c1'));
    assert.equal(fs.readFileSync(path.join(copy, 'a.txt'), 'utf8'), 'one\n');
    fs.writeFileSync(path.join(project, 'a.txt'), 'two\n');
    commit('next');
    assert.equal(await copies.refresh(chat), true);
    assert.equal(fs.readFileSync(path.join(copy, 'a.txt'), 'utf8'), 'two\n');
    fs.rmSync(copy, { recursive: true });
    assert.equal(await copies.refresh(chat), false);
    assert.equal(fs.readFileSync(path.join(copy, 'a.txt'), 'utf8'), 'two\n');
    await copies.remove(chat);
    assert.equal(fs.existsSync(copy), false);
    await assert.rejects(lookCopies({ home, git, wanted: () => true, mainOf: async () => undefined }).ready(chat), /no main branch/);
  });

  test('a copy whose first set fails is removed, so the next ready does not hand out an empty folder', async () => {
    const home = path.join(dir, 'home');
    const chat = { id: 'c2', cwd: project };
    const failing = lookCopies({ home, git, wanted: () => true, mainOf: async () => 'nope' });
    await assert.rejects(failing.ready(chat), /no main branch/);
    assert.equal(fs.existsSync(lookCopyPath(home, project, 'c2')), false);
    const copy = (await lookCopies({ home, git, wanted: () => true, mainOf: async () => 'main' }).ready(chat)) as string;
    assert.equal(fs.readFileSync(path.join(copy, 'a.txt'), 'utf8'), 'one\n');
  });

  test('a scratch folder is made beside the copy and goes with it', async () => {
    const home = path.join(dir, 'home');
    const copies = lookCopies({ home, git, wanted: () => true, mainOf: async () => 'main' });
    const chat = { id: 'c3', cwd: project };
    const copy = (await copies.ready(chat)) as string;
    const scratch = lookScratchPath(copy);
    assert.equal(scratch, `${copy}.scratch`);
    assert.equal(fs.statSync(scratch).isDirectory(), true);
    fs.writeFileSync(path.join(scratch, 'shot.png'), 'x');
    await copies.ready(chat);
    assert.equal(fs.existsSync(path.join(scratch, 'shot.png')), true);
    await copies.remove(chat);
    assert.equal(fs.existsSync(copy), false);
    assert.equal(fs.existsSync(scratch), false);
  });

  test('at the first ready of a start, scratch folders with no copy or no chat go; an open chat\'s stays', async () => {
    const home = path.join(dir, 'home');
    const alive = new Set(['open', 'mine']);
    const make = () => lookCopies({ home, git, wanted: () => true, mainOf: async () => 'main', exists: (id) => alive.has(id) });
    const first = make();
    const open = (await first.ready({ id: 'open', cwd: project })) as string;
    const gone = (await first.ready({ id: 'gone', cwd: project })) as string;
    const look = path.dirname(open);
    fs.mkdirSync(path.join(look, 'nocopy.scratch'));
    // (a new start: a fresh set of copies sweeps once)
    const second = make();
    const mine = (await second.ready({ id: 'mine', cwd: project })) as string;
    assert.equal(fs.existsSync(lookScratchPath(open)), true);
    assert.equal(fs.existsSync(lookScratchPath(mine)), true);
    assert.equal(fs.existsSync(path.join(look, 'nocopy.scratch')), false);
    assert.equal(fs.existsSync(lookScratchPath(gone)), false);
  });
});
