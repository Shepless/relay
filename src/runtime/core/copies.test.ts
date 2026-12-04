// test-seconds: 5
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CommandRunner } from '../commands/CommandRunner';
import { NodeGitRunner } from '../git/Git';
import { useRecordsRoot } from '../records';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import { cloneTree } from './clone';
import { commitOutside, leftOut, pruneKept } from './folder';
import { InstallCache } from './installCache';
import { mergeCopyPath } from './merge';
import { copyLine, heldOf, stateOf, type LogEvent } from './sliceLog';

async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const quiet = { info: () => undefined, warn: () => undefined };

suite('The new core: copies made fast (clone, the install cache, what is left out of an outside commit)', function () {
  this.timeout(60000);
  let dir: string;
  setup(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-copies-')));
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tree = (root: string) => {
    fs.mkdirSync(path.join(root, 'dep', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dep', 'index.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(root, 'dep', 'lib', 'a.js'), 'a\n');
    fs.symlinkSync('dep/index.js', path.join(root, 'link.js'));
  };

  test('a folder is copied by clone where the volume can, else as hard links, else byte by byte: each way gives the same tree', async () => {
    tree(path.join(dir, 'from'));
    const how = await cloneTree(path.join(dir, 'from'), path.join(dir, 'cloned'));
    assert.ok(['clone', 'links', 'copy'].includes(how));
    assert.equal(await cloneTree(path.join(dir, 'from'), path.join(dir, 'linked'), ['links']), 'links');
    assert.equal(await cloneTree(path.join(dir, 'from'), path.join(dir, 'copied'), ['copy']), 'copy');
    for (const made of ['cloned', 'linked', 'copied']) {
      assert.equal(fs.readFileSync(path.join(dir, made, 'dep', 'lib', 'a.js'), 'utf8'), 'a\n', made);
      assert.equal(fs.readlinkSync(path.join(dir, made, 'link.js')), 'dep/index.js', made);
    }
    assert.equal(fs.statSync(path.join(dir, 'linked', 'dep', 'index.js')).ino, fs.statSync(path.join(dir, 'from', 'dep', 'index.js')).ino, 'hard links share the file');
    assert.notEqual(fs.statSync(path.join(dir, 'copied', 'dep', 'index.js')).ino, fs.statSync(path.join(dir, 'from', 'dep', 'index.js')).ino);
  });

  test('installed packages are kept by their dependency key: the lockfile, the manifest, the Node version and the install commands', async () => {
    const cache = new InstallCache(path.join(dir, 'home'), quiet);
    const project = path.join(dir, 'project');
    const copy = (name: string, lock: string) => {
      const at = path.join(dir, name);
      fs.mkdirSync(path.join(at, '.git'), { recursive: true });
      fs.writeFileSync(path.join(at, 'package.json'), '{"dependencies":{"dep":"1"}}');
      fs.writeFileSync(path.join(at, 'package-lock.json'), lock);
      return at;
    };
    const recipe = { install: ['npm ci'] };
    const one = copy('one', 'lock 1');
    const key = cache.keyOf(one, recipe);
    assert.equal(cache.keyOf(copy('same', 'lock 1'), recipe), key);
    assert.notEqual(cache.keyOf(copy('other', 'lock 2'), recipe), key, 'another lockfile is another key');
    assert.notEqual(cache.keyOf(one, { install: ['npm install'] }), key, 'another install command is another key');
    assert.equal(cache.has(project, key), false);
    assert.equal(await cache.save(project, key, one), 0, 'an install that filled no folder is not kept');
    tree(path.join(one, 'node_modules'));
    assert.equal(await cache.save(project, key, one), 1);
    assert.equal(cache.has(project, key), true);
    // A second copy with the same key gets them, and remembers the key they are for
    const two = path.join(dir, 'same');
    assert.equal(cache.installedIn(two), undefined);
    assert.ok(await cache.restore(project, key, two));
    cache.installed(two, key);
    assert.equal(fs.readFileSync(path.join(two, 'node_modules', 'dep', 'index.js'), 'utf8'), 'module.exports = 1;\n');
    assert.equal(cache.installedIn(two), key);
    assert.equal(await cache.restore(project, 'no-such-key', two), undefined);
    // The five most recently used keys of a project are kept
    for (let n = 0; n < 6; n++) {
      const at = copy(`more${n}`, `lock more ${n}`);
      tree(path.join(at, 'node_modules'));
      await cache.save(project, cache.keyOf(at, recipe), at);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(cache.keys(project).length, 5);
    assert.equal(cache.has(project, key), false, 'the oldest went');
  });

  test('a new file that looks like a secret, or is larger than 20 MB, is never committed as an outside change: it is left, said, and named in .git/info/exclude', async () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    fs.writeFileSync(path.join(repo, '.env.example'), 'KEY=\n');
    git('add', '-A');
    git('-c', 'user.name=o', '-c', 'user.email=o@example.test', 'commit', '-q', '-m', 'start');
    assert.deepEqual(['.env', '.env.local', '.env.example', 'server.pem', 'deploy.key', 'id_rsa', 'id_rsa.pub', 'gcp-credentials.json', 'credentials.json', 'notes.txt', 'config/.env.production'].map((file) => leftOut(repo, file) ?? 'kept'), ['secret', 'secret', 'kept', 'secret', 'secret', 'secret', 'secret', 'secret', 'secret', 'kept', 'secret']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a, changed\n');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
    fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=secret\n');
    fs.writeFileSync(path.join(repo, 'server.pem'), 'key\n');
    fs.writeFileSync(path.join(repo, 'dump.bin'), Buffer.alloc(21 * 1024 * 1024));
    const done = await commitOutside(new NodeGitRunner(), repo);
    assert.ok(done && 'commit' in done, JSON.stringify(done));
    assert.deepEqual(done.files.sort(), ['a.txt', 'new.txt']);
    assert.deepEqual(done.left?.map((one) => `${one.file}: ${one.why}`).sort(), ['.env: secret', 'dump.bin: large', 'server.pem: secret']);
    assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'they no longer stand in the way of a merge');
    assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'TOKEN=secret\n', 'and are left where they are');
    assert.deepEqual(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((line) => line.startsWith('/')).sort(), ['/.env', '/dump.bin', '/server.pem']);
    assert.equal(git('show', '--stat', '--format=', 'HEAD').includes('.env'), false);
    // Only left-out files changed: nothing is committed at all
    fs.writeFileSync(path.join(repo, 'id_rsa'), 'key\n');
    assert.equal(await commitOutside(new NodeGitRunner(), repo), undefined);
  });

  test('what Relay kept of a folder before undoing something there goes after two weeks', async () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git('add', '-A');
    git('-c', 'user.name=o', '-c', 'user.email=o@example.test', 'commit', '-q', '-m', 'start');
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    git('update-ref', `refs/relay/kept/${now - 15 * day}-abc1234`, 'HEAD');
    git('update-ref', `refs/relay/kept/${now - 13 * day}-def5678`, 'HEAD');
    assert.equal(await pruneKept(new NodeGitRunner(), repo, now), 1);
    assert.deepEqual(git('for-each-ref', '--format=%(refname)', 'refs/relay/kept').split('\n'), [`refs/relay/kept/${now - 13 * day}-def5678`]);
  });
});

