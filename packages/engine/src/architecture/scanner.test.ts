import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openProjectDatabase } from '@relay-v3/storage';
import { afterEach, expect, test, vi } from 'vitest';
import { scanProjectArchitecture } from '../index';

const BANNED_JARGON = /\b(?:cyclomatic|coupling|cohesion|afferent|efferent|tarjan|scc|strongly connected|fan-in|fan-out|blast radius|entropy|churn|god object|spaghetti|monolith|cognitive complexity|halstead)\b/i;

const temps: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

const write = (root: string, rel: string, content: string): string => {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
  return full;
};

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: 'ignore',
  });
};

const initRepo = (root: string): void => {
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
};

const commitAll = (root: string, message: string, isoDate = '2026-12-10T12:00:00Z'): void => {
  git(root, 'add', '.');
  execFileSync('git', ['commit', '-m', message, '--date', isoDate], {
    cwd: root,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_COMMITTER_DATE: isoDate,
    },
    stdio: 'ignore',
  });
};

const expectNoJargon = (snapshot: Awaited<ReturnType<typeof scanProjectArchitecture>>): void => {
  const texts = [
    ...snapshot.parts.flatMap((p) => [p.name, p.statusLabel, p.summary]),
    ...snapshot.files.map((f) => f.subtitle),
    ...snapshot.findings.flatMap((f) => [f.label, f.subject, f.why, f.stats]),
    ...snapshot.outdatedDocs.flatMap((d) => [d.reason, d.detail]),
  ];
  for (const text of texts) {
    expect(text).not.toMatch(BANNED_JARGON);
  }
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop() as string, { recursive: true, force: true });
});

test('discovers monorepo parts, resolves cross-part imports, and ignores keywords in comments and strings', async () => {
  const repo = makeTemp('relay-arch-mono-');
  write(repo, 'packages/contract/package.json', '{"name":"@demo/contract"}');
  write(repo, 'packages/contract/src/index.ts', 'export type Id = string;\n');
  write(repo, 'packages/engine/package.json', '{"name":"@demo/engine"}');
  write(
    repo,
    'packages/engine/src/runner.ts',
    [
      "import type { Id } from '@demo/contract';",
      '// if (a && b) while (c) for (d)',
      '/* switch case catch */',
      "export const msg = 'if for while && ||';",
      'export function run(id: Id) {',
      '  if (id.length > 0 && id !== "x") return id;',
      '  return "";',
      '}',
    ].join('\n'),
  );
  write(repo, 'packages/web/package.json', '{"name":"@demo/web"}');
  write(repo, 'packages/web/src/App.tsx', "import type { Id } from '@demo/contract';\nexport const App = (id: Id) => id;\n");
  write(repo, 'packages/web/src/App.test.tsx', "import { App } from './App';\n");
  write(repo, 'packages/web/src/App.fixture.tsx', 'export const f = 1;\n');
  write(repo, 'packages/web/src/fixture.ts', 'export const f = 1;\n');
  write(repo, 'packages/web/src/db-fixture.ts', 'export const f = 1;\n');
  write(repo, 'packages/web/src/fake-wire.ts', 'export const f = 1;\n');
  write(repo, 'scripts/x.mjs', "import '@demo/engine';\n");
  for (const ext of ['ts', 'mts', 'cts']) write(repo, `scripts/x.d.${ext}`, 'export {};\n');

  const snap = await scanProjectArchitecture({ repoDir: repo, nowMs: Date.parse('2026-12-21T12:00:00Z') });

  expect(snap.scannerVersion).toBe(8);
  expect(snap.parts.map((p) => p.id)).toEqual(['packages/contract', 'packages/engine', 'packages/web', 'scripts']);
  expect(snap.parts[0]).toMatchObject({ fileCount: 1, totalLines: 1, summary: '1 file' });
  expect(snap.files.find((f) => f.path === 'scripts/x.mjs')).toMatchObject({ partId: 'scripts', folder: '.', imports: [] });
  expect(snap.fileCount).toBe(4);
  expect(snap.links).toEqual([
    { from: 'packages/engine', to: 'packages/contract', count: 1, busy: false },
    { from: 'packages/web', to: 'packages/contract', count: 1, busy: false },
    { from: 'scripts', to: 'packages/engine', count: 1, busy: false },
  ]);
  const runner = snap.files.find((f) => f.path === 'packages/engine/src/runner.ts');
  // Base 1 + 1 `if` + 1 `&&` = 3 (comment and string keywords excluded)
  expect(runner?.complexity).toBe(3);
  expectNoJargon(snap);
});

test('only marks unusually frequent links busy when several parts import the same package', async () => {
  const repo = makeTemp('relay-arch-links-');
  write(repo, 'src/core/index.ts', 'export {};');
  for (let i = 0; i < 30; i++) {
    write(repo, `src/api/file${i}.ts`, "import '../core';");
    if (i < 10) write(repo, `src/web/file${i}.ts`, "import '../core';");
  }
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.links).toEqual([
    { from: 'src/api', to: 'src/core', count: 30, busy: true },
    { from: 'src/web', to: 'src/core', count: 10, busy: false },
  ]);
});

test('cancels a scan while collecting sources', async () => {
  const repo = makeTemp('relay-arch-abort-');
  write(repo, 'src/main.ts', 'export {};');
  const controller = new AbortController();
  const scan = scanProjectArchitecture({ repoDir: repo, signal: controller.signal });
  controller.abort();
  await expect(scan).rejects.toThrow(/abort/i);
});

test('discovers single-package folders and extracts imports across Python, Go, Rust, and Java', async () => {
  const repo = makeTemp('relay-arch-poly-');
  write(repo, 'go.mod', 'module example.com/app\n');
  write(repo, 'src/auth/login.py', 'from .tokens import issue\nif True and False:\n    pass\n');
  write(repo, 'src/auth/tokens.py', 'def issue():\n    return "ok"\n');
  write(repo, 'src/api/server.go', 'package api\nimport "example.com/app/src/store"\nfunc Run() {}\n');
  write(repo, 'src/store/db.go', 'package store\nfunc Open() {}\n');
  write(repo, 'src/core/lib.rs', 'mod helper;\nuse crate::core::helper::go;\n');
  write(repo, 'src/core/helper.rs', 'pub fn go() {}\n');
  write(repo, 'src/web/App.java', 'package web;\nimport web.Util;\nclass App {}\n');
  write(repo, 'src/web/Util.java', 'package web;\nclass Util {}\n');
  write(repo, 'src/index.ts', "export const ready = true;\n");

  const snap = await scanProjectArchitecture({ repoDir: repo, nowMs: Date.parse('2026-12-21T12:00:00Z') });

  expect(snap.parts.map((p) => p.id)).toEqual(['src', 'src/api', 'src/auth', 'src/core', 'src/store', 'src/web']);
  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  expect(byPath.get('src/auth/login.py')?.imports).toEqual(['src/auth/tokens.py']);
  expect(byPath.get('src/auth/login.py')?.complexity).toBe(3);
  expect(byPath.get('src/api/server.go')?.imports).toEqual(['src/store/db.go']);
  expect(byPath.get('src/core/lib.rs')?.imports).toEqual(['src/core/helper.rs']);
  expect(byPath.get('src/web/App.java')?.imports).toEqual(['src/web/Util.java']);
  expect(snap.links).toEqual([{ from: 'src/api', to: 'src/store', count: 1, busy: false }]);
});

