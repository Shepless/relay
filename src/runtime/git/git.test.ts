import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeGitRunner, lockedOut } from './Git';

suite('Git', function () {
  this.timeout(20000);
  let repo: string;

  setup(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-git-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@localhost'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
  });
  teardown(() => fs.rmSync(repo, { recursive: true, force: true }));

  test('a command git refuses only because another git process holds its lock is tried again, and goes through once the lock is free', async () => {
    const lock = path.join(repo, '.git', 'index.lock');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    // Another git process (VS Code's own git panel, a status asked by anything) holds the index for a moment
    fs.writeFileSync(lock, '');
    setTimeout(() => fs.rmSync(lock, { force: true }), 400);
    const git = new NodeGitRunner();
    const added = await git.run(repo, ['add', '-A']);
    assert.deepEqual([added.code, lockedOut(added)], [0, false]);
    const committed = await git.run(repo, ['commit', '-q', '-m', 'second']);
    assert.equal(committed.code, 0);
    assert.equal(execFileSync('git', ['log', '--format=%s', '-1'], { cwd: repo, encoding: 'utf8' }).trim(), 'second');
  });

  test('a lock that is never freed is not waited on for ever: the refusal comes back, said to be a lock', async () => {
    const lock = path.join(repo, '.git', 'index.lock');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    fs.writeFileSync(lock, '');
    const started = Date.now();
    const refused = await new NodeGitRunner('git', [20, 20, 20]).run(repo, ['add', '-A']);
    assert.equal(lockedOut(refused), true);
    assert.ok(Date.now() - started < 5000);
    // Any other failure is not taken for a lock, and is not tried again
    fs.rmSync(lock);
    const other = await new NodeGitRunner().run(repo, ['merge', 'no-such-branch']);
    assert.deepEqual([other.code !== 0, lockedOut(other)], [true, false]);
  });
});
