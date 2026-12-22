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
    ...snapshot.tiles.flatMap((t) => [t.label, t.subtitle]),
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

  expect(snap.scannerVersion).toBe(4);
  expect(snap.parts.map((p) => p.id)).toEqual(['packages/contract', 'packages/engine', 'packages/web', 'scripts']);
  expect(snap.parts[0]).toMatchObject({ fileCount: 1, totalLines: 1, summary: '1 file' });
  expect(snap.files.find((f) => f.path === 'scripts/x.mjs')).toMatchObject({ partId: 'scripts', folder: '.' });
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
  expect(snap.findings.some((f) => f.kind === 'circular_imports' && f.label === 'Circular imports')).toBe(true);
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
  expect(snap.findings.some((f) => f.kind === 'split_across_files' && f.label === 'Split across 3 files')).toBe(true);
  expect(snap.tiles.some((t) => t.kind === 'group' && t.label === 'tools.ts + 2 linked files' && t.tone === 'watch')).toBe(true);
  expectNoJargon(snap);
});

test('correlates project.db failed slices with worktree path normalization, bystander protection, and deduplication', async () => {
  const repo = makeTemp('relay-arch-db-');
  initRepo(repo);
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const recent = nowMs - 2 * 86_400_000;

  // 720-line stable file with 0 failures -> must stay calm
  write(repo, 'src/migrator.ts', Array.from({ length: 720 }, (_, i) => `export const line${i} = ${i};`).join('\n'));
  // Modified across 2 failed slices (one via worktree path, one relative) -> trouble ("Too much in one file")
  write(repo, 'src/runner.ts', Array.from({ length: 640 }, (_, i) => `export const r${i} = ${i};`).join('\n'));
  // Narrow <=3-file failed slice with no file_changes -> 1 failure via landed_paths_json (watch)
  write(repo, 'src/session.ts', 'export function start(ok: boolean) { if (ok) return 1; return 0; }\n');
  // Passing approve_with_fixes review only -> 0 failures
  write(repo, 'src/reviewed.ts', 'export const ok = true;\n');
  // Direct failed-dispatch edit with absolute repo prefix and slice_id = NULL -> 1 failure
  write(repo, 'src/direct.ts', 'export {};\n');
  // Build-dispatch bystander in a failed slice that has a repair dispatch -> 0 failures
  write(repo, 'src/bystander.ts', 'export {};\n');
  // Repo-relative path that merely contains a worktrees/look/<x>/ segment -> kept verbatim, 1 failure
  write(repo, 'src/worktrees/look/tool/keep.ts', 'export {};\n');
  // Wide 4-file failed slice with no file_changes -> 0 failures (no landed fallback)
  for (let i = 1; i <= 4; i += 1) write(repo, `src/wide${i}.ts`, 'export {};\n');

  const dbDir = makeTemp('relay-arch-sqlite-');
  const conn = openProjectDatabase(join(dbDir, 'project.db'));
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
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, attempt, required_repair, verdict, outcome, created_at, updated_at) VALUES
      ('d-build', 'r1', 'build', 'agent', 'done', 1, 0, NULL, 'succeeded', ${recent}, ${recent}),
      ('d1', 'r1', 'repair', 'agent', 'done', 1, 1, NULL, 'failed', ${recent}, ${recent}),
      ('d2', 'r1', 'repair', 'agent', 'done', 2, 1, NULL, 'failed', ${recent}, ${recent}),
      ('d3', 'r3', 'review', 'agent', 'done', 1, 1, 'approve_with_fixes', 'succeeded', ${recent}, ${recent}),
      ('d4', 'r4', 'repair', 'agent', 'done', 1, 0, NULL, 'succeeded', ${recent}, ${recent});
    INSERT INTO check_runs (slice_id, command, outcome, failed, created_at) VALUES
      ('s2', 'npm test', 'failed', 1, ${recent}),
      ('s2', 'npm test', 'failed', 2, ${recent}),
      ('s4', 'npm test', 'failed', 1, ${recent}),
      ('s5', 'npm test', 'failed', 1, ${recent}),
      ('s3', 'npm test', 'passed', 0, ${recent}),
      ('s3', 'npm test', 'failed', 1, 1);
    UPDATE step_dispatches SET ended_at = ${recent} WHERE id IN ('d-build', 'd1', 'd2', 'd3', 'd4');
    INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at)
      VALUES ('w', 'Coder', 'codex', 'open', 1, 1);
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, created_at)
      VALUES (1, 'w', 'd1', 1, 'agent', 'done', ${recent});
    INSERT INTO file_changes (turn_id, dispatch_id, slice_id, path, at) VALUES
      (1, 'd-build', 's1', 'src/bystander.ts', ${recent}),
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
  expect(plan).toContain('SEARCH check_runs USING INDEX check_runs_created');

  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  expect(snap.historyUnavailable).toBe(false);
  expect(snap.hasBuildHistory).toBe(true);
  expect(byPath.get('src/migrator.ts')).toMatchObject({ lines: 720, failedBuilds: 0, tone: 'calm', subtitle: '720 lines · Stable' });
  expect(byPath.get('src/runner.ts')).toMatchObject({ failedBuilds: 2, tone: 'trouble', subtitle: '640 lines · 2 failed builds' });
  expect(byPath.get('src/session.ts')).toMatchObject({ failedBuilds: 1, tone: 'watch' });
  expect(byPath.get('src/direct.ts')).toMatchObject({ failedBuilds: 1, tone: 'watch' });
  expect(byPath.get('src/reviewed.ts')).toMatchObject({ failedBuilds: 0, tone: 'calm' });
  expect(byPath.get('src/bystander.ts')).toMatchObject({ failedBuilds: 0, tone: 'calm' });
  expect(byPath.get('src/worktrees/look/tool/keep.ts')).toMatchObject({ failedBuilds: 1 });
  expect(byPath.get('src/wide1.ts')).toMatchObject({ failedBuilds: 0, tone: 'calm' });

  expect(snap.healthPct + snap.watchPct + snap.troublePct).toBe(100);
  expect(snap.findings.find((f) => f.path === 'src/migrator.ts')).toBeUndefined();
  expect(snap.findings.find((f) => f.path === 'src/runner.ts')?.label).toBe('Repeated repair history');
  expect(snap.findings.find((f) => f.path === 'src/session.ts')?.label).toBe('Recent repair history');
  expectNoJargon(snap);
});

