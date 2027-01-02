// Run by `npm run check:scripts`: a changed-file list selects the packages its real dependents need, or widens to full.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkScope } from './check-scope.mjs';

const pick = (...changes) => {
  const scope = checkScope(changes);
  assert.equal(scope.full, false, scope.reason);
  return scope;
};
const isFull = (...changes) => assert.equal(checkScope(changes).full, true);

test('each package selects its dependents and multiple selections are unioned', () => {
  assert.deepEqual(pick('packages/contract/src/lifecycle.ts').packages, ['contract', 'storage', 'engine', 'server', 'web']);
  assert.deepEqual(pick('packages/storage/src/db.ts').packages, ['storage', 'engine', 'server']);
  assert.deepEqual(pick('packages/engine/src/git/worktrees.ts').packages, ['engine']);
  assert.deepEqual(pick('packages/engine/src/main.ts').packages, ['engine', 'server']);
  assert.deepEqual(pick('packages/server/src/cli/main.ts').packages, ['server']);
  assert.deepEqual(pick('packages/web/src/App.tsx').packages, ['web']);
  assert.deepEqual(pick('packages/server/src/boot.ts', 'packages/web/src/App.tsx').packages, ['server', 'web']);
  assert.deepEqual(pick('packages/web/tests/App.test.ts').packages, ['web']);
});

test('shared files, protocol, config, lockfiles, migrations, fixtures and unknown paths fall back to full', () => {
  isFull('package.json');
  isFull('package-lock.json');
  isFull('tsconfig.base.json');
  isFull('scripts/check.mjs');
  isFull('fitness/gates.test.mjs');
  isFull('packages/web/package.json');
  isFull('packages/contract/src/rpc/catalog.ts');
  isFull('packages/contract/src/ipc.ts');
  isFull('packages/storage/src/migrations/project/031-x.sql');
  isFull('packages/engine/src/git/fixture.ts');
  isFull('packages/engine/src/pipeline/run-command.fixture.ts');
  isFull('packages/web/src/components/chat-card-fixture.ts');
  isFull('packages/storage/src/testing/budget.ts');
  isFull('packages/web/src/data.json');
  isFull('packages/nope/src/a.ts');
});

test('renames consider both paths and deletes only stay scoped for test files', () => {
  assert.deepEqual(pick({ status: 'R', oldPath: 'packages/web/tests/a.test.ts', path: 'packages/web/tests/b.test.ts' }).packages, ['web']);
  isFull({ status: 'R', oldPath: 'packages/web/src/a.ts', path: 'packages/web/src/b.ts' });
  isFull({ status: 'R', oldPath: 'packages/web/src/a.ts', path: 'packages/engine/src/a.ts' });
  isFull({ status: 'D', path: 'packages/engine/src/a.ts' });
  assert.deepEqual(pick({ status: 'D', path: 'packages/engine/tests/a.test.ts' }).packages, ['engine']);
});

test('only tests/*.test.ts is scoped as a test; misplaced tests and anything else under tests/ are full', () => {
  for (const pkg of ['contract', 'storage', 'engine', 'server', 'web']) {
    assert.deepEqual(pick(`packages/${pkg}/tests/a/b.test.ts`).packages, [pkg], pkg);
  }
  const web = 'packages/web/tests/a.test.ts';
  assert.deepEqual(pick(web).leaf, [web]);
  const engine = 'packages/engine/tests/a.test.ts';
  assert.deepEqual(pick(engine).related, [engine]);
  assert.deepEqual(pick({ status: 'D', path: engine }).packages, ['engine']);
  for (const path of ['src/a.test.ts', 'src/a.spec.ts', 'tests/a.test.tsx']) isFull(`packages/web/${path}`);
  isFull('packages/engine/tests/fixture.ts');
  isFull('packages/web/tests/helpers.ts');
  isFull('packages/web/tests/data.json');
});

test('visual sources keep the token guard and actions/tools keep the Lead parity guard', () => {
  const visual = pick('packages/web/src/screens/Home.tsx');
  assert.deepEqual(visual.guards, ['packages/web/tests/tokens.test.ts']);
  assert.deepEqual(pick('packages/web/src/styles/tokens.css').guards, visual.guards);
  for (const source of ['components/AbTestCard.tsx', 'App.tsx', 'main.tsx', 'transport/rpc.ts']) {
    assert.deepEqual(pick(`packages/web/src/${source}`).guards, visual.guards, source);
  }
  const parity = ['packages/engine/tests/lead-parity.test.ts'];
  for (const source of ['tools/ops-tools.ts', 'views/project-handlers.ts', 'views/settings-handlers.ts', 'views/chat-handlers.ts', 'pipeline/coordinator.ts']) {
    assert.deepEqual(pick(`packages/engine/src/${source}`).guards, parity, source);
  }
  assert.deepEqual(pick('packages/contract/src/registry.ts').guards, parity);
  assert.deepEqual(pick('packages/engine/src/git/worktrees.ts').guards, []);
  assert.deepEqual(pick('packages/engine/src/tools/actions.ts', 'packages/web/src/ui/button.tsx').guards.length, 2);
});

