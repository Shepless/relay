import { openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { assemblePrompt, promptAssembler } from '../files/prompt';
import { parseReviewResponse, sanitizePlainEnglish } from './review';
import { architecturePromptExcerpt, ArchitectureService } from './service';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'relay-arch-service-'));
  const repoDir = join(root, 'repo');
  const recordsDir = join(root, 'records');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(recordsDir, { recursive: true });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  const conn = openProjectDatabase(join(root, 'project.db'), () => 1_000);
  cleanups.push(() => { if (conn.db.isOpen) conn.db.close(); });

  writeFiles(repoDir, {
    'packages/web/src/screens/Home.ts': 'export const home = () => "ok";\n',
    'packages/server/src/auth/login.ts': 'export const login = (x: number) => (x > 0 ? x : 0);\n',
  });
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'init');
  const firstCommit = git(repoDir, 'rev-parse', 'HEAD');

  return { root, repoDir, recordsDir, conn, firstCommit };
}

test('sanitizePlainEnglish and parseReviewResponse strip markdown/jargon and cap sentence counts', () => {
  expect(sanitizePlainEnglish('**High cyclomatic complexity** in `runner.ts` causes *high coupling*. Second sentence. Third sentence.', 240, 2))
    .toBe('High branching logic in runner.ts causes tight links. Second sentence.');

  const parsed = parseReviewResponse(
    '```json\n' + JSON.stringify({
      systemSummary: '**Web App** talks to Server. Server saves data. Extra sentence ignored.',
      parts: {
        web: {
          summary: '`Screens` and **previews**',
          overview: 'Shows live pages. Handles clicks. Third sentence dropped.',
          flowSteps: [{ folder: 'screens', name: '**Screens**', summary: 'Main views' }],
        },
        unknown: { summary: 'Ignored', overview: 'Ignored', flowSteps: [] },
      },
      findings: {
        'file:packages/server/src/auth/login.ts': 'Too much **cyclomatic complexity** here. Extra sentence dropped.',
        'file:missing.ts': 'Ignored.',
      },
    }) + '\n```',
    new Set(['web']),
    new Set(['file:packages/server/src/auth/login.ts']),
  );

  expect(parsed).toEqual({
    systemSummary: 'Web App talks to Server. Server saves data.',
    parts: {
      web: {
        summary: 'Screens and previews',
        overview: 'Shows live pages. Handles clicks.',
        flowSteps: [{ order: 1, folder: 'screens/', name: 'Screens', summary: 'Main views' }],
      },
    },
    findings: {
      'file:packages/server/src/auth/login.ts': 'Too much branching logic here.',
    },
  });
});

test('ArchitectureService caches snapshots, builds sparkline history, persists keepAsIs toggles, and debounces scheduleScan', async () => {
  const { repoDir, recordsDir, conn, firstCommit } = makeFixture();
  let tick = 1_000;
  const service = new ArchitectureService({
    conn,
    repoDir,
    recordsDir,
    now: () => (tick += 1_000),
    debounceMs: 20,
  });
  cleanups.push(() => { void service.close(); });

  const initial = await service.get(30);
  expect(initial.hasSnapshot).toBe(false);
  expect(initial.history).toEqual([]);

  const scanned = await service.scan(30);
  expect(scanned.hasSnapshot).toBe(true);
  expect(scanned.commitSha).toBe(firstCommit);
  expect(scanned.fileCount).toBe(2);
  expect(scanned.history).toHaveLength(1);
  expect(scanned.parts.every((p) => Array.isArray(p.flowSteps))).toBe(true);

  const key = 'file:packages/server/src/auth/login.ts';
  await service.keepAsIs({ findingKey: key, keptAsIs: true, note: 'Intentional' });
  const row = conn.prepare('SELECT kept_as_is AS keptAsIs, note FROM architecture_suppressions WHERE finding_key = ?').get(key);
  expect(row).toEqual({ keptAsIs: 1, note: 'Intentional' });

  // Multiple debounced calls coalesce into one background scan.
  const beforeCount = (conn.prepare('SELECT count(*) AS n FROM architecture_snapshots').get() as { n: number }).n;
  service.scheduleScan(30);
  service.scheduleScan(30);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const afterCount = (conn.prepare('SELECT count(*) AS n FROM architecture_snapshots').get() as { n: number }).n;
  expect(afterCount).toBe(beforeCount + 1);
});

