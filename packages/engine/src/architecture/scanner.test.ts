import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openProjectDatabase } from '@relay-v3/storage';
import { afterEach, expect, test } from 'vitest';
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

  const snap = await scanProjectArchitecture({ repoDir: repo, nowMs: Date.parse('2026-12-21T12:00:00Z') });

  expect(snap.parts.map((p) => p.id)).toEqual(['contract', 'engine', 'web']);
  expect(snap.fileCount).toBe(3); // excludes App.test.tsx
  expect(snap.links).toEqual([
    { from: 'engine', to: 'contract', count: 1, busy: false },
    { from: 'web', to: 'contract', count: 1, busy: false },
  ]);
  const runner = snap.files.find((f) => f.path === 'packages/engine/src/runner.ts');
  // Base 1 + 1 `if` + 1 `&&` = 3 (comment and string keywords excluded)
  expect(runner?.complexity).toBe(3);
  expectNoJargon(snap);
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

  expect(snap.parts.map((p) => p.id)).toEqual(['root', 'api', 'auth', 'core', 'store', 'web']);
  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  expect(byPath.get('src/auth/login.py')?.imports).toEqual(['src/auth/tokens.py']);
  expect(byPath.get('src/auth/login.py')?.complexity).toBe(3);
  expect(byPath.get('src/api/server.go')?.imports).toEqual(['src/store/db.go']);
  expect(byPath.get('src/core/lib.rs')?.imports).toEqual(['src/core/helper.rs']);
  expect(byPath.get('src/web/App.java')?.imports).toEqual(['src/web/Util.java']);
  expect(snap.links).toEqual([{ from: 'api', to: 'store', count: 1, busy: false }]);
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