/** The project's commands, scripted: an install fills `node_modules` (as a real one would), the tests pass unless told otherwise. */
class Commands implements CommandRunner {
  readonly calls: { cwd: string; command: string }[] = [];
  /** What the tests saw installed, each time they ran. */
  readonly seen: { cwd: string; lock: string }[] = [];
  onTest?: (cwd: string) => void;
  async run(input: { cwd: string; command: string }) {
    this.calls.push({ cwd: input.cwd, command: input.command });
    if (input.command === 'npm ci') {
      // (installs what the lockfile names: the tests then find it, or do not)
      fs.rmSync(path.join(input.cwd, 'node_modules'), { recursive: true, force: true });
      fs.mkdirSync(path.join(input.cwd, 'node_modules', 'dep'), { recursive: true });
      fs.writeFileSync(path.join(input.cwd, 'node_modules', 'dep', 'lock'), fs.readFileSync(path.join(input.cwd, 'package-lock.json'), 'utf8'));
      return { code: 0, timedOut: false, tail: '' };
    }
    this.onTest?.(input.cwd);
    const installed = path.join(input.cwd, 'node_modules', 'dep', 'lock');
    const lock = fs.existsSync(installed) ? fs.readFileSync(installed, 'utf8') : '(nothing installed)';
    this.seen.push({ cwd: input.cwd, lock });
    // (the tests pass only with what the copy's own lockfile names installed)
    return lock === fs.readFileSync(path.join(input.cwd, 'package-lock.json'), 'utf8') ? { code: 0, timedOut: false, tail: '' } : { code: 1, timedOut: false, tail: `Cannot find module 'dep' (installed: ${lock.trim()})\n` };
  }
  get installs(): { cwd: string; command: string }[] {
    return this.calls.filter((call) => call.command === 'npm ci');
  }
}