test('ArchitectureService runs incremental AI review under an agent lease only on changed parts, tracks checking progress, and skips unchanged commits', async () => {
  const { repoDir, recordsDir, conn, firstCommit } = makeFixture();
  let tick = 10_000;
  let leaseCalls = 0;
  const prompts: string[] = [];
  const checkingStates: boolean[] = [];

  const service = new ArchitectureService({
    conn,
    repoDir,
    recordsDir,
    now: () => (tick += 1_000),
    lease: async (work) => {
      leaseCalls += 1;
      return work({ leaseId: 'lease-1', budget: undefined, waitMs: 0 });
    },
    analyzeRunner: async ({ prompt }) => {
      prompts.push(prompt);
      const view = await service.get(30);
      checkingStates.push(view.checking.active);
      return {
        model: 'claude/sonnet',
        text: JSON.stringify({
          systemSummary: 'Web App shows pages. Host Server handles sign-in.',
          parts: {
            web: {
              summary: 'Screens and live updates',
              overview: 'Web App renders screens in the browser.',
              flowSteps: [{ folder: 'src/screens/', name: 'Screens', summary: 'Main pages' }],
            },
            server: {
              summary: 'Sign-in and accounts',
              overview: 'Host Server checks user sign-in.',
              flowSteps: [{ folder: 'src/auth/', name: 'Sign-In', summary: 'Checks login' }],
            },
          },
          findings: {},
        }),
      };
    },
  });
  cleanups.push(() => { void service.close(); });

  // First analyze scans and reviews both parts.
  const reviewed = await service.analyze(30);
  expect(leaseCalls).toBe(1);
  expect(checkingStates).toEqual([true]);
  expect(reviewed.checking.active).toBe(false);
  expect(reviewed.checking.done).toBe(reviewed.checking.total);
  expect(reviewed.reviewCommitId).toBe(firstCommit);
  expect(reviewed.systemSummary).toBe('Web App shows pages. Host Server handles sign-in.');
  expect(reviewed.changedFilesSinceReview).toBe(0);
  expect(prompts[0]).toContain('id="web"');
  expect(prompts[0]).toContain('id="server"');

  // Calling analyze again with nothing changed skips AI entirely.
  await service.analyze(30);
  expect(leaseCalls).toBe(1);
  expect(prompts).toHaveLength(1);

  // Commit a change touching only packages/server/.
  writeFiles(repoDir, {
    'packages/server/src/auth/login.ts': 'export const login = (x: number) => (x > 1 ? x : 1);\n',
  });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'touch server');
  const secondCommit = git(repoDir, 'rev-parse', 'HEAD');

  const afterRescan = await service.scan(30);
  expect(afterRescan.commitSha).toBe(secondCommit);
  expect(afterRescan.reviewCommitId).toBe(firstCommit);
  expect(afterRescan.changedFilesSinceReview).toBe(1);
  expect(afterRescan.changedPathsSinceReview).toEqual(['packages/server/src/auth/login.ts']);

  // Incremental analyze sends ONLY server (not web).
  const incremental = await service.analyze(30);
  expect(leaseCalls).toBe(2);
  expect(incremental.reviewCommitId).toBe(secondCommit);
  expect(incremental.changedFilesSinceReview).toBe(0);
  expect(prompts[1]).toContain('id="server"');
  expect(prompts[1]).not.toContain('id="web"');
  // Prior web summary is preserved.
  expect(incremental.parts.find((p) => p.id === 'web')?.summary).toBe('Screens and live updates');
});

test('ArchitectureService does not advance reviewCommitId when AI review fails or returns invalid JSON', async () => {
  const { repoDir, recordsDir, conn, firstCommit } = makeFixture();
  const service = new ArchitectureService({
    conn,
    repoDir,
    recordsDir,
    analyzeRunner: async () => ({ model: 'claude/sonnet', text: 'not json at all' }),
  });
  cleanups.push(() => { void service.close(); });

  await service.scan(30);
  await expect(service.analyze(30)).rejects.toThrow('invalid JSON');
  const after = await service.get(30);
  expect(after.reviewCommitId).toBeNull();
  expect(after.commitSha).toBe(firstCommit);
  expect(after.checking.active).toBe(false);
  expect(after.checking.error).toContain('invalid JSON');
});

test('promptAssembler appends a compact, cache-stable # Project architecture excerpt after rules/docs and before # Task', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  const service = new ArchitectureService({
    conn,
    repoDir,
    recordsDir,
    analyzeRunner: async () => ({
      model: 'claude/sonnet',
      text: JSON.stringify({
        systemSummary: 'Web App shows pages. Host Server handles sign-in.',
        parts: { web: { summary: 'Screens and previews', overview: 'UI screens.', flowSteps: [] } },
        findings: {},
      }),
    }),
  });
  cleanups.push(() => { void service.close(); });

  // Without a snapshot, no # Project architecture section is added.
  const emptyExcerpt = architecturePromptExcerpt(conn);
  expect(emptyExcerpt).toBe('');
  const withoutSnap = assemblePrompt({
    instructions: 'Role',
    globalRules: 'G',
    projectRules: 'P',
    docs: [],
    recordsDir,
    architecture: emptyExcerpt,
    task: 'Do work',
  });
  expect(withoutSnap.text).not.toContain('# Project architecture');

  await service.analyze(30);
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at)
    VALUES ('worker-1', 'Coder', 'claude', 'opus', 'open', 1, 1)`);

  const assemble = promptAssembler(conn, {
    recordsDir,
    globalRules: async () => 'Global rule',
    projectRules: async () => 'Project rule',
  });

  const p1 = await assemble({ sessionId: 'worker-1', instructions: 'Build carefully.', task: 'Task A' });
  const p2 = await assemble({ sessionId: 'worker-1', instructions: 'Build carefully.', task: 'Task B' });
  const order = ['# Rules for every project', '# Rules for this project', '# Project architecture', '# Task'].map((h) => p1.indexOf(h));
  expect(order.every((idx, i) => idx >= 0 && (i === 0 || idx > (order[i - 1] ?? -1)))).toBe(true);
  expect(p1).toContain('Web App shows pages. Host Server handles sign-in.');
  expect(p1).toContain('Screens and previews');
  // Prefix before # Task is byte-identical across tasks (prompt cache preserved).
  expect(p1.slice(0, p1.indexOf('# Task'))).toBe(p2.slice(0, p2.indexOf('# Task')));
});