test('detects circular imports via Tarjan SCC and surfaces plain-English findings', async () => {
  const repo = makeTemp('relay-arch-cycle-');
  write(repo, 'src/a.ts', "import { b } from './b';\nexport const a = () => b;\n");
  write(repo, 'src/b.ts', "import { c } from './c';\nexport const b = () => c;\n");
  write(repo, 'src/c.ts', "import { a } from './a';\nexport const c = () => a;\n");
  write(repo, 'src/clean.ts', 'export const clean = 1;\n');

  const snap = await scanProjectArchitecture({ repoDir: repo, nowMs: Date.parse('2026-12-21T12:00:00Z') });

  expect(snap.cycleCount).toBe(1);
  expect(snap.cycles).toEqual([['src/a.ts', 'src/b.ts', 'src/c.ts']]);
  expect(snap.files.find((f) => f.path === 'src/a.ts')?.tone).toBe('watch');
  expect(snap.files.find((f) => f.path === 'src/clean.ts')?.tone).toBe('calm');
  expect(snap.findings.some((f) => f.kind === 'circular_imports' && f.label === 'Files depend on each other')).toBe(true);
  expectNoJargon(snap);
});

test('groups high-affinity co-change files (>= 75% across >= 5 commits) and ignores smaller pairs', async () => {
  const repo = makeTemp('relay-arch-cochange-');
  initRepo(repo);
  write(repo, 'src/tools.ts', 'export const v = 0;\n');
  write(repo, 'src/registry.ts', 'export const v = 0;\n');
  write(repo, 'src/parity.ts', 'export const v = 0;\n');
  write(repo, 'src/pairA.ts', 'export const v = 0;\n');
  write(repo, 'src/pairB.ts', 'export const v = 0;\n');
  commitAll(repo, 'init', '2026-12-01T12:00:00Z');

  for (let i = 1; i <= 5; i += 1) {
    write(repo, 'src/tools.ts', `export const v = ${i};\n`);
    write(repo, 'src/registry.ts', `export const v = ${i};\n`);
    write(repo, 'src/parity.ts', `export const v = ${i};\n`);
    commitAll(repo, `tool-${i}`, `2026-12-0${i + 1}T12:00:00Z`);
  }
  // 1 solo edit to tools.ts -> 6/7 = 85.7% affinity (still >= 75%)
  write(repo, 'src/tools.ts', 'export const v = 99;\n');
  commitAll(repo, 'tool-solo', '2026-12-10T12:00:00Z');

  // Only 3 shared commits (< 5) -> must NOT form a group
  for (let i = 1; i <= 3; i += 1) {
    write(repo, 'src/pairA.ts', `export const v = ${i};\n`);
    write(repo, 'src/pairB.ts', `export const v = ${i};\n`);
    commitAll(repo, `pair-${i}`, `2026-12-1${i}T12:00:00Z`);
  }

  const snap = await scanProjectArchitecture({
    repoDir: repo,
    windowDays: 30,
    nowMs: Date.parse('2026-12-21T12:00:00Z'),
  });

  expect(snap.coChangeGroups).toHaveLength(1);
  const group = snap.coChangeGroups[0];
  expect(group?.files).toEqual(['src/parity.ts', 'src/registry.ts', 'src/tools.ts']);
  expect(group?.sharedCommits).toBe(6);
  expect(group?.totalCommits).toBe(7);
  expect(group?.label).toBe('tools.ts + 2 linked files');
  expect(group?.detail).toBe('Edited together 6 of 7 times');
  // Edited-together files are supporting detail, never a verdict.
  expect(snap.findings).toEqual([]);
  expect(snap.files.every((f) => f.tone === 'calm')).toBe(true);
  expectNoJargon(snap);
});