test('correlates project.db failedBuilds so large stable files stay calm while failing files turn watch/trouble', async () => {
  const repo = makeTemp('relay-arch-db-');
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const recent = nowMs - 2 * 86_400_000;

  // 720-line stable file with 0 failures -> must stay calm
  write(repo, 'src/migrator.ts', Array.from({ length: 720 }, (_, i) => `export const line${i} = ${i};`).join('\n'));
  // 640-line file with 3 failed builds -> trouble ("Too much in one file")
  write(repo, 'src/runner.ts', Array.from({ length: 640 }, (_, i) => `export const r${i} = ${i};`).join('\n'));
  // Small file with 2 failed checks -> trouble ("Hard to change safely")
  write(repo, 'src/session.ts', 'export function start(ok: boolean) { if (ok) return 1; return 0; }\n');
  // Small file with 1 repair dispatch -> watch ("Mixed responsibilities")
  write(repo, 'src/helper.ts', 'export const h = 1;\n');

  const dbDir = makeTemp('relay-arch-sqlite-');
  const conn = openProjectDatabase(join(dbDir, 'project.db'));
  conn.db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'M1', 1, ${recent}, ${recent});
    INSERT INTO slices (id, milestone_id, title, position, state, landed_paths_json, created_at, updated_at) VALUES
      ('s1', 'm1', 'Runner', 1, 'completed', '["src/runner.ts"]', ${recent}, ${recent}),
      ('s2', 'm1', 'Session', 2, 'completed', '["src/session.ts"]', ${recent}, ${recent}),
      ('s3', 'm1', 'Helper', 3, 'completed', '["src/helper.ts"]', ${recent}, ${recent});
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES
      ('r1', 's1', 'Run', '[]', 'done', ${recent}, ${recent}),
      ('r2', 's2', 'Run', '[]', 'done', ${recent}, ${recent}),
      ('r3', 's3', 'Run', '[]', 'done', ${recent}, ${recent});
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, attempt, required_repair, outcome, created_at, updated_at) VALUES
      ('d1', 'r1', 'repair', 'agent', 'done', 1, 1, 'failed', ${recent}, ${recent}),
      ('d2', 'r1', 'repair', 'agent', 'done', 2, 1, 'failed', ${recent}, ${recent}),
      ('d3', 'r1', 'review', 'agent', 'done', 1, 1, 'done', ${recent}, ${recent}),
      ('d4', 'r3', 'repair', 'agent', 'done', 1, 1, 'done', ${recent}, ${recent});
    INSERT INTO check_runs (slice_id, command, outcome, failed, created_at) VALUES
      ('s2', 'npm test', 'failed', 1, ${recent}),
      ('s2', 'npm test', 'failed', 2, ${recent});
  `);

  const snap = await scanProjectArchitecture({ repoDir: repo, conn, windowDays: 30, nowMs });
  conn.db.close();

  const byPath = new Map(snap.files.map((f) => [f.path, f]));
  expect(byPath.get('src/migrator.ts')).toMatchObject({ lines: 720, failedBuilds: 0, tone: 'calm', subtitle: '720 lines · Stable' });
  expect(byPath.get('src/runner.ts')).toMatchObject({ failedBuilds: 3, tone: 'trouble', subtitle: '640 lines · 3 failed builds' });
  expect(byPath.get('src/session.ts')).toMatchObject({ failedBuilds: 2, tone: 'trouble' });
  expect(byPath.get('src/helper.ts')).toMatchObject({ failedBuilds: 1, tone: 'watch' });

  expect(snap.healthPct + snap.watchPct + snap.troublePct).toBe(100);
  expect(snap.findings.find((f) => f.path === 'src/migrator.ts')).toBeUndefined();
  expect(snap.findings.find((f) => f.path === 'src/runner.ts')?.label).toBe('Too much in one file');
  expect(snap.findings.find((f) => f.path === 'src/session.ts')?.label).toBe('Hard to change safely');
  expect(snap.findings.find((f) => f.path === 'src/helper.ts')?.label).toBe('Mixed responsibilities');
  expectNoJargon(snap);
});

test('flags outdated Living Docs for migration count drift, missing paths, and stale modified references', async () => {
  const repo = makeTemp('relay-arch-docs-repo-');
  const records = makeTemp('relay-arch-docs-rec-');
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const oldDate = new Date(nowMs - 10 * 86_400_000);

  initRepo(repo);
  write(repo, 'packages/storage/src/migrations/project/001_initial.ts', 'export default "";\n');
  write(repo, 'packages/storage/src/migrations/project/002_next.ts', 'export default "";\n');
  write(repo, 'packages/engine/src/live.ts', 'export const v = 1;\n');
  commitAll(repo, 'initial', '2026-12-20T12:00:00Z');

  const docMigration = write(records, 'docs/storage.md', '---\ntitle: Storage\n---\n\nMigrations cover project 001-001.\n');
  const docMissing = write(records, 'docs/missing.md', '---\ntitle: Missing\n---\n\nSee `packages/engine/src/deleted.ts`.\n');
  const docStale = write(records, 'docs/stale.md', '---\ntitle: Stale\n---\n\nSee `packages/engine/src/live.ts`.\n');
  const docFresh = write(records, 'docs/fresh.md', '---\ntitle: Fresh\n---\n\nSee `packages/engine/src/live.ts`.\n');
  utimesSync(docMigration, oldDate, oldDate);
  utimesSync(docMissing, oldDate, oldDate);
  utimesSync(docStale, oldDate, oldDate);
  const freshDate = new Date(nowMs);
  utimesSync(docFresh, freshDate, freshDate);

  const snap = await scanProjectArchitecture({ repoDir: repo, recordsDir: records, nowMs });

  expect(snap.outdatedDocCount).toBe(3);
  const byPath = new Map(snap.outdatedDocs.map((d) => [d.path, d]));
  expect(byPath.get('docs/storage.md')?.reason).toBe('Lists project migrations up to 001; the code now has 002.');
  expect(byPath.get('docs/missing.md')?.reason).toBe('References 1 file no longer in the code.');
  expect(byPath.get('docs/stale.md')?.reason).toBe('Describes 1 file updated more recently than this doc.');
  expect(byPath.has('docs/fresh.md')).toBe(false);
  expect(snap.findings.filter((f) => f.kind === 'outdated_doc' && f.label === 'Outdated doc')).toHaveLength(3);
  expectNoJargon(snap);
});
