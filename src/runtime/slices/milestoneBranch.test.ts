import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Runtime } from '../Runtime';
import { ScriptedCommands, TestWorld } from '../testing/harness';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

suite('A milestone branch left by an earlier version', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    // (as git names it: on macOS the temporary folder is reached through a link)
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
  });
  teardown(() => world.shutdown());

  test('a milestone branch left by an earlier version is brought into the project as it is, once nothing is built into it, and removed', async () => {
    world.commands = new ScriptedCommands(Array.from({ length: 12 }, () => ({ code: 0 })));
    world.autoMerge = true;
    world.milestones = [{ key: 'v1', title: 'Version one', slices: ['.relay/milestones/v1/01-parser.md', '.relay/milestones/v1/02-later.md'] }];
    runtime = await world.start();
    // (as the earlier version made it: its own branch and worktree, with a slice's work merged into it)
    const made = await runtime.milestones.ensure(repo, { key: 'v1', title: 'Version one' });
    assert.equal(made.ok, true);
    const home = (made as { ok: true; value: { worktree: { path: string } } }).value.worktree.path;
    fs.writeFileSync(path.join(home, 'a.txt'), 'from the milestone\n');
    execFileSync('git', ['commit', '-qam', 'M1/01 · Parser'], { cwd: home });
    await runtime.milestones.sync();
    await waitFor('the milestone to be brought in', () => runtime.milestones.get(repo, 'v1')?.state === 'done', 20000);
    assert.equal(read('a.txt'), 'from the milestone\n');
    assert.equal(git('branch', '--list', 'milestone/*').trim(), '');
  });
});