suite('The new core: a copy is ready at once (through the engine)', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let commands: Commands;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const spec = (n: number) => `.relay/milestones/m1/0${n}-slice.md`;
  const record = (specPath: string) => runtime.sliceRecords.get(repo, specPath);
  const events = (specPath: string) => ((slice) => (slice ? runtime.pipeline.log.of(slice.id) : []))(record(specPath));
  const copyOf = (specPath: string) => events(specPath).find((event): event is LogEvent<'copy'> => event.kind === 'copy')?.data;
  const sparePath = () => path.join(path.dirname(mergeCopyPath(path.join(world.dir, 'worktrees'), repo)), 'spare');
  const startOn = async () => {
    world.commands = commands;
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed', JSON.stringify(runtime.newCore.baselineOf(repo)));
  };
  const build = async (specPath: string) => {
    const started = await runtime.request('slice.start', { specPath, cwd: repo, agentName: 'Lead' });
    assert.equal(started.ok, true, JSON.stringify(started));
    await waitFor(`${specPath} to be merged`, () => stateOf(events(specPath)) === 'merged' || heldOf(events(specPath))?.kind === 'owner', 60000);
    assert.equal(stateOf(events(specPath)), 'merged', events(specPath).map((event) => `${event.kind}${event.kind === 'held' ? `:${event.data.text}` : event.kind === 'test' ? `:${event.data.exit}:${event.data.tail ?? ''}` : ''}`).join(' '));
    await runtime.newCore.settled();
  };

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    commands = new Commands();
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' }, dependencies: { dep: '1.0.0' } }));
    fs.writeFileSync(path.join(repo, 'package-lock.json'), 'dep@1.0.0\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    world.agents.Coder.onDispatch = [
      { write: { path: 'a.txt', text: 'one\n' }, only: '01-slice\\.md' },
      // (the second slice adds a dependency, and does not install it)
      { write: { path: 'package-lock.json', text: 'dep@1.0.0\nextra@2.0.0\n' }, only: '02-slice\\.md' },
      { write: { path: 'c.txt', text: 'three\n' }, only: '03-slice\\.md' },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', doesNow: 'It does more.' } } },
    ];
    world.agents.Critic.onDispatch = [{ relay: { tool: 'verdict', args: { verdict: 'approve' } } }];
  });
  teardown(async () => {
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('the baseline installs once and keeps the packages; every copy after it (the spare, a build\'s, the merge\'s) gets them by clone and runs no install', async () => {
    await startOn();
    assert.equal(commands.installs.length, 1, 'the baseline installed');
    assert.match(commands.installs[0].cwd, /baseline$/);
    // A spare copy is kept ready at main, with its packages
    assert.equal(git('rev-parse', 'HEAD'), execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sparePath(), encoding: 'utf8' }).trim());
    assert.equal(fs.readFileSync(path.join(sparePath(), 'node_modules', 'dep', 'lock'), 'utf8'), 'dep@1.0.0\n');
    // Advance main while spec(1) tests so the merge copy is furnished from the cache and runs merged-result tests
    let moved = false;
    commands.onTest = (cwd) => {
      if (!moved && /slice-01-slice/.test(cwd)) {
        moved = true;
        fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'moved\n');
        git('add', 'unrelated.txt');
        git('commit', '-q', '-m', 'main moved');
      }
    };
    await build(spec(1));
    assert.equal(commands.installs.length, 1, 'no copy installed again');
    // The build took the spare: ready at once, its packages already there; and the tests found them installed
    const ready = copyOf(spec(1));
    assert.equal(ready?.spare, true, JSON.stringify(ready));
    assert.equal(ready?.steps.find((step) => step.name === 'packages')?.how, 'already there');
    assert.ok((ready?.ms ?? Infinity) < 2000, `a small project's copy is ready in under 2 seconds (${ready?.ms} ms)`);
    assert.match(copyLine(ready as NonNullable<typeof ready>), /^copy ready in \d\.\d s \(a spare kept ready\)/);
    assert.equal(commands.seen.every((run) => run.lock === 'dep@1.0.0\n'), true, JSON.stringify(commands.seen));
    // The merge's own copy got them from the cache, and is kept for the next merge
    assert.equal(fs.existsSync(path.join(mergeCopyPath(path.join(world.dir, 'worktrees'), repo), 'node_modules', 'dep', 'lock')), true);
    // The spare was made again behind the build, and brought up to main after the merge
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sparePath(), encoding: 'utf8' }).trim(), git('rev-parse', 'HEAD'), 'the spare is at main as it is now');
    assert.equal(world.events('spare.taken').length, 1);
    assert.ok(world.events('spare.ready').length >= 2);
  });

  test('with no spare, a copy whose key is kept is made by clone: no install step runs; and where the volume cannot clone, it falls back', async () => {
    await startOn();
    await runtime.newCore.removeSpare(repo);
    // (as on a volume that cannot clone: hard links, the next best)
    runtime.newCore.cache.ways = ['links'];
    const made = runtime.newCore.takeSpare.bind(runtime.newCore);
    runtime.newCore.takeSpare = async () => false;
    // Advance main while spec(1) tests so the merge copy is furnished from the cache and runs merged-result tests
    let moved = false;
    commands.onTest = (cwd) => {
      if (!moved && /slice-01-slice/.test(cwd)) {
        moved = true;
        fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'moved\n');
        git('add', 'unrelated.txt');
        git('commit', '-q', '-m', 'main moved');
      }
    };
    await build(spec(1));
    runtime.newCore.takeSpare = made;
    const ready = copyOf(spec(1));
    assert.equal(ready?.spare, undefined);
    assert.equal(ready?.steps.find((step) => step.name === 'packages')?.how, 'from cache, as links');
    assert.ok(ready?.steps.some((step) => step.name === 'checkout'));
    assert.ok((ready?.ms ?? Infinity) < 5000, `ready in ${ready?.ms} ms`);
    assert.equal(commands.installs.length, 1, 'only the baseline ever installed');
  });

  test('a slice that adds a dependency: Relay installs it before the tests, whoever forgot to; it is installed once, kept, and every later copy has it', async () => {
    await startOn();
    let moved = false;
    commands.onTest = (cwd) => {
      if (!moved && /slice-02-slice/.test(cwd)) {
        moved = true;
        fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'moved\n');
        git('add', 'unrelated.txt');
        git('commit', '-q', '-m', 'main moved');
      }
    };
    await build(spec(2));
    // Its builder changed the lockfile and installed nothing: Relay did, in its copy, before the tests ran
    assert.equal(commands.installs.length, 2);
    assert.match(commands.installs[1].cwd, /slice-02-slice/);
    const note = events(spec(2)).find((event): event is LogEvent<'note'> => event.kind === 'note' && event.data.text.startsWith('packages changed'));
    assert.match(note?.data.text ?? '', /^packages changed: installed in \d+\.\d s$/);
    assert.equal(events(spec(2)).filter((event) => event.kind === 'test' && event.data.exit !== 0).length, 0, 'the tests never failed for want of an install');
    // The merged result was tested with it too, from the cache: no third install
    assert.deepEqual([...new Set(commands.seen.filter((run) => /merge$/.test(run.cwd)).map((run) => run.lock))], ['dep@1.0.0\nextra@2.0.0\n']);
    // Main's key is the new one. The merge's own passing run is the proof for it: the baseline's record moved on, with nothing run again
    assert.equal(runtime.newCore.baselineOf(repo)?.commit, git('rev-parse', '--short=7', 'HEAD'));
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
    assert.equal(commands.calls.filter((call) => /baseline$/.test(call.cwd)).length, 2, 'the baseline ran once, at the start (its install and its tests)');
    assert.equal(runtime.newCore.due(repo), false);
    // The spare was remade for the new key, and the next slice's copy has the new dependency without installing
    assert.equal(fs.readFileSync(path.join(sparePath(), 'node_modules', 'dep', 'lock'), 'utf8'), 'dep@1.0.0\nextra@2.0.0\n');
    await build(spec(3));
    assert.equal(commands.installs.length, 2, 'installed once for the new key, never again');
    assert.equal(commands.seen.filter((run) => /slice-03-slice/.test(run.cwd)).every((run) => run.lock === 'dep@1.0.0\nextra@2.0.0\n'), true);
  });
});