test('counts only repairs that followed a failed test, per slice, with worktree path normalization', async () => {
  const repo = makeTemp('relay-arch-db-');
  initRepo(repo);
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const recent = nowMs - 2 * 86_400_000;

  write(repo, 'src/runner.ts', Array.from({ length: 640 }, (_, i) => `export const r${i} = ${i};`).join('\n'));
  // session: a repair with no file_changes falls back to the slice's <=3 landed paths; reviewed: a reviewer asked for the repair
  // direct: absolute repo prefix and no slice id; bystander: touched by the build only; keep: a real worktrees/look/ folder
  for (const name of ['session', 'reviewed', 'direct', 'bystander', 'wide1', 'wide2', 'wide3', 'wide4']) write(repo, `src/${name}.ts`, 'export {};\n');
  write(repo, 'src/worktrees/look/tool/keep.ts', 'export {};\n');

  const dbDir = makeTemp('relay-arch-sqlite-');
  const conn = openProjectDatabase(join(dbDir, 'project.db'));
  const dispatch = (id: string, run: string, step: string, type: string, attempt: number, outcome: string): string =>
    `('${id}', '${run}', '${step}', '${type}', 'done', ${attempt}, '${outcome}', ${recent}, ${recent}, ${recent})`;
  conn.db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'M1', 1, ${recent}, ${recent});
    INSERT INTO slices (id, milestone_id, title, position, state, landed_paths_json, created_at, updated_at) VALUES
      ('s1', 'm1', 'Runner A', 1, 'completed', '["src/runner.ts","src/bystander.ts"]', ${recent}, ${recent}),
      ('s2', 'm1', 'Session', 2, 'completed', '["src/session.ts"]', ${recent}, ${recent}),
      ('s3', 'm1', 'Reviewed', 3, 'completed', '["src/reviewed.ts"]', ${recent}, ${recent}),
      ('s4', 'm1', 'Runner B', 4, 'completed', '["src/runner.ts"]', ${recent}, ${recent}),
      ('s5', 'm1', 'Wide', 5, 'completed', '["src/wide1.ts","src/wide2.ts","src/wide3.ts","src/wide4.ts"]', ${recent}, ${recent});
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES
      ('r1', 's1', 'Run', '[]', 'done', ${recent}, ${recent}),
      ('r2', 's2', 'Run', '[]', 'done', ${recent}, ${recent}),
      ('r3', 's3', 'Run', '[]', 'done', ${recent}, ${recent}),
      ('r4', 's4', 'Run', '[]', 'done', ${recent}, ${recent}),
      ('r5', 's5', 'Run', '[]', 'done', ${recent}, ${recent});
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, attempt, outcome, created_at, updated_at, ended_at) VALUES
      ${[
        dispatch('b1', 'r1', 'build', 'agent', 1, 'succeeded'), dispatch('t1', 'r1', 'test', 'command', 1, 'failed'),
        dispatch('d1', 'r1', 'repair', 'repair', 1, 'failed'), dispatch('d2', 'r1', 'repair', 'repair', 2, 'succeeded'),
        dispatch('t2', 'r2', 'merge', 'merge', 1, 'failed'), dispatch('d-session', 'r2', 'repair', 'repair', 1, 'succeeded'),
        dispatch('t3', 'r3', 'test', 'command', 1, 'succeeded'), dispatch('v3', 'r3', 'review', 'review', 1, 'succeeded'),
        dispatch('d3', 'r3', 'repair', 'repair', 1, 'succeeded'),
        dispatch('t4', 'r4', 'test', 'command', 1, 'failed'), dispatch('d4', 'r4', 'repair', 'repair', 1, 'succeeded'),
        dispatch('t5', 'r5', 'test', 'command', 1, 'failed'), dispatch('d5', 'r5', 'repair', 'repair', 1, 'succeeded'),
      ].join(',')};
    UPDATE step_dispatches SET failure_kind = 'tests_failed' WHERE id = 't2';
    INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at)
      VALUES ('w', 'Coder', 'codex', 'open', 1, 1);
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, created_at)
      VALUES (1, 'w', 'd1', 1, 'agent', 'done', ${recent});
    INSERT INTO file_changes (turn_id, dispatch_id, slice_id, path, at) VALUES
      (1, 'b1', 's1', 'src/bystander.ts', ${recent}),
      (1, 'd1', 's1', '/abs/project/worktrees/build/slice-1/src/runner.ts', ${recent}),
      (1, 'd2', 's1', 'src/runner.ts', ${recent}),
      (1, 'd2', 's1', 'src/worktrees/look/tool/keep.ts', ${recent}),
      (1, 'd1', NULL, '${repo.replaceAll('\\', '/')}/src/direct.ts', ${recent}),
      (1, 'd4', 's4', '/abs/project/worktrees/build/slice-4/src/runner.ts', ${recent}),
      (1, 'd3', 's3', 'src/reviewed.ts', ${recent});
  `);

  const queries = vi.spyOn(conn, 'prepare');
  const snap = await scanProjectArchitecture({ repoDir: repo, conn, windowDays: 30, nowMs });
  expect(queries.mock.calls).toHaveLength(1);
  const plan = conn.db.prepare(`EXPLAIN QUERY PLAN ${queries.mock.calls[0]?.[0]}`).all().map((row) => row.detail).join('\n');
  conn.db.close();
  expect(plan).toContain('SEARCH fc USING INDEX file_changes_dispatch');
  expect(plan).toMatch(/SEARCH fc USING (?:COVERING )?INDEX file_changes_slice/);
  expect(plan).not.toMatch(/SCAN fc\b/);
  expect(plan).toContain('SEARCH p USING INDEX step_dispatches_run_created');

  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  expect(snap.historyUnavailable).toBe(false);
  expect(snap.hasBuildHistory).toBe(true);
  expect(byPath.get('src/runner.ts')).toMatchObject({ failedBuilds: 2, tone: 'calm', subtitle: '640 lines · 2 repairs after failed tests' });
  expect(byPath.get('src/session.ts')).toMatchObject({ failedBuilds: 1, subtitle: '1 lines · 1 repair after a failed test' });
  expect(byPath.get('src/direct.ts')).toMatchObject({ failedBuilds: 1 });
  expect(byPath.get('src/worktrees/look/tool/keep.ts')).toMatchObject({ failedBuilds: 1 });
  for (const path of ['src/reviewed.ts', 'src/bystander.ts', 'src/wide1.ts']) expect(byPath.get(path), path).toMatchObject({ failedBuilds: 0 });
  expect(snap.findings).toEqual([]);
  expectNoJargon(snap);
});

test('keeps size, branches and imports as supporting metrics without raising a verdict', async () => {
  const repo = makeTemp('relay-arch-static-');
  for (let i = 0; i < 35; i += 1) write(repo, `src/leaf${i}.ts`, `export const l${i} = ${i};\n`);
  const branchy = Array.from({ length: 1010 }, (_, i) => (i < 160 ? `export const b${i} = (x: number) => (x > ${i} ? x : 0);` : `export const c${i} = ${i};`));
  write(repo, 'src/big-engine.ts', branchy.join('\n'));
  write(repo, 'src/hub.ts', Array.from({ length: 35 }, (_, i) => `import { l${i} } from './leaf${i}';`).join('\n'));

  const snap = await scanProjectArchitecture({ repoDir: repo });

  expect(snap.files.find((f) => f.path === 'src/big-engine.ts')).toMatchObject({ lines: 1010, complexity: 161, tone: 'calm' });
  expect(snap.files.find((f) => f.path === 'src/hub.ts')?.imports).toHaveLength(35);
  expect(snap.findings).toEqual([]);
  expect(snap).toMatchObject({ troubleCount: 0, watchCount: 0, healthPct: 100 });
  expect(snap.parts[0]).toMatchObject({ statusLabel: 'Clean', tone: 'calm' });
});

test.each(['status', 'log'])('reports a failed git %s and preserves the other git results', async (command) => {
  const repo = makeTemp('relay-arch-history-');
  initRepo(repo);
  write(repo, 'src/main.ts', 'export {};');
  commitAll(repo, 'initial');
  write(repo, 'src/main.ts', 'export const changed = true;');
  if (command === 'status') write(repo, '.git/index', 'broken index');
  else git(repo, 'config', 'log.showSignature', 'bad-value');
  const snap = await scanProjectArchitecture({ repoDir: repo, nowMs: Date.parse('2026-12-21T12:00:00Z') });
  expect(snap.historyUnavailable).toBe(true);
  expect(snap.files[0]?.subtitle).toContain('History unavailable');
  if (command === 'status') expect(snap.files[0]?.edits).toBe(1);
  else expect(snap.changedFiles).toBe(1);
});

test('checks doc paths outside the source inventory and reports only actual truncation', async () => {
  const repo = makeTemp('relay-arch-limit-');
  const records = makeTemp('relay-arch-refs-');
  write(repo, 'src/a.ts', 'export {};');
  write(repo, 'src/z.ts', 'export {};');
  write(repo, 'src/tokens.test.ts', 'export {};');
  write(records, 'docs/refs.md', '---\ntitle: References\n---\nSee src/a.ts, src/z.ts and src/tokens.test.ts.');
  const options = { repoDir: repo, recordsDir: records };
  const partial = await scanProjectArchitecture({ ...options, maxFiles: 1 });
  expect(partial).toMatchObject({ truncated: true, fileCount: 2, outdatedDocs: [], sourceMetrics: { skipped: 1 } });
  expect((await scanProjectArchitecture({ ...options, maxFiles: 2 })).truncated).toBe(false);
});

test('flags outdated Living Docs for nested prefixes and polyglot extensions while skipping Relay migration prose and URLs', async () => {
  const repo = makeTemp('relay-arch-docs-repo-');
  const records = makeTemp('relay-arch-docs-rec-');
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const oldDate = new Date(nowMs - 10 * 86_400_000);

  initRepo(repo);
  write(repo, 'packages/storage/src/migrations/project/001_initial.ts', 'export default "";\n');
  write(repo, 'packages/storage/src/migrations/project/002_next.ts', 'export default "";\n');
  write(repo, 'packages/engine/src/live.ts', 'export const v = 1;\n');
  write(repo, 'frontend/src/app.ts', 'export const app = 1;\n');
  write(repo, 'backend/native/kept.cpp', 'int kept();\n');
  commitAll(repo, 'initial', '2026-12-20T12:00:00Z');

  const docMigration = write(records, 'docs/storage.md', '---\ntitle: Storage\n---\n\nMigrations cover project 001-001.\n');
  const docMissing = write(records, 'docs/missing.md', '---\ntitle: Missing\n---\n\nSee `packages/engine/src/deleted.ts`.\n');
  const docMissingCpp = write(records, 'docs/cpp.md', '---\ntitle: Native\n---\n\nSee `backend/native/removed.cpp` and https://example.com/a/b.ts.\n');
  const docNestedOk = write(records, 'docs/nested.md', '---\ntitle: Nested\n---\n\nSee `frontend/src/app.ts`.\n');
  // Package-relative shorthand and paths outside any real top-level folder are not proof that a file is gone.
  write(records, 'docs/shorthand.md', '---\ntitle: Shorthand\n---\n\nSee `src/live.ts`, `project/002_next.ts` and `example/of/prose.ts`.\n');
  const docStale = write(records, 'docs/stale.md', '---\ntitle: Stale\n---\n\nSee `packages/engine/src/live.ts`.\n');
  const docFresh = write(records, 'docs/fresh.md', '---\ntitle: Fresh\n---\n\nSee `packages/engine/src/live.ts`.\n');
  utimesSync(docMigration, oldDate, oldDate);
  utimesSync(docMissing, oldDate, oldDate);
  utimesSync(docMissingCpp, oldDate, oldDate);
  utimesSync(docStale, oldDate, oldDate);
  const freshDate = new Date(nowMs);
  utimesSync(docFresh, freshDate, freshDate);
  utimesSync(docNestedOk, freshDate, freshDate);

  const snap = await scanProjectArchitecture({ repoDir: repo, recordsDir: records, nowMs });

  expect(snap.outdatedDocCount).toBe(3);
  const byPath = new Map(snap.outdatedDocs.map((d) => [d.path, d]));
  expect(byPath.has('docs/storage.md')).toBe(false);
  expect(byPath.has('docs/nested.md')).toBe(false);
  expect(byPath.has('docs/shorthand.md')).toBe(false);
  expect(byPath.get('docs/missing.md')?.reason).toBe('References 1 file no longer in the code.');
  expect(byPath.get('docs/cpp.md')?.reason).toBe('References 1 file no longer in the code.');
  expect(byPath.get('docs/stale.md')?.reason).toBe('Describes 1 file updated more recently than this doc.');
  expect(byPath.has('docs/fresh.md')).toBe(false);
  expect(snap.findings.filter((f) => f.kind === 'outdated_doc' && f.label === 'Outdated guide')).toHaveLength(3);
  expectNoJargon(snap);
});

test('resolves tsconfig/jsconfig path aliases (@/*, ~/*, #*, extends, JSONC) and package.json subpath imports with TS extends semantics', async () => {
  const repo = makeTemp('relay-arch-tsconfig-');
  write(
    repo,
    'tsconfig.base.json',
    '{\n  // base config\n  "compilerOptions": {\n    "baseUrl": "./src",\n    "paths": {\n      "~/*": ["shared/*"],\n    },\n  },\n}\n',
  );
  // Inherits baseUrl and paths without redefining paths
  write(repo, 'packages/inherited/tsconfig.json', '{\n  "extends": "../../tsconfig.base",\n}\n');
  // Overrides paths without redefining baseUrl: child paths replace parent paths and resolve against inherited baseUrl
  write(
    repo,
    'packages/override/tsconfig.json',
    '{\n  /* extends base */\n  "extends": "../../tsconfig.base",\n  "compilerOptions": {\n    "paths": {\n      "@/*": ["util/*"],\n      "#alias/*": ["alias/*"],\n    },\n  },\n}\n',
  );
  write(repo, 'package.json', '{"name":"demo","imports":{"#*":"./src/*"}}\n');
  write(repo, 'src/util/math.ts', 'export const add = (a: number, b: number) => a + b;\n');
  write(repo, 'src/shared/fmt.ts', 'export const fmt = (v: number) => String(v);\n');
  write(repo, 'src/alias/cfg.ts', 'export const cfg = true;\n');
  write(repo, 'src/internal/tok.ts', 'export const tok = "ok";\n');
  write(repo, 'packages/inherited/index.ts', "import { fmt } from '~/fmt';\nexport const run = () => fmt(1);\n");
  write(
    repo,
    'packages/override/main.ts',
    [
      "import { add } from '@/math';",
      "import { fmt } from '~/fmt';",
      "import { cfg } from '#alias/cfg';",
      "import { tok } from '#internal/tok';",
      'export const run = () => fmt(add(cfg ? 1 : 0, tok.length));',
    ].join('\n'),
  );

  const snap = await scanProjectArchitecture({ repoDir: repo });
  const inherited = snap.files.find((f) => f.path === 'packages/inherited/index.ts');
  const override = snap.files.find((f) => f.path === 'packages/override/main.ts');
  expect(inherited?.imports).toEqual(['src/shared/fmt.ts']);
  // ~/fmt is NOT resolved because child paths replaced parent paths; @/* & #alias/* resolve via inherited baseUrl ("src")
  expect([...(override?.imports ?? [])].sort()).toEqual([
    'src/alias/cfg.ts',
    'src/internal/tok.ts',
    'src/util/math.ts',
  ]);
});

test('handles Rust lifetimes vs char literals, JVM path boundaries, and order-independent async C#/Elixir indexing', async () => {
  const repo = makeTemp('relay-arch-edge-');
  // Rust lifetimes across lines must not swallow code between two `'a` tokens
  write(
    repo,
    'src/lifetimes.rs',
    [
      "pub fn pick<'a>(a: &'a str, b: &'a str) -> &'a str {",
      "  let quote = '\\'';",
      "  let dbl = '\"';",
      '  if a.len() > b.len() && quote != dbl {',
      '    a',
      '  } else if b.len() > 0 {',
      '    b',
      '  } else {',
      '    ""',
      '  }',
      '}',
    ].join('\n'),
  );
  // JVM path boundary: xcom/foo/Bar.java must NOT match `import com.foo.Bar;`
  write(repo, 'src/xcom/foo/Bar.java', 'package xcom.foo;\nclass Bar {}\n');
  write(repo, 'src/com/foo/Bar.java', 'package com.foo;\nclass Bar {}\n');
  write(repo, 'src/app/Caller.java', 'package app;\nimport com.foo.Bar;\nclass Caller {}\n');
  write(repo, 'src/app/WrongCaller.java', 'package app;\nimport missing.Bar;\nclass WrongCaller {}\n');
  // C# & Elixir: caller sorts alphabetically before declaration file
  write(repo, 'src/A_Caller.cs', 'using Zeta.Core;\nclass Caller {}\n');
  write(repo, 'src/Z_Decl.cs', 'namespace Zeta.Core;\nclass Core {}\n');
  write(repo, 'src/a_caller.ex', 'defmodule A.Caller do\n  alias Zeta.Mod\nend\n');
  write(repo, 'src/z_decl.ex', 'defmodule Zeta.Mod do\nend\n');

  const snap = await scanProjectArchitecture({ repoDir: repo });
  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  // Base 1 + `if` + `&&` + `else if` = 4 (lifetimes do not swallow branches; char literals `'\''` and `'"'` are stripped)
  expect(byPath.get('src/lifetimes.rs')?.complexity).toBe(4);
  expect(byPath.get('src/app/Caller.java')?.imports).toEqual(['src/com/foo/Bar.java']);
  expect(byPath.get('src/app/WrongCaller.java')?.imports).toEqual([]);
  expect(byPath.get('src/A_Caller.cs')?.imports).toEqual(['src/Z_Decl.cs']);
  expect(byPath.get('src/a_caller.ex')?.imports).toEqual(['src/z_decl.ex']);
});