test('flags zero-failure static monoliths, oversized tangled files, and high-import hubs with density-based part tones', async () => {
  const repo = makeTemp('relay-arch-static-');
  // Create 35 small leaf modules for imports
  for (let i = 0; i < 35; i += 1) {
    write(repo, `packages/big/src/leaf${i}.ts`, `export const l${i} = ${i};\n`);
  }
  // 1000+ line, 150+ complexity file with 0 failures -> trouble
  write(
    repo,
    'packages/big/src/big-engine.ts',
    Array.from({ length: 1010 }, (_, i) => (i < 160 ? `export const b${i} = (x: number) => (x > ${i} ? x : 0);` : `export const c${i} = ${i};`)).join('\n'),
  );
  // 500+ line file with 35 imports and 0 failures -> watch
  const hubImports = Array.from({ length: 35 }, (_, i) => `import { l${i} } from './leaf${i}';`);
  const hubBody = Array.from({ length: 480 }, (_, i) => `export const h${i} = ${i};`);
  write(repo, 'packages/big/src/hub.ts', [...hubImports, 'export const all = [l0, l1];', ...hubBody].join('\n'));
  // 710-line, 115-complexity file with 0 failures -> watch
  write(
    repo,
    'packages/small/src/tangled.ts',
    Array.from({ length: 710 }, (_, i) => (i < 115 ? `export const t${i} = (x: number) => (x > ${i} ? x : 0);` : `export const d${i} = ${i};`)).join('\n'),
  );

  const snap = await scanProjectArchitecture({ repoDir: repo, nowMs: Date.parse('2026-12-21T12:00:00Z') });
  const byPath = new Map(snap.files.map((f) => [f.path, f]));

  expect(byPath.get('packages/big/src/big-engine.ts')).toMatchObject({ failedBuilds: 0, tone: 'trouble' });
  expect(byPath.get('packages/big/src/hub.ts')).toMatchObject({ failedBuilds: 0, tone: 'watch' });
  expect(byPath.get('packages/small/src/tangled.ts')).toMatchObject({ failedBuilds: 0, tone: 'watch' });

  // 1 trouble in 37 files (2.7% < 4%) -> part tone is watch, statusLabel strictly counts troubleCount
  expect(snap.parts.find((p) => p.id === 'packages/big')).toMatchObject({
    troubleCount: 1,
    watchCount: 1,
    tone: 'watch',
    statusLabel: '1 trouble spot',
  });
  // 0 trouble, 1 watch -> statusLabel is "1 worth a look"
  expect(snap.parts.find((p) => p.id === 'packages/small')).toMatchObject({
    troubleCount: 0,
    watchCount: 1,
    tone: 'calm',
    statusLabel: '1 worth a look',
  });

  expect(snap.findings.find((f) => f.path === 'packages/big/src/big-engine.ts')?.label).toBe('Large complex file');
  expect(snap.findings.find((f) => f.path === 'packages/big/src/hub.ts')).toMatchObject({
    label: 'Many dependencies',
    why: expect.stringContaining('35 local files'),
  });
  expect(snap.findings.find((f) => f.path === 'packages/small/src/tangled.ts')?.label).toBe('Large complex file');
  expect(snap.findings.every((f) => f.label !== 'Mixed responsibilities')).toBe(true);
  // Findings are ranked by impact: severity first, then size (710-line tangled.ts before the 516-line hub despite key order)
  expect(snap.findings.map((f) => f.path)).toEqual([
    'packages/big/src/big-engine.ts',
    'packages/small/src/tangled.ts',
    'packages/big/src/hub.ts',
  ]);
  expectNoJargon(snap);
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
  expect(partial).toMatchObject({ truncated: true, fileCount: 1, outdatedDocs: [] });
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
  expect(snap.findings.filter((f) => f.kind === 'outdated_doc' && f.label === 'Outdated doc')).toHaveLength(3);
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
});

test('labels a small branchy file in an import loop by what was measured, not as large', async () => {
  const repo = makeTemp('relay-arch-small-loop-');
  initRepo(repo);
  write(repo, 'src/a.ts', `import { b } from './b';\nexport const a = (n: number) => ${'n > 1 && '.repeat(20)}b;\n`);
  write(repo, 'src/b.ts', "import { a } from './a';\nexport const b = () => a;\n");
  commitAll(repo, 'initial');
  const snap = await scanProjectArchitecture({ repoDir: repo, nowMs: Date.parse('2026-12-21T12:00:00Z') });
  expect(snap.findings.find((f) => f.key === 'file:src/a.ts')).toMatchObject({
    label: 'Many decision points', why: 'Changed 1 time in 30 days with 21 decision points.',
  });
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
  // Oversized (>512 KB) file must be excluded from fileCount/healthPct while setting truncated: true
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
  expect(snap.truncated).toBe(true);
  expect(snap.hasBuildHistory).toBe(false);
  expect(byPath.has('src/huge.ts')).toBe(false);
  expect(snap.fileCount).toBe(9);
  expect(snap.findings.every((f) => !f.why.includes('Changed 0 times') && f.label !== 'Mixed responsibilities')).toBe(true);
});