test('empty, oversized, traversing or malformed input widens instead of passing green', () => {
  isFull();
  assert.equal(checkScope(undefined).full, true);
  isFull(...Array.from({ length: 501 }, (_, i) => `packages/web/src/f${i}.ts`));
  isFull('packages/web/src/../../../x.ts');
  isFull('/etc/passwd');
  isFull('packages/web/src/a\nb.ts');
  isFull({ status: 'M' });
  isFull(null);
});

test('edits to allowlisted docs alone select nothing to run', () => {
  const docs = ['README.md', 'CHANGELOG.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'docs/v3-storage.md', 'docs/a/b.md'];
  assert.deepEqual(pick(...docs), { full: false, packages: [], guards: [], leaf: null, related: null, docs });
  assert.deepEqual(pick({ status: 'A', path: 'docs/new.md' }).docs, ['docs/new.md']);
});

test('docs beside code are ignored and the code is classified as usual', () => {
  const code = 'packages/web/src/screens/Work.tsx';
  assert.deepEqual(pick('README.md', code, 'docs/a.md'), pick(code));
  isFull('README.md', 'package.json');
});

test('removed or renamed docs and anything off the allowlist fall back to full', () => {
  isFull({ status: 'D', path: 'docs/v3-storage.md' });
  isFull({ status: 'R', oldPath: 'docs/a.md', path: 'docs/b.md' });
  isFull({ status: 'R', oldPath: 'packages/web/src/a.ts', path: 'docs/a.md' });
  for (const path of ['docs/a.json', 'docs/a.yml', 'docs/a.sh', 'docs/a.mjs', 'docs/package.json', 'AGENTS.md', 'packages/web/README.md', 'scripts/LICENSE']) {
    isFull(path);
  }
});

test('a narrow web-only edit is a leaf of its own files; anything wider, renamed, removed or not plain TS is not', () => {
  const web = (name) => `packages/web/src/${name}`;
  assert.deepEqual(pick(web('screens/Work.tsx'), 'packages/web/tests/work.test.ts').leaf, [web('screens/Work.tsx'), 'packages/web/tests/work.test.ts']);
  assert.equal(pick(web('styles/tokens.css')).leaf, null);
  assert.equal(pick(web('screens/Work.tsx'), 'packages/server/src/boot.ts').leaf, null);
  assert.equal(pick('packages/engine/src/git/worktrees.ts').leaf, null);
  assert.equal(pick({ status: 'R', oldPath: 'packages/web/tests/a.test.ts', path: 'packages/web/tests/b.test.ts' }).leaf, null);
  assert.equal(pick({ status: 'D', path: 'packages/web/tests/a.test.ts' }).leaf, null);
  assert.equal(pick(...Array.from({ length: 21 }, (_, i) => web(`f${i}.ts`))).leaf, null);
});

test('a narrow backend edit lists its files as related; protocol, entrypoints, IPC, css, removals and wide edits are not', () => {
  const be = (path) => `packages/${path}`;
  assert.deepEqual(pick(be('engine/src/git/worktrees.ts'), be('engine/tests/git/worktrees.test.ts')).related, [be('engine/src/git/worktrees.ts'), be('engine/tests/git/worktrees.test.ts')]);
  for (const file of ['storage/src/db.ts', 'server/src/boot.ts', 'contract/src/lifecycle.ts']) assert.deepEqual(pick(be(file)).related, [be(file)], file);
  assert.equal(pick('packages/web/src/App.tsx').related, null);
  assert.deepEqual(pick('packages/web/src/App.tsx', be('server/src/boot.ts')).related, ['packages/web/src/App.tsx', be('server/src/boot.ts')]);
  for (const file of ['engine/src/main.ts', 'engine/src/index.ts', 'engine/src/ipc-guards.ts', 'server/src/main.ts', 'storage/src/index.ts', 'contract/src/index.ts']) {
    assert.equal(pick(be(file)).related, null, file);
  }
  // protocol, migrations and fixtures already widen to full
  isFull(be('contract/src/rpc/catalog.ts'));
  isFull(be('storage/src/migrations/project/058-x.sql'));
  isFull(be('engine/src/git/fixture.ts'));
  assert.equal(pick(be('web/src/styles/tokens.css'), be('server/src/boot.ts')).related, null);
  assert.equal(pick({ status: 'R', oldPath: be('engine/tests/a.test.ts'), path: be('engine/tests/b.test.ts') }).related, null);
  assert.equal(pick({ status: 'D', path: be('engine/tests/a.test.ts') }).related, null);
  assert.equal(pick(...Array.from({ length: 21 }, (_, i) => be(`engine/src/f${i}.ts`))).related, null);
});

test('related selection keeps the parity and token guards', () => {
  const scope = pick('packages/engine/src/tools/ops-tools.ts', 'packages/web/src/App.tsx');
  assert.deepEqual(scope.guards, ['packages/engine/tests/lead-parity.test.ts', 'packages/web/tests/tokens.test.ts']);
  assert.equal(scope.related.length, 2);
});