test('supports 18+ languages, SFC scripts, expanded workspace roots, and language-specific test exclusions', async () => {
  const repo = makeTemp('relay-arch-polyglot-');
  // Workspace roots: crates/*, modules/*, libs/*, Sources/*, Go cmd/internal/pkg
  write(repo, 'crates/core/Cargo.toml', '[package]\nname = "my-core"\n');
  write(repo, 'crates/core/src/lib.rs', 'pub fn ok() {}\n');
  write(repo, 'crates/app/Cargo.toml', '[package]\nname = "my-app"\n');
  write(repo, 'crates/app/src/main.rs', 'use my_core::ok;\nfn main() { ok(); }\n');
  write(repo, 'crates/app/src/main_test.rs', 'fn t() {}\n');

  write(repo, 'go.mod', 'module example.com/poly\n');
  write(repo, 'internal/auth/auth.go', 'package auth\nfunc Check() bool { return true }\n');
  write(repo, 'pkg/util/util.go', 'package util\nfunc Ok() {}\n');
  write(repo, 'cmd/server/main.go', 'package main\nimport (\n\t"example.com/poly/internal/auth"\n\t"example.com/poly/pkg/util"\n)\nfunc main() { auth.Check(); util.Ok() }\n');

  write(repo, 'modules/web/src/helper.ts', 'export const h = 1;\n');
  write(repo, 'modules/web/src/Card.vue', '<template><div/></template>\n<script setup lang="ts">\nimport { h } from "./helper";\nif (h > 0) console.log(h);\n</script>\n');
  write(repo, 'modules/web/src/Widget.svelte', '<script lang="ts">\nimport { h } from "./helper";\n</script>\n<p>{h}</p>\n');
  write(repo, 'modules/web/src/Page.astro', '---\nimport { h } from "./helper";\n---\n<div>{h}</div>\n');

  write(repo, 'libs/jvm/src/demo/Core.kt', 'package demo\nclass Core\n');
  write(repo, 'libs/jvm/src/demo/App.kt', 'package demo\nimport demo.Core\nclass App\n');
  write(repo, 'libs/jvm/src/demo/AppTest.kt', 'class AppTest\n');
  write(repo, 'libs/jvm/src/demo/Helper.scala', 'package demo\nobject Helper\n');
  write(repo, 'libs/jvm/src/demo/Main.scala', 'package demo\nimport demo.Helper\nobject Main\n');
  write(repo, 'libs/jvm/src/demo/MainSpec.scala', 'class MainSpec\n');

  write(repo, 'libs/native/include/math.h', 'int add(int a, int b);\n');
  write(repo, 'libs/native/src/main.cpp', '#include "math.h"\nint main() { return 0; }\n');
  write(repo, 'libs/native/src/main_test.cpp', 'int t() {}\n');

  write(repo, 'libs/dotnet/Auth.cs', 'namespace Acme.Auth;\npublic class Auth {}\n');
  write(repo, 'libs/dotnet/Program.cs', 'using Acme.Auth;\npublic class Program {}\n');
  write(repo, 'libs/dotnet/ProgramTests.cs', 'public class ProgramTests {}\n');

  write(repo, 'Sources/Kit/Kit.swift', 'public struct Kit {}\n');
  write(repo, 'Sources/App/Main.swift', 'import Kit\nlet k = Kit()\n');
  write(repo, 'Sources/App/MainTests.swift', 'let t = 1\n');

  write(repo, 'pubspec.yaml', 'name: my_dart_app\n');
  write(repo, 'lib/core.dart', 'int x = 1;\n');
  write(repo, 'lib/main.dart', "import 'package:my_dart_app/core.dart';\nvoid main() {}\n");
  write(repo, 'lib/main_test.dart', 'void main() {}\n');

  write(repo, 'libs/rb/helper.rb', 'def hi; end\n');
  write(repo, 'libs/rb/app.rb', "require_relative 'helper'\n# if a and b\nif true\n  hi\nend\n");
  write(repo, 'libs/rb/app_spec.rb', 'def t; end\n');

  write(repo, 'composer.json', '{"autoload":{"psr-4":{"Acme\\\\":"libs/php/"}}}\n');
  write(repo, 'libs/php/Helper.php', '<?php\nnamespace Acme;\nclass Helper {}\n');
  write(repo, 'libs/php/App.php', '<?php\nuse Acme\\Helper;\nclass App {}\n');
  write(repo, 'libs/php/AppTest.php', '<?php\nclass AppTest {}\n');

  write(repo, 'libs/ex/core.ex', 'defmodule MyApp.Core do\nend\n');
  write(repo, 'libs/ex/app.ex', 'defmodule MyApp.App do\n  alias MyApp.Core\nend\n');
  write(repo, 'libs/ex/app_test.exs', 'defmodule MyApp.AppTest do\nend\n');

  write(repo, 'libs/lua/util.lua', 'return {}\n');
  write(repo, 'libs/lua/main.lua', '-- if then end\nlocal u = require("libs.lua.util")\nif u then return u end\n');
  write(repo, 'libs/lua/main_spec.lua', 'return {}\n');

  write(repo, 'libs/sh/common.sh', '# helper\necho ok\n');
  write(repo, 'libs/sh/run.sh', '# if then fi\nsource ./common.sh\nif true; then echo hi; fi\n');
  write(repo, 'libs/sh/run_test.sh', 'echo t\n');

  const snap = await scanProjectArchitecture({ repoDir: repo });
  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  const partIds = new Set(snap.parts.map((p) => p.id));

  // Workspace parts discovered with collision-free path-based IDs
  for (const id of [
    'crates/core', 'crates/app', 'internal/auth', 'pkg/util', 'cmd/server', 'modules/web',
    'libs/jvm', 'libs/native', 'libs/dotnet', 'Sources/Kit', 'Sources/App', 'libs/rb',
    'libs/php', 'libs/ex', 'libs/lua', 'libs/sh',
  ]) {
    expect(partIds.has(id), `expected part ${id}`).toBe(true);
  }
  // Test files excluded
  for (const excluded of [
    'crates/app/src/main_test.rs', 'libs/jvm/src/demo/AppTest.kt', 'libs/jvm/src/demo/MainSpec.scala',
    'libs/native/src/main_test.cpp', 'libs/dotnet/ProgramTests.cs', 'Sources/App/MainTests.swift',
    'lib/main_test.dart', 'libs/rb/app_spec.rb', 'libs/php/AppTest.php', 'libs/ex/app_test.exs',
    'libs/lua/main_spec.lua', 'libs/sh/run_test.sh',
  ]) {
    expect(byPath.has(excluded), `expected test file excluded: ${excluded}`).toBe(false);
  }
  // Import extraction across all families
  const importsOf = (p: string) => byPath.get(p)?.imports ?? [];
  const complexityOf = (p: string) => byPath.get(p)?.complexity;
  const expectedImports: readonly (readonly [string, readonly string[]])[] = [
    ['crates/app/src/main.rs', ['crates/core/src/lib.rs']],
    ['modules/web/src/Card.vue', ['modules/web/src/helper.ts']],
    ['modules/web/src/Widget.svelte', ['modules/web/src/helper.ts']],
    ['modules/web/src/Page.astro', ['modules/web/src/helper.ts']],
    ['libs/jvm/src/demo/App.kt', ['libs/jvm/src/demo/Core.kt']],
    ['libs/jvm/src/demo/Main.scala', ['libs/jvm/src/demo/Helper.scala']],
    ['libs/native/src/main.cpp', ['libs/native/include/math.h']],
    ['libs/dotnet/Program.cs', ['libs/dotnet/Auth.cs']],
    ['Sources/App/Main.swift', ['Sources/Kit/Kit.swift']],
    ['lib/main.dart', ['lib/core.dart']],
    ['libs/rb/app.rb', ['libs/rb/helper.rb']],
    ['libs/php/App.php', ['libs/php/Helper.php']],
    ['libs/ex/app.ex', ['libs/ex/core.ex']],
    ['libs/lua/main.lua', ['libs/lua/util.lua']],
    ['libs/sh/run.sh', ['libs/sh/common.sh']],
  ];
  expect([...importsOf('cmd/server/main.go')].sort()).toEqual(['internal/auth/auth.go', 'pkg/util/util.go']);
  for (const [file, deps] of expectedImports) expect(importsOf(file), file).toEqual(deps);
  write(repo, 'Sources/Kit/Extra.swift', 'public struct Extra {}');
  const multi = await scanProjectArchitecture({ repoDir: repo });
  expect(multi.files.find(f => f.path === 'Sources/App/Main.swift')?.imports).toEqual([]);
  expect(multi.links).toContainEqual({ from: 'Sources/App', to: 'Sources/Kit', count: 1, busy: false });
  for (const file of ['modules/web/src/Card.vue', 'libs/rb/app.rb', 'libs/lua/main.lua', 'libs/sh/run.sh']) {
    expect(complexityOf(file), file).toBe(2);
  }
});

