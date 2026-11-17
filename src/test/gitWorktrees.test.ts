import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorktree, finishWorktree, removeWorktree, worktreeBrief } from '../team/Worktrees';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();

/** A repo that does NOT ignore node_modules, with a node_modules folder holding a module. */
function repo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-wt-')));
  git(root, 'init', '-q');
  fs.writeFileSync(nodePath.join(root, 'a.txt'), 'a\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  fs.mkdirSync(nodePath.join(root, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(nodePath.join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = 42;\n');
  return root;
}

suite('Worktrees and node_modules', () => {
  test('node_modules is linked into a new worktree and unlinked (never committed) when it finishes', async () => {
    const root = repo();
    const wt = (await createWorktree(root, 'Coder'))!;
    try {
      const link = nodePath.join(wt.path, 'node_modules');
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      assert.match(fs.readFileSync(nodePath.join(link, 'dep', 'index.js'), 'utf8'), /42/, 'usable inside the worktree');
      assert.strictEqual(wt.linkedNodeModules, true);
      assert.match(worktreeBrief(wt), /node_modules is already linked/);
      fs.writeFileSync(nodePath.join(wt.path, 'b.txt'), 'b\n');
      const done = await finishWorktree(wt, 'Coder');
      assert.deepStrictEqual(done.files, ['b.txt']);
      assert.strictEqual(fs.existsSync(link), false);
      assert.doesNotMatch(git(root, 'ls-tree', '-r', '--name-only', wt.branch), /node_modules/);
    } finally {
      await removeWorktree(wt);
    }
  });

  test('nothing is linked when the main checkout has no node_modules', async () => {
    const root = repo();
    fs.rmSync(nodePath.join(root, 'node_modules'), { recursive: true });
    const wt = (await createWorktree(root, 'Coder'))!;
    try {
      assert.strictEqual(fs.existsSync(nodePath.join(wt.path, 'node_modules')), false);
      assert.doesNotMatch(worktreeBrief(wt), /node_modules/);
    } finally {
      await removeWorktree(wt);
    }
  });
});
