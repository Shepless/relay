import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GIT_BACKSTOP_MS } from '../../plan/views';
import { watchGit } from './gitWatch';

suite('The git views are told when git changes, not polled (the owner\'s morning)', function () {
  this.timeout(20000);

  test('a commit, a branch switched or a stash made outside Relay tells the views once each; nothing is watched outside git', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-watch-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    let told = 0;
    const stop = watchGit(repo, () => told++, 100);
    const settle = async (before: number) => {
      const deadline = Date.now() + 5000;
      while (told === before && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    };
    fs.writeFileSync(path.join(repo, 'a.txt'), 'b\n');
    git('commit', '-q', '-am', 'second');
    await settle(0);
    assert.equal(told, 1, 'a burst of changes is said once');
    git('switch', '-q', '-c', 'other');
    await settle(1);
    assert.equal(told, 2);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'c\n');
    git('stash', '-q');
    await settle(2);
    assert.equal(told, 3);
    stop();
    // (a folder that is not in git: nothing to watch, and nothing fails)
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'no-git-'));
    watchGit(plain, () => assert.fail('nothing to tell'))();
    assert.equal(GIT_BACKSTOP_MS, 30_000);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(plain, { recursive: true, force: true });
  });
});