test('has zero Relay-specific part names or summaries', async () => {
  const repo = makeTemp('relay-arch-no-relay-');
  for (const name of ['web', 'server', 'engine', 'storage', 'contract']) {
    write(repo, `packages/${name}/src/index.ts`, `export const ${name} = 1;\n`);
  }
  const snap = await scanProjectArchitecture({ repoDir: repo });
  const text = snap.parts.map((p) => `${p.name}: ${p.summary}`).join('\n');
  expect(text).not.toMatch(/Project Engine|Host Server|Web App|Database & Files|Shared Types|Builds slices|Sign-in, AI accounts|SQLite tables|Repo Tools/i);
  expect(snap.parts.every((p) => p.summary === '1 file')).toBe(true);
  expect(snap.hasBuildHistory).toBe(false);
});

test('discovers workspace manifests alongside sibling product folders with collision-free IDs and disambiguated names', async () => {
  const repo = makeTemp('relay-arch-manifests-');
  write(repo, 'packages/email/package.json', '{"name":"@acme/email"}');
  write(repo, 'packages/email/src/send.ts', 'export const send = () => true;\n');
  write(repo, 'backend/app/main.py', 'from app.routers import orders\n');
  write(repo, 'backend/app/routers/orders.py', 'def list_orders():\n    return []\n');
  write(repo, 'frontend/src/App.tsx', 'export const App = () => null;\n');
  write(repo, 'manage.py', 'print("hi")\n');
  const mixed = await scanProjectArchitecture({ repoDir: repo });
  expect(mixed.parts.map((p) => p.id)).toEqual(['root', 'backend', 'frontend', 'packages/email']);
  expect(mixed.parts.find((p) => p.id === 'root')?.name).toBe('Root');
  expect(mixed.files.find((f) => f.path === 'backend/app/main.py')?.imports).toEqual(['backend/app/routers/orders.py']);

  const collideRepo = makeTemp('relay-arch-collide-');
  write(collideRepo, 'go.work', 'go 1.22\nuse (\n  ./cmd/api\n  ./internal/api\n)\n');
  write(collideRepo, 'cmd/api/go.mod', 'module example.com/cmdapi\n');
  write(collideRepo, 'cmd/api/main.go', 'package main\nfunc main() {}\n');
  write(collideRepo, 'internal/api/go.mod', 'module example.com/internalapi\n');
  write(collideRepo, 'internal/api/handler.go', 'package api\nfunc Handle() {}\n');
  write(collideRepo, 'apps/web/src/index.ts', 'export const a = 1;\n');
  write(collideRepo, 'packages/web/src/index.ts', 'export const b = 2;\n');
  write(collideRepo, 'app/page.ts', 'export const p = 1;\n');
  write(collideRepo, 'next.config.ts', 'export default {};\n');
  const collided = await scanProjectArchitecture({ repoDir: collideRepo });
  const ids = collided.parts.map((p) => p.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(collided.parts.find((p) => p.id === 'cmd/api')?.name).toBe('API (cmd)');
  expect(collided.parts.find((p) => p.id === 'internal/api')?.name).toBe('API (internal)');
  expect(collided.parts.find((p) => p.id === 'apps/web')?.name).toBe('Web (apps)');
  expect(collided.parts.find((p) => p.id === 'packages/web')?.name).toBe('Web (packages)');
  expect(collided.parts.find((p) => p.id === 'app')?.fileCount).toBe(1);
  expect(collided.parts.find((p) => p.id === 'root')?.fileCount).toBe(1);

  const manifestRepo = makeTemp('relay-arch-cargo-gradle-');
  write(manifestRepo, 'Cargo.toml', '[workspace]\nmembers = ["components/*"]\n');
  write(manifestRepo, 'components/alpha/Cargo.toml', '[package]\nname = "alpha"\n');
  write(manifestRepo, 'components/alpha/src/lib.rs', 'pub fn go() {}\n');
  write(manifestRepo, 'components/beta/Cargo.toml', '[package]\nname = "beta"\n');
  write(manifestRepo, 'components/beta/src/main.rs', 'use alpha::go;\nfn main() { go(); }\n');
  write(manifestRepo, 'settings.gradle.kts', 'include(":core:model")\n');
  write(manifestRepo, 'core/model/Model.kt', 'class Model\n');
  write(manifestRepo, 'pnpm-workspace.yaml', 'packages:\n  - "kits/*"\n');
  write(manifestRepo, 'kits/ui/index.ts', 'export const ui = 1;\n');
  const manifested = await scanProjectArchitecture({ repoDir: manifestRepo });
  const mIds = new Set(manifested.parts.map((p) => p.id));
  for (const id of ['components/alpha', 'components/beta', 'core/model', 'kits/ui']) {
    expect(mIds.has(id), `expected ${id}`).toBe(true);
  }
  expect(manifested.files.find((f) => f.path === 'components/beta/src/main.rs')?.imports).toEqual(['components/alpha/src/lib.rs']);
});

test('keeps a real top-level root/ folder separate from repo-root files', async () => {
  const repo = makeTemp('relay-arch-root-dir-');
  write(repo, 'root/a.ts', 'export const a = 1;\n');
  write(repo, 'x.ts', 'export const x = 1;\n');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.parts.map((p) => [p.id, p.path, p.name, p.fileCount])).toEqual([
    ['root', '.', 'Root', 1],
    ['./root', 'root', 'Root (root/)', 1],
  ]);
});

