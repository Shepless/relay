import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  checkLaneViolations,
  createWorktree,
  findLaneOverlaps,
  finishWorktree,
  integrateWorktrees,
  matchLaneGlob,
  removeWorktree,
  worktreeBrief,
} from '../team/Worktrees';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args]).toString().trim();

function tempGitRepo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-lanes-')));
  git(root, 'init', '-q');
  fs.writeFileSync(nodePath.join(root, 'README.md'), '# Repo\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
  return root;
}

suite('Lane-Guarded Parallel Swarms & Worktree Integration', function () {
  // (worktrees, branches, merges and a project check: real git and shell processes, several per
  // test; Mocha's 2 s default is too tight on a loaded machine)
  this.timeout(20_000);
  test('matchLaneGlob and findLaneOverlaps catch overlapping globs and allow disjoint lanes', () => {
    assert.strictEqual(matchLaneGlob('src/api/routes.ts', 'src/**'), true);
    assert.strictEqual(matchLaneGlob('src/api/v1/users.ts', 'src/api/**'), true);
    assert.strictEqual(matchLaneGlob('crates/db/src/lib.rs', 'crates/api/**'), false);
    assert.strictEqual(matchLaneGlob('web/components/App.tsx', 'web/**/*.{ts,tsx}'), true);
    assert.strictEqual(matchLaneGlob('web/styles/app.css', 'web/**/*.{ts,tsx}'), false);

    // Overlapping `src/**` vs `src/api/**` caught
    const overlap = findLaneOverlaps([
      { shardId: 'Coder#1', agent: 'Coder', owns: ['src/**'] },
      { shardId: 'Coder#2', agent: 'Coder', owns: ['src/api/**'] },
    ]);
    assert.strictEqual(overlap.length, 1);
    assert.deepStrictEqual(overlap[0], {
      laneA: 'Coder#1',
      laneB: 'Coder#2',
      patternA: 'src/**',
      patternB: 'src/api/**',
    });

    // Disjoint Rust crates + web frontend allowed
    const clean = findLaneOverlaps([
      { shardId: 'Coder#1', agent: 'Coder', owns: ['crates/api/**'] },
      { shardId: 'Coder#2', agent: 'Coder', owns: ['crates/db/**'] },
      { shardId: 'Coder#3', agent: 'Coder', owns: ['web/**'] },
    ]);
    assert.deepStrictEqual(clean, []);

    // Disjoint extensions in same tree allowed
    const byExt = findLaneOverlaps([
      { shardId: 'Coder#1', agent: 'Coder', owns: ['src/**/*.ts'] },
      { shardId: 'Coder#2', agent: 'Coder', owns: ['src/**/*.css'] },
    ]);
    assert.deepStrictEqual(byExt, []);
  });

  test('checkLaneViolations flags out-of-lane edits', () => {
    const violations = checkLaneViolations(
      ['crates/api/src/lib.rs', 'crates/api/src/auth.rs', 'crates/db/src/schema.rs', 'Cargo.lock'],
      ['crates/api/**'],
    );
    assert.deepStrictEqual(violations, ['crates/db/src/schema.rs', 'Cargo.lock']);
    assert.deepStrictEqual(checkLaneViolations(['crates/api/src/lib.rs'], ['crates/api/**']), []);
    assert.deepStrictEqual(checkLaneViolations(['anywhere.ts'], undefined), []);
  });

  test('.venv is linked/unlinked cleanly and worktreeBrief includes .venv, CARGO_TARGET_DIR, and lane rules', async () => {
    const root = tempGitRepo();
    fs.mkdirSync(nodePath.join(root, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(nodePath.join(root, '.venv', 'pyvenv.cfg'), 'home = /usr/bin\n');
    fs.writeFileSync(nodePath.join(root, 'Cargo.toml'), '[package]\nname = "app"\n');
    fs.mkdirSync(nodePath.join(root, 'target'), { recursive: true });

    const wt = (await createWorktree(root, 'Coder', { owns: ['crates/api/**', 'docs/*.md'] }))!;
    try {
      assert.strictEqual(wt.linkedVenv, true);
      assert.strictEqual(wt.rustTargetDir, nodePath.join(root, 'target'));
      assert.deepStrictEqual(wt.owns, ['crates/api/**', 'docs/*.md']);

      const venvLink = nodePath.join(wt.path, '.venv');
      assert.ok(fs.lstatSync(venvLink).isSymbolicLink(), '.venv is symlinked into worktree');

      const brief = worktreeBrief(wt);
      assert.match(brief, /\.venv is already linked/);
      assert.ok(brief.includes(`CARGO_TARGET_DIR=${nodePath.join(root, 'target')}`), brief);
      assert.match(brief, /Only create or modify files matching your assigned lane: crates\/api\/\*\*, docs\/\*\.md/);

      fs.mkdirSync(nodePath.join(wt.path, 'crates', 'api'), { recursive: true });
      fs.writeFileSync(nodePath.join(wt.path, 'crates', 'api', 'lib.rs'), 'pub fn ok() {}\n');

      const finished = await finishWorktree(wt, 'Coder');
      assert.deepStrictEqual(finished.files, ['crates/api/lib.rs']);
      assert.strictEqual(fs.existsSync(venvLink), false, '.venv symlink removed on finish');
      assert.doesNotMatch(git(root, 'ls-tree', '-r', '--name-only', wt.branch), /\.venv/);
    } finally {
      await removeWorktree(wt);
    }
  });

  test('integrateWorktrees merges disjoint branches, runs ProjectCheck, and cleans up worktrees and branches', async () => {
    const root = tempGitRepo();
    const wtApi = (await createWorktree(root, 'Coder', { owns: ['crates/api/**'] }))!;
    const wtDb = (await createWorktree(root, 'Coder', { owns: ['crates/db/**'] }))!;

    fs.mkdirSync(nodePath.join(wtApi.path, 'crates', 'api'), { recursive: true });
    fs.writeFileSync(nodePath.join(wtApi.path, 'crates', 'api', 'mod.rs'), 'pub const API: usize = 1;\n');
    const doneApi = await finishWorktree(wtApi, 'Coder');

    fs.mkdirSync(nodePath.join(wtDb.path, 'crates', 'db'), { recursive: true });
    fs.writeFileSync(nodePath.join(wtDb.path, 'crates', 'db', 'mod.rs'), 'pub const DB: usize = 2;\n');
    const doneDb = await finishWorktree(wtDb, 'Coder');

    const checkCmd = `"${process.execPath}" -e "const fs = require('node:fs'); if (!fs.existsSync('crates/api/mod.rs') || !fs.existsSync('crates/db/mod.rs')) process.exit(1); console.log('integrated-ok');"`;

    const res = await integrateWorktrees(
      root,
      [
        { agent: 'Coder#1', worktree: wtApi, files: doneApi.files },
        { agent: 'Coder#2', worktree: wtDb, files: doneDb.files },
      ],
      { checkCommand: checkCmd },
    );

    assert.strictEqual(res.ok, true, res.summary);
    assert.strictEqual(res.mergedBranches.length, 2);
    assert.deepStrictEqual(res.mergedFiles.sort(), ['crates/api/mod.rs', 'crates/db/mod.rs']);
    assert.strictEqual(res.check?.ok, true);
    assert.match(res.check?.output ?? '', /integrated-ok/);
    assert.strictEqual(res.cleanedUp, true);

    // Merged files exist on main checkout and worktrees/branches are gone
    assert.ok(fs.existsSync(nodePath.join(root, 'crates', 'api', 'mod.rs')));
    assert.ok(fs.existsSync(nodePath.join(root, 'crates', 'db', 'mod.rs')));
    assert.strictEqual(fs.existsSync(wtApi.path), false);
    assert.strictEqual(fs.existsSync(wtDb.path), false);
    const branches = git(root, 'branch');
    assert.ok(!branches.includes(wtApi.branch) && !branches.includes(wtDb.branch), branches);
  });

  test('integrateWorktrees refuses lane violations and aborts cleanly on merge conflicts', async () => {
    const root = tempGitRepo();

    // 1. Lane violation refusal before any merge
    const wtViolator = (await createWorktree(root, 'Coder', { owns: ['crates/api/**'] }))!;
    try {
      fs.writeFileSync(nodePath.join(wtViolator.path, 'README.md'), '# Hijacked\n');
      const doneV = await finishWorktree(wtViolator, 'Coder');
      const refused = await integrateWorktrees(root, [{ agent: 'Coder', worktree: wtViolator, files: doneV.files }]);
      assert.strictEqual(refused.ok, false);
      assert.strictEqual(refused.violatingShards?.length, 1);
      assert.deepStrictEqual(refused.violatingShards![0].violations, ['README.md']);
      assert.strictEqual(fs.readFileSync(nodePath.join(root, 'README.md'), 'utf8'), '# Repo\n', 'root untouched');
    } finally {
      await removeWorktree(wtViolator);
    }

    // 2. Merge conflict aborts cleanly so root working tree stays clean
    const wtA = (await createWorktree(root, 'Coder'))!;
    const wtB = (await createWorktree(root, 'Coder'))!;
    try {
      fs.writeFileSync(nodePath.join(wtA.path, 'README.md'), '# Version A\n');
      const doneA = await finishWorktree(wtA, 'Coder');
      fs.writeFileSync(nodePath.join(wtB.path, 'README.md'), '# Version B\n');
      const doneB = await finishWorktree(wtB, 'Coder');

      const conflicted = await integrateWorktrees(
        root,
        [
          { agent: 'Coder#1', worktree: wtA, files: doneA.files },
          { agent: 'Coder#2', worktree: wtB, files: doneB.files },
        ],
        { checkCommand: 'none' },
      );
      assert.strictEqual(conflicted.ok, false);
      assert.strictEqual(conflicted.conflictedBranch, wtB.branch);
      assert.strictEqual(conflicted.cleanedUp, false, 'keeps worktree branches intact on conflict');
      assert.strictEqual(git(root, 'status', '--porcelain'), '', 'root working tree has no unresolved conflict state');
    } finally {
      await removeWorktree(wtA);
      await removeWorktree(wtB);
    }
  });
  test('a git mv of an out-of-lane file into the lane is a lane violation (both paths reported)', async () => {
    const root = tempGitRepo();
    fs.mkdirSync(nodePath.join(root, 'secrets'));
    fs.writeFileSync(nodePath.join(root, 'secrets', 'key.ts'), 'export const KEY = "x";\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'secret');
    const wt = (await createWorktree(root, 'Coder', { owns: ['src/**'] }))!;
    try {
      fs.mkdirSync(nodePath.join(wt.path, 'src'), { recursive: true });
      git(wt.path, 'mv', 'secrets/key.ts', 'src/key.ts');
      const done = await finishWorktree(wt, 'Coder');
      assert.deepStrictEqual([...done.files].sort(), ['secrets/key.ts', 'src/key.ts']);
      assert.deepStrictEqual(checkLaneViolations(done.files, wt.owns), ['secrets/key.ts']);
    } finally {
      await removeWorktree(wt);
    }
  });

  test('a conflict on shard 2 rolls root back to where it started (shard 1 is not left merged)', async () => {
    const root = tempGitRepo();
    const initialHead = git(root, 'rev-parse', 'HEAD');
    const wt1 = (await createWorktree(root, 'Coder'))!;
    const wt2 = (await createWorktree(root, 'Coder'))!;
    const wt3 = (await createWorktree(root, 'Coder'))!;
    try {
      fs.writeFileSync(nodePath.join(wt1.path, 'one.txt'), 'shard 1\n');
      const d1 = await finishWorktree(wt1, 'Coder');
      fs.writeFileSync(nodePath.join(wt2.path, 'README.md'), '# Version 2\n');
      const d2 = await finishWorktree(wt2, 'Coder');
      fs.writeFileSync(nodePath.join(wt3.path, 'README.md'), '# Version 3\n');
      const d3 = await finishWorktree(wt3, 'Coder');
      const res = await integrateWorktrees(root, [
        { agent: 'Coder#1', worktree: wt1, files: d1.files },
        { agent: 'Coder#2', worktree: wt2, files: d2.files },
        { agent: 'Coder#3', worktree: wt3, files: d3.files },
      ], { checkCommand: 'none' });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.conflictedBranch, wt3.branch);
      assert.deepStrictEqual(res.mergedBranches, []);
      assert.strictEqual(git(root, 'rev-parse', 'HEAD'), initialHead, 'root is back at its starting commit');
      assert.strictEqual(fs.existsSync(nodePath.join(root, 'one.txt')), false, 'shard 1 rolled back');
      assert.strictEqual(git(root, 'status', '--porcelain'), '');

      // A main checkout with uncommitted changes is refused before any merge
      fs.writeFileSync(nodePath.join(root, 'README.md'), '# My edit\n');
      const dirty = await integrateWorktrees(root, [{ agent: 'Coder#1', worktree: wt1, files: d1.files }], { checkCommand: 'none' });
      assert.strictEqual(dirty.ok, false);
      assert.match(dirty.summary, /uncommitted changes/);
      assert.strictEqual(fs.readFileSync(nodePath.join(root, 'README.md'), 'utf8'), '# My edit\n', 'the user\'s edit is untouched');
    } finally {
      await removeWorktree(wt1);
      await removeWorktree(wt2);
      await removeWorktree(wt3);
    }
  });
});