test.each([
  ['an unindented pnpm list', 'pnpm-workspace.yaml', 'packages:\n- "kits/*"\ncatalog:\n  a: 1\n', ['kits/a', 'kits/b']],
  ['a multi-line Groovy include', 'settings.gradle', "include ':app',\n  ':feature:login', // sign-in\n  ':feature:home'\nrootProject.name = 'demo'\n", ['app', 'feature/login', 'feature/home']],
  ['Gradle includes without a leading colon', 'settings.gradle', 'include("core:model", "core:data")\n', ['core/model', 'core/data']],
  ['Cargo default-members listed before members', 'Cargo.toml', '[workspace]\ndefault-members = ["kits/a"]\nmembers = ["kits/*"]\n', ['kits/a', 'kits/b']],
])('reads %s as separate parts', async (_form, manifest, content, dirs) => {
  const repo = makeTemp('relay-arch-manifest-form-');
  write(repo, manifest, content);
  for (const dir of dirs) write(repo, `${dir}/main.rs`, 'fn main() {}\n');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.parts.map((p) => p.id)).toEqual([...dirs].sort());
});

test('links Go modules across a go.work workspace, including root-package and nested-module imports', async () => {
  const repo = makeTemp('relay-arch-gowork-');
  write(repo, 'go.work', 'go 1.22\nuse (\n  ./svc\n  ./shared\n  ./shared/deep\n)\n');
  write(repo, 'shared/go.mod', 'module example.com/shared\n');
  write(repo, 'shared/shared.go', 'package shared\n');
  write(repo, 'shared/log/log.go', 'package log\n');
  write(repo, 'shared/deep/go.mod', 'module example.com/shared/deep\n');
  write(repo, 'shared/deep/deep.go', 'package deep\n');
  write(repo, 'svc/go.mod', 'module example.com/svc\n');
  write(repo, 'svc/main.go', 'package main\nimport (\n\t"example.com/shared"\n\t"example.com/shared/log"\n\t"example.com/shared/deep"\n\t"example.com/sharedother/x"\n)\n');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.files.find((f) => f.path === 'svc/main.go')?.imports).toEqual(['shared/shared.go', 'shared/log/log.go', 'shared/deep/deep.go']);
  expect(snap.links).toEqual([
    { from: 'svc', to: 'shared', count: 2, busy: false },
    { from: 'svc', to: 'shared/deep', count: 1, busy: false },
  ]);
  write(repo, 'shared/log/format.go', 'package log');
  write(repo, 'shared/extra/a.go', 'package extra');
  write(repo, 'shared/extra/b.go', 'package extra');
  const nested = await scanProjectArchitecture({ repoDir: repo });
  expect(nested.files.find(f => f.path === 'svc/main.go')?.imports).toEqual(['shared/shared.go', 'shared/deep/deep.go']);
  expect(nested.links).toEqual(snap.links);
  write(repo, 'svc/main.go', 'package main\nimport (\n "example.com/shared/log"\n "example.com/shared/extra"\n)');
  const packages = await scanProjectArchitecture({ repoDir: repo });
  expect(packages.links).toEqual([{ from: 'svc', to: 'shared', count: 2, busy: false }]);
});

test('keeps a workspace dependency when its build output is absent', async () => {
  const repo = makeTemp('relay-arch-unbuilt-');
  write(repo, 'packages/lib/package.json', '{"name":"@app/lib","main":"./dist/index.js"}');
  write(repo, 'packages/lib/src/index.ts', 'export const x = 1;');
  write(repo, 'packages/web/main.ts', 'import "@app/lib"; import "@app/lib";');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.files.find(f => f.path === 'packages/web/main.ts')?.imports).toEqual([]);
  expect(snap.links).toEqual([{ from: 'packages/web', to: 'packages/lib', count: 1, busy: false }]);
});

test('never mistakes regex literals, docstrings, template text, or inline type imports for runtime imports', async () => {
  const repo = makeTemp('relay-arch-lexing-');
  write(repo, 'src/re_a.ts', "const r=/[/*]/;\nconst half = (n: number) => n / 2 / 1;\nexport { b } from './re_b'; // it's kept\n");
  write(repo, 'src/re_b.ts', "export const b = 1;\n");
  write(repo, 'src/ty_a.ts', "import { b } from './ty_b';\nexport type A = typeof b;\n");
  write(repo, 'src/ty_b.ts', "type T = import('./ty_a').A;\ntype M = typeof import('./ty_a');\nexport const b = 1 as unknown as T & M;\n");
  write(repo, 'src/dyn_a.ts', "export const load = () => import('./dyn_b').then((m) => m);\n");
  write(repo, 'src/dyn_b.ts', "import { load } from './dyn_a';\nexport const b = load;\n");
  write(repo, 'src/tpl_a.ts', "import { b } from './tpl_b';\nexport const a = b;\n");
  write(repo, 'src/tpl_b.ts', "export const b = `\nimport { a } from './tpl_a';\n`;\n");
  write(repo, 'src/p/a.py', '"""It\'s "quoted" # text\n\nfrom p.b import B\n"""\nclass A: pass\n');
  write(repo, 'src/p/b.py', '"""Doc."""\nfrom p.a import A\nclass B: pass\n');
  write(repo, 'src/x_a.ex', 'defmodule X.A do\n  @moduledoc """\n  alias X.B\n  """\nend\n');
  write(repo, 'src/x_b.ex', 'defmodule X.B do\n  alias X.A\nend\n');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  const importsOf = (path: string) => snap.files.find((f) => f.path === path)?.imports;
  expect(importsOf('src/re_a.ts')).toEqual(['src/re_b.ts']);
  expect(importsOf('src/ty_b.ts')).toEqual(['src/ty_a.ts']);
  expect(importsOf('src/p/b.py')).toEqual(['src/p/a.py']);
  expect(snap.cycles).toEqual([['src/dyn_a.ts', 'src/dyn_b.ts']]);
});

test('resolves Python src/ layout, Vite aliases, nested go.mod, and skips ambiguous C/C++ includes', async () => {
  const repo = makeTemp('relay-arch-resolvers-');
  write(repo, 'src/shop/models.py', 'class User: pass\n');
  write(repo, 'src/shop/views.py', 'from shop.models import User\n');
  write(repo, 'web/vite.config.ts', "import path from 'node:path';\nexport default { resolve: { alias: { '@': path.resolve(__dirname, 'src') } } };\n");
  write(repo, 'web/src/util.ts', 'export const u = 1;\n');
  write(repo, 'web/src/main.ts', "import { u } from '@/util';\nexport const v = u;\n");
  write(repo, 'svc/go.mod', 'module example.com/svc\n');
  write(repo, 'svc/store/db.go', 'package store\nfunc Open() {}\n');
  write(repo, 'svc/api/run.go', 'package api\nimport "example.com/svc/store"\nfunc Run() { store.Open() }\n');
  write(repo, 'native/a/common.h', 'int a();\n');
  write(repo, 'native/b/common.h', 'int b();\n');
  write(repo, 'native/app/main.cpp', '#include "common.h"\nint main() { return 0; }\n');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  expect(byPath.get('src/shop/views.py')?.imports).toEqual(['src/shop/models.py']);
  expect(byPath.get('web/src/main.ts')?.imports).toEqual(['web/src/util.ts']);
  expect(byPath.get('svc/api/run.go')?.imports).toEqual(['svc/store/db.go']);
  expect(byPath.get('native/app/main.cpp')?.imports).toEqual([]);
});

test('strips comments before imports, ignores compile-time cycles, excludes generated/oversized files, and ignores TS optional ?', async () => {
  const repo = makeTemp('relay-arch-clean-cycles-');
  // Commented-out reverse import must not create a link or cycle
  write(repo, 'src/cm_a.ts', "import { b } from './cm_b';\nexport const a = b;\n");
  write(repo, 'src/cm_b.ts', "// import { a } from './cm_a';\nexport const b = 1;\n");
  // TS type-only cycle must NOT count as a runtime cycle
  write(repo, 'src/ts_a.ts', "import type { B } from './ts_b';\nexport interface A { b?: B; c? : string; }\nexport const x = (n: number) => (n > 0 ? 1 : 2);\n");
  write(repo, 'src/ts_b.ts', "import { type A } from './ts_a';\nexport type { A as AA } from './ts_a';\nexport interface B { a?: A; }\n");
  // Python TYPE_CHECKING block must NOT count as a runtime cycle
  write(repo, 'src/py_a.py', 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from .py_b import B\nclass A: pass\n');
  write(repo, 'src/py_b.py', 'import typing as t\nfrom .py_a import A\nif t.TYPE_CHECKING:  # pragma: no cover\n    from .py_c import C\nclass B: pass\n');
  write(repo, 'src/py_c.py', 'from .py_b import B\nclass C: pass\n');
  // Rust parent mod declaration + child use crate:: must NOT count as a runtime cycle
  write(repo, 'crates/demo/src/lib.rs', 'mod child;\npub fn parent() {}\n');
  write(repo, 'crates/demo/src/child.rs', 'use crate::parent;\npub fn run() { parent(); }\n');
  // Generated files must be excluded
  for (const gen of ['src/a_generated.h', 'src/b.pb.go', 'src/c_pb2.py', 'src/d.g.dart', 'src/e.freezed.dart', 'src/Form.Designer.cs']) {
    write(repo, gen, '// generated\n');
  }
  // Oversized (>512 KB) file must be excluded from fileCount/healthPct without marking the whole scan truncated
  write(repo, 'src/huge.ts', `export const big = "${'a'.repeat(520 * 1024)}";\n`);
  // Empty DB -> hasBuildHistory: false
  const dbDir = makeTemp('relay-arch-empty-db-');
  const conn = openProjectDatabase(join(dbDir, 'project.db'));
  const snap = await scanProjectArchitecture({ repoDir: repo, conn });
  conn.db.close();

  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  expect(byPath.get('src/cm_b.ts')?.imports).toEqual([]);
  // Base 1 + 1 ternary `?` (optional `b?:` and `c? :` ignored) = 2
  expect(byPath.get('src/ts_a.ts')?.complexity).toBe(2);
  expect(snap.cycleCount).toBe(0);
  expect(snap.truncated).toBe(false);
  expect(snap.hasBuildHistory).toBe(false);
  expect(byPath.has('src/huge.ts')).toBe(false);
  expect(snap.fileCount).toBe(9);
  expect(snap.sourceMetrics).toMatchObject({ oversized: 1, vanished: 0, skipped: 0 });
  expect(snap.sourceMetrics?.files.map((file) => file.path).sort()).toEqual([...byPath.keys()].sort());
  // Bytes, not characters, and the digest of exactly those bytes.
  write(repo, 'src/cm_b.ts', 'export const b = "é";\n');
  expect((await scanProjectArchitecture({ repoDir: repo })).sourceMetrics?.files).toContainEqual({
    path: 'src/cm_b.ts', bytes: 23, digest: 'b7d9a5547e5411be4085f71408ba5824dae7d12c74cd591ae14e242ae8472549',
  });
  expect(snap.findings.every((f) => !f.why.includes('Changed 0 times') && f.label !== 'Mixed responsibilities')).toBe(true);
});

test('keeps counting after nested templates and screen-text apostrophes, and ignores words that are not branches', async () => {
  const repo = makeTemp('relay-arch-counting-');
  const cases: readonly (readonly [string, string, number])[] = [
    // nested template: the inner ternary and the `if` after it both count
    ['src/template.ts', 'export const a = (x: boolean) => `v ${x ? `in ${"}"}` : \'o\'} `;\nif (a(true)) {}\n', 3],
    ['src/screen.tsx', "export const P = () => <p>Don't ask if you're for it?</p>;\nexport const Q = ({ n }) => <p>It's {n && 'x'}</p>;\nif (n) {}\n", 3],
    ['src/wrapped.tsx', "export const P = () => <p>\n  Ask if you want, for a while?\n  <b>x</b> or (if not) wait; ok?\n  <i>y</i>\n</p>;\nif (y) {}\n", 2],
    ['src/attributes.tsx', "export const P = () => <p style={{ top: 1 }} onClick={() => go()}>Why? If so: {n}</p>;\nconst f = <T extends X>(a: T) => { if (a) {} };\nconst g = m<string>(a ? 1 : 2, {});\n", 3],
    ['src/match.ts', 'const match = /a/.exec(s) ?? s.match(/b/);\n', 2],
    ['src/Nullable.cs', 'string? name = user?.Name;\nint n = ok ? 1 : 2;\n', 2],
    ['src/Nullable.kt', 'val name: String? = user?.name\n', 1],
    ['src/lib.rs', 'let v = read()?;\n', 1],
    ['src/guard.rb', 'return unless ok\n', 2],
  ];
  for (const [path, content] of cases) write(repo, path, content);
  const snap = await scanProjectArchitecture({ repoDir: repo });
  for (const [path, , expected] of cases) expect(snap.files.find((f) => f.path === path)?.complexity, path).toBe(expected);
});

test('ignores lazy Python imports when finding loops', async () => {
  const repo = makeTemp('relay-arch-lazy-');
  write(repo, 'src/a.py', 'from .b import B\n');
  write(repo, 'src/b.py', 'def load(\n    name,\n) -> None:\n    from .a import A\n');
  write(repo, 'src/c.py', 'try:\n    from .d import D\nexcept ImportError:\n    D = None\n');
  write(repo, 'src/d.py', 'from .c import C\n');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.cycles).toEqual([['src/c.py', 'src/d.py']]);
});

test('leaves vendored code out, and keeps test and data files out of findings and candidates', async () => {
  const repo = makeTemp('relay-arch-product-');
  for (const dir of ['deps', 'third_party', 'vendor']) write(repo, `${dir}/lib.c`, 'int x;\n');
  write(repo, 'src/deps/own.ts', 'export const own = 1;\n');
  write(repo, 'tests/a.ts', "import './b';\n");
  write(repo, 'tests/b.ts', "import './a';\n");
  write(repo, 'src/weights.ts', `export const W = [\n${'  0.125, -3e-4, 7,\n'.repeat(200)}];\n`);
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.files.map((f) => f.path).sort()).toEqual(['src/deps/own.ts', 'src/weights.ts', 'tests/a.ts', 'tests/b.ts']);
  expect(snap.findings).toEqual([]);
  // Only the owner's unimported file; nothing from the test or data files.
  expect(snap.candidates.map((c) => c.path)).toEqual(['src/deps/own.ts']);
});

test('shares the file cap between folders and reports what each one lost', async () => {
  const repo = makeTemp('relay-arch-cap-');
  for (let i = 0; i < 6; i += 1) write(repo, `alpha/f${i}.ts`, 'export {};\n');
  write(repo, 'src/first/a.ts', 'export {};\n');
  write(repo, 'src/first/b.ts', 'export {};\n');
  write(repo, 'src/later/z.ts', 'export {};\n');
  const snap = await scanProjectArchitecture({ repoDir: repo, maxFiles: 4 });
  expect(snap.files.map((f) => f.path).sort()).toEqual(['alpha/f0.ts', 'alpha/f1.ts', 'src/first/a.ts', 'src/later/z.ts']);
  expect(snap.skippedFolders).toEqual([{ folder: 'alpha', skipped: 4 }, { folder: 'src', skipped: 1 }]);
  // An unread file may be the importer, so nothing is called dead.
  expect(snap.candidates).toEqual([]);
  // Counts stay exact for the files that were not read.
  expect(snap.fileCount).toBe(9);
  expect(snap.parts.map((p) => [p.path, p.fileCount])).toEqual([['alpha', 6], ['src/first', 2], ['src/later', 1]]);
});

test('counts every part and folder of a repository past 5,000 files without calling it truncated', async () => {
  const repo = makeTemp('relay-arch-large-');
  for (let i = 0; i < 5_100; i += 1) write(repo, `packages/big/src/area/f${i}.ts`, '');
  write(repo, 'packages/big/src/other/a.ts', '');
  write(repo, 'packages/big/index.ts', '');
  write(repo, 'zeta/last.ts', '');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap).toMatchObject({ truncated: false, fileCount: 5_103, skippedFolders: [] });
  expect(snap.parts.map((p) => [p.path, p.fileCount])).toEqual([['packages/big', 5_102], ['zeta', 1]]);
  expect(snap.folders?.filter((f) => f.partId === 'packages/big').map((f) => [f.path, f.fileCount]).sort()).toEqual([
    ['packages/big', 1], ['packages/big/src/area', 5_100], ['packages/big/src/other', 1],
  ]);
}, 30_000);

test('tells nominations which files have a test and how many local files each imports', async () => {
  const repo = makeTemp('relay-arch-signals-');
  const body = 'export const x = 1;\n'.repeat(300);
  for (const name of ['tested', 'mirrored', 'bare']) write(repo, `src/${name}.ts`, body);
  write(repo, 'src/tested.test.ts', "import './tested';\n");
  write(repo, 'tests/mirrored.spec.ts', '');
  write(repo, 'src/pass.ts', "import { x } from './bare';\nexport const y = () => x;\n");
  write(repo, 'src/main.ts', "import { y } from './pass';\ny();\n");
  write(repo, 'MyApp/Foo.cs', body);
  write(repo, 'MyApp.Tests/FooTests.cs', '');
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.candidates.filter((c) => c.kind === 'untested_hub').map((c) => c.path)).toEqual(['src/bare.ts']);
  expect(snap.candidates.find((c) => c.path === 'src/pass.ts')?.kind).toBe('thin_wrapper');
  expect(snap.files.map((f) => f.path)).not.toContain('src/tested.test.ts');
});

test('adds structural groups beside the per-file candidates', async () => {
  const repo = makeTemp('relay-arch-structure-');
  const decide = (name: string) => `export const ${name} = (s: string) => s === 'queued' || s === 'active' || s === 'released';\n`;
  for (const name of ['one', 'two', 'three']) write(repo, `src/${name}.ts`, decide(name));
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.candidates.filter((c) => c.kind === 'repeated_decision')).toEqual([expect.objectContaining({
    path: 'src/one.ts', linkedFiles: ['src/three.ts', 'src/two.ts'],
  })]);
  expect(snap.candidates.some((c) => c.kind === 'dead_file')).toBe(true);
});

test('counts a runtime import past an entrypoint as a boundary reach, never a type-only one', async () => {
  const repo = makeTemp('relay-arch-boundary-');
  write(repo, 'packages/core/package.json', '{"name":"@demo/core"}');
  write(repo, 'packages/core/src/index.ts', "export { inner } from './inner';\n");
  write(repo, 'packages/core/src/inner.ts', 'export const inner = 1;\nexport type Inner = number;\n');
  write(repo, 'packages/app/package.json', '{"name":"@demo/app"}');
  write(repo, 'packages/app/src/a-types.ts', "import type { Inner } from '../../core/src/inner';\nexport const zero: Inner = 0;\n");
  write(repo, 'packages/app/src/b-runtime.ts', "import { inner } from '../../core/src/inner';\nexport const one = inner;\n");
  const snap = await scanProjectArchitecture({ repoDir: repo });
  expect(snap.files.find((f) => f.path === 'packages/app/src/a-types.ts')?.imports).toEqual(['packages/core/src/inner.ts']);
  expect(snap.candidates.filter((c) => c.kind === 'boundary_reach')).toEqual([expect.objectContaining({
    path: 'packages/app/src/b-runtime.ts', linkedFiles: ['packages/core/src/inner.ts', 'packages/core/src/index.ts'],
    detail: expect.stringMatching(/^1 file imports/),
  })]);
});
