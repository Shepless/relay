import {
  architectSnapshots, cleanReply, dispatchPending, DRAWN_MAP, knownWindow, NO_QUALITY, readerReply, synthesisReply, webRoles,
} from '../pipeline/assembled.fixture';
import { randomUUID } from 'node:crypto';
import { seedPrimaryLead } from '../views/fixture';
import { EventDispatcher } from '../events/dispatcher';
import { auditTargets, listeners } from '../events/listeners';
import { BlobStore, DomainEventsStore, openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';;
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { CAPTURED, mockRunner } from '../acp/fixture';
import { copyEmptyGitRepo, testWorktrees } from '../git/fixture';
import { LeaseError } from '../pipeline/containment';
import { addSlice, scriptedAdapters, testProject, testRunner, workflow } from '../pipeline/fixture';
import { ChatReads } from '../views/chat-reads';
import { assemblePrompt, promptAssembler } from '../files/prompt';
import { ReminderEngine } from '../pipeline/reminders';
import { assembleLeadTools } from '../tools/lead-tools';
import { HostBridge } from '../tools/preview';
import { ToolServer } from '../tools/server';
import { summarizeArchitectureHealth } from './health-summary';
import { parseReviewResponse, sanitizePlainEnglish } from './review';
import { SCANNER_VERSION, type ArchitectureScanSnapshot } from './scanner';
import { latestSnapshotRow, parseStoredSnapshot, readSuppressions, saveSnapshotRow } from './store';
import { architectureHandlers, ArchitectureService } from './service';

// These waits span real git processes and scans, which a loaded check host slows well past Vitest's 1 s wait and 5 s test
// limits. A passing run returns as soon as its condition holds, so the headroom costs nothing.
vi.setConfig({ testTimeout: 30_000 });
const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000 });

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

function nextChange(conn: ReturnType<typeof testProject>, expected: 'architecture_snapshots' | 'agent_mail'): Promise<void> {
  return new Promise((resolve) => {
    const off = conn.onChange(({ table }) => {
      if (table !== expected) return;
      off();
      resolve();
    });
    cleanups.push(off);
  });
}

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

/** How a Reader's prompt names a file of the web part. */
const OF_WEB = '=== file "packages/web/';

/** What a Deep audit needs that a Fast review does not: saved answers, a checkout of its own, and a sized model. */
function deepDeps({ root, repoDir, conn }: { root: string; repoDir: string; conn: ReturnType<typeof testProject> }) {
  knownWindow(conn);
  return { blobs: new BlobStore(join(root, 'blobs')), worktrees: testWorktrees(conn, root, repoDir), snapshots: architectSnapshots };
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'relay-arch-service-'));
  const repoDir = join(root, 'repo');
  const recordsDir = join(root, 'records');
  copyEmptyGitRepo(repoDir);
  mkdirSync(recordsDir, { recursive: true });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  const conn = testProject(join(root, 'project.db'));
  conn.db.exec('UPDATE project_settings SET architecture_enabled = 1 WHERE id = 1');
  cleanups.push(() => { if (conn.db.isOpen) conn.db.close(); });

  writeFiles(repoDir, {
    'packages/web/src/screens/Home.ts': 'export const home = () => "ok";\n',
    'packages/server/src/auth/login.ts': 'export const login = (x: number) => (x > 0 ? x : 0);\n',
  });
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
        },
        unknown: { summary: 'Ignored', overview: 'Ignored' },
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

  const key = 'file:packages/server/src/auth/login.ts';
  await service.keepAsIs({ findingKey: key, keptAsIs: true, note: 'Intentional' });
  const row = conn.prepare('SELECT kept_as_is AS keptAsIs, note FROM architecture_suppressions WHERE finding_key = ?').get(key);
  expect(row).toEqual({ keptAsIs: 1, note: 'Intentional' });

  // Multiple debounced calls coalesce into one background scan.
  const beforeCount = (conn.prepare('SELECT count(*) AS n FROM architecture_snapshots').get() as { n: number }).n;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  cleanups.push(() => vi.useRealTimers());
  const saved = nextChange(conn, 'architecture_snapshots');
  service.scheduleScan(30);
  service.scheduleScan(30);
  vi.advanceTimersByTime(20);
  await saved;
  const afterCount = (conn.prepare('SELECT count(*) AS n FROM architecture_snapshots').get() as { n: number }).n;
  expect(afterCount).toBe(beforeCount + 1);
});

test('ArchitectureService runs incremental AI review under an agent lease only on changed parts, tracks checking progress, and skips unchanged commits and an unchanged map', async () => {
  const { repoDir, recordsDir, conn, firstCommit } = makeFixture();
  let tick = 10_000;
  let leaseCalls = 0;
  const prompts: string[] = [];
  const checkingStates: boolean[] = [];
  const chat = leadChat(conn);

  const service = new ArchitectureService({
    conn,
    repoDir,
    recordsDir,
    now: () => (tick += 1_000),
    lease: async (work) => {
      leaseCalls += 1;
      return work({ leaseId: 'lease-1', budget: undefined, waitMs: 0 });
    },
    analyzeRunner: async ({ pass, prompt }) => {
      prompts.push(prompt);
      const view = await service.get(30);
      checkingStates.push(view.checking.active);
      if (pass === 'quality') return { model: 'claude/sonnet', text: NO_QUALITY };
      return {
        model: 'claude/sonnet',
        text: JSON.stringify({
          systemSummary: 'Web App shows pages. Host Server handles sign-in.', roles: webRoles,
          parts: {
            'packages/web': {
              summary: 'Screens and live updates',
              overview: 'Web App renders screens in the browser.',
            },
            'packages/server': {
              summary: 'Sign-in and accounts',
              overview: 'Host Server checks user sign-in.',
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
  expect(checkingStates).toEqual([true, true]);
  expect(reviewed.checking.active).toBe(false);
  expect(reviewed.checking.done).toBe(reviewed.checking.total);
  expect(reviewed.reviewCommitId).toBe(firstCommit);
  expect(reviewed.systemSummary).toBe('Web App shows pages. Host Server handles sign-in.');
  expect(reviewed.changedFilesSinceReview).toBe(0);
  expect(prompts[0]).toContain('id="packages/web"');
  expect(prompts[0]).toContain('id="packages/server"');

  // Calling analyze again with nothing changed skips AI entirely.
  const auditEvents = () => conn.db.prepare("SELECT count(*) AS n FROM domain_events WHERE kind = 'architecture.audit_ready'").get();
  expect(auditEvents()).toEqual({ n: 1 });
  const reportsBefore = chat.reports().length;
  // The review starts at the first tick it reads; the primary Lead's running card takes the next.
  const startedAt = tick + 1_000;
  const retry = service.analyze(30);
  expect((await service.get(7)).checking).toMatchObject({
    active: true, startedAt, files: [], steps: [], done: 0, total: 0, progressPct: 0,
  });
  await retry;
  expect(leaseCalls).toBe(1);
  expect(prompts).toHaveLength(2);
  // The primary Lead keeps the card and a readable history report, but gets no Lead receipt and no wake.
  expect(chat.cards().at(-1)).toMatchObject({ state: 'completed', skipped: true });
  expect(chat.reports()).toHaveLength(reportsBefore + 1);
  expect(auditEvents()).toEqual({ n: 1 });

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

  // Parts and links are unchanged, so only the quality review runs.
  const incremental = await service.analyze(30);
  expect(leaseCalls).toBe(2);
  expect(incremental.reviewCommitId).toBe(secondCommit);
  expect(incremental.changedFilesSinceReview).toBe(0);
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain('Changed since the last review: packages/server/src/auth/login.ts');
  expect(prompts[2]).not.toContain('id="packages/server"');
  // Prior web summary is preserved.
  expect(incremental.parts.find((p) => p.id === 'packages/web')?.summary).toBe('Screens and live updates');

  // A later redraw still rewrites the server's note, because its code changed after the map was last drawn.
  writeFiles(repoDir, { 'packages/tools/src/pack.ts': 'export const pack = 1;\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'add tools');
  await service.scan(30);
  await service.analyze(30);
  expect(prompts).toHaveLength(5);
  expect(prompts[3]).toContain('id="packages/tools"');
  expect(prompts[3]).toContain('id="packages/server"');
  expect(prompts[3]).not.toContain('id="packages/web"');
  expect(prompts[4]).toContain('Changed since the last review: packages/tools/src/pack.ts');
});

test('a Deep audit does not redraw an unchanged map that holds no journeys', async () => {
  const fixture = makeFixture();
  const { repoDir, conn } = fixture;
  let passes: string[] = [];
  let tick = 1_000;
  const service = new ArchitectureService({
    conn, repoDir, now: () => (tick += 1_000), ...deepDeps(fixture),
    analyzeRunner: async (request) => {
      passes.push(request.pass);
      return { model: null, text: cleanReply(request) };
    },
  });
  cleanups.push(() => { void service.close(); });

  await service.scan(30);
  await service.analyze(30);
  writeFiles(repoDir, { 'packages/web/src/screens/Home.ts': 'export const home = () => "next";\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'next');
  await service.scan(30);
  passes = [];
  await service.analyze(30, 'deep');
  expect(passes).not.toHaveLength(0);
  expect(passes).not.toContain('map');
});

async function completeSlice(conn: ReturnType<typeof testProject>) {
  addSlice(conn, 's1');
  const runner = testRunner(conn, scriptedAdapters().adapters);
  runner.start('s1', workflow('docs'));
  expect(await runner.run('s1')).toMatchObject({ status: 'done' });
}

async function dispatchMerge(conn: ReturnType<typeof testProject>, blobs: BlobStore, service: ArchitectureService) {
  const routes = listeners(conn, blobs, service);
  const targets = auditTargets(conn, 'after_merge');
  if (!targets.length) {
    await service.scan();
    return;
  }
  const store = new DomainEventsStore(conn, blobs);
  conn.transaction(() => store.record({
    kind: 'milestone.landed', subject: 'm1', occurrence: randomUUID(),
    occurredAt: 1, schemaVersion: 1, payload: { target: 'main' },
  }, targets));
  const route = new Map([['audit:after_merge' as const, routes.get('audit:after_merge')!]]);
  await dispatchPending(conn, blobs, route);
  // A merge landing while the last audit closes out is deferred as busy; the live dispatcher retries it later, so make it due now.
  await eventually(async () => {
    conn.prepare("UPDATE event_deliveries SET due_at = 0 WHERE listener = 'audit:after_merge' AND state = 'pending'").run();
    await dispatchPending(conn, blobs, route);
    expect(conn.prepare("SELECT count(*) AS n FROM event_deliveries WHERE listener = 'audit:after_merge' AND state = 'pending'").get()).toEqual({ n: 0 });
  });
}

test('a committed merge schedules a scan without losing an in-flight review', async () => {
  const fixture = makeFixture();
  const { repoDir, conn, firstCommit } = fixture;
  const deps = deepDeps(fixture);
  const events = new DomainEventsStore(conn, deps.blobs);
  let paid = 0;
  let tick = 1000;
  const service = new ArchitectureService({
    conn, repoDir, ...deps, now: () => ++tick, debounceMs: 10,
    analyzeRunner: async ({ pass, prompt, depth }) => {
      if (depth === 'deep') {
        paid++;
        return { model: null, text: cleanReply({ pass, prompt }) };
      }
      if (pass === 'quality') return { model: 'claude/sonnet', text: NO_QUALITY };
      writeFiles(repoDir, { 'packages/server/src/new.ts': 'export const added = true;' });
      git(repoDir, 'add', '.');
      git(repoDir, 'commit', '-m', 'merged slice');
      conn.transaction(() => events.record({ kind: 'pr.merged', subject: '5', occurrence: 'merge',
        occurredAt: tick, schemaVersion: 1, payload: { target: 'main' } }, []));
      vi.advanceTimersByTime(10);
      expect((await service.get()).commitSha).toBe(firstCommit);
      const saved = nextChange(conn, 'architecture_snapshots');
      await completeSlice(conn);
      vi.advanceTimersByTime(10);
      await saved;
      return { model: 'claude/sonnet', text: JSON.stringify({ systemSummary: 'Shows pages and checks logins.', roles: webRoles, parts: { 'packages/web': { summary: 'Pages' } } }) };
    },
  });
  const routes = listeners(conn, deps.blobs, service);
  service.start();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const result = await service.analyze();
    expect(result.commitSha).toBe(git(repoDir, 'rev-parse', 'HEAD'));
    expect(result.fileCount).toBe(3);
    expect(result.reviewCommitId).toBe(firstCommit);
    expect(result.changedPathsSinceReview).toEqual(['packages/server/src/new.ts']);
    expect((await service.scan()).reviewCommitId).toBe(firstCommit);
    const receipts = () => conn.prepare("SELECT state FROM event_deliveries WHERE listener = 'audit:after_merge'").all();
    expect(receipts()).toEqual([{ state: 'pending' }]);
    expect(paid).toBe(0);
    const dispatcher = new EventDispatcher(conn, deps.blobs, routes);
    dispatcher.start();
    await vi.advanceTimersByTimeAsync(1);
    await dispatcher.drain();
    expect(receipts()).toEqual([{ state: 'delivered' }]);
    expect((await service.analyze()).review?.depth).toBe('deep');
    expect(paid).toBeGreaterThan(0);
  } finally {
    vi.useRealTimers();
    await service.close();
  }
});

const HOME = 'packages/web/src/screens/Home.ts';
const LOGIN = 'packages/server/src/auth/login.ts';
const homeClaim = {
  kind: 'fragile', path: HOME, quote: 'export const home = () => "ok";', quoteLine: 1, why: 'Breaks easily.', costToOwner: 'Bugs.', simplerAlternative: 'Simplify it.',
};

/** A project already reviewed once, with one open finding on HOME and one on LOGIN; `reply` answers later quality passes. */
async function reviewedProject(
  reply: (prompt: string) => Promise<string>, reads: (prompt: string) => string[] = () => [], verdict = 'still_present',
) {
  const fixture = makeFixture();
  const { repoDir, conn } = fixture;
  const claim = (path: string, quote: string) => ({
    kind: 'fragile', path, quote, quoteLine: 1, why: 'Breaks easily.', costToOwner: 'Bugs.', simplerAlternative: 'Simplify it.',
  });
  const firstReply = JSON.stringify({ approaches: [], findings: [
    claim(HOME, 'export const home = () => "ok";'), claim(LOGIN, 'export const login = (x: number) => (x > 0 ? x : 0);'),
  ] });
  const prompts: string[] = [];
  const clock = { now: 1_000 };
  const deps = deepDeps(fixture);
  const service = new ArchitectureService({
    conn, repoDir, now: () => ++clock.now, debounceMs: 0, ...deps,
    analyzeRunner: async ({ pass, prompt }) => {
      if (pass === 'map') return { model: null, text: DRAWN_MAP };
      prompts.push(prompt);
      if (pass === 'synthesis') return { model: null, text: synthesisReply(prompt) };
      const text = prompts.length > 1 ? await reply(prompt) : firstReply;
      return { model: null, text: pass === 'reader' ? readerReply(prompt, text, verdict) : text, reads: reads(prompt) };
    },
  });
  cleanups.push(() => { void service.close(); });
  await service.analyze();
  const merge = async (files: Record<string, string>): Promise<void> => {
    writeFiles(repoDir, files);
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-m', 'merge');
    await dispatchMerge(conn, deps.blobs, service);
  };
  const statuses = async () => (await service.get()).findings.map((f) => [f.path, f.status]).sort();
  /** Runs `meanwhile` while the next Deep audit is being planned, before its checkout is made. */
  const whilePlanning = (meanwhile: () => Promise<unknown>): void => {
    const { worktrees } = deps;
    const create = worktrees.createReplay.bind(worktrees);
    vi.spyOn(worktrees, 'createReplay').mockImplementationOnce(async (...args) => {
      await meanwhile();
      return create(...args);
    });
  };
  return { service, conn, repoDir, prompts, clock, merge, statuses, whilePlanning, ...deps };
}

test('merges start at most one deep AI refresh a day, only while the toggle is on, and a scan re-checks quotes for free', async () => {
  const { service, prompts, clock, merge, statuses } = await reviewedProject(async () => NO_QUALITY, () => [], 'resolved');

  await service.setAutoRefresh(false);
  await merge({ [LOGIN]: 'export const login = 1;\n' });
  // The changed quote is marked at once, without asking the AI.
  expect(await statuses()).toEqual([[LOGIN, 'may_be_fixed'], [HOME, 'open']]);
  expect(await service.get()).toMatchObject({ autoRefresh: false, lastAutoRefreshAt: null });
  expect(prompts).toHaveLength(1);

  await service.setAutoRefresh(true);
  await merge({ [LOGIN]: 'export const login = 2;\n', 'docs/notes.md': 'Notes\n' });
  await eventually(async () => expect((await service.get()).changedFilesSinceReview).toBe(0));
  const refreshed = await service.get();
  expect(refreshed.lastAutoRefreshAt).toBeGreaterThan(1_000);
  // One Reader per part, each given only its own files and their earlier findings, then the design check and synthesis.
  expect(refreshed.review?.depth).toBe('deep');
  const passes = prompts.slice(1);
  expect(passes).toHaveLength(4);
  const loginPass = passes.find((prompt) => prompt.includes('=== file "packages/server/'))!;
  expect(loginPass).toContain(`path="${LOGIN}"`);
  expect(loginPass).not.toContain(`path="${HOME}"`);
  // Only the finding whose code is gone is retired; the other stays until a Reader shows it fixed.
  expect(refreshed.findings.map(({ path }) => path)).toEqual([HOME]);
  expect(refreshed.review?.deepAudit).toMatchObject({ state: 'complete', files: 2, covered: 2, chunks: 2, completedChunks: 2 });

  clock.now += 60_000;
  await merge({ [LOGIN]: 'export const login = 3;\n' });
  expect((await service.get()).lastAutoRefreshAt).toBe(refreshed.lastAutoRefreshAt);
  expect(prompts).toHaveLength(5);
});

test.each(['setAutoRefresh', 'setEnabled'] as const)('%s(false) while the daily audit is being planned stops it', async (turnOff) => {
  const { service, prompts, merge, whilePlanning, worktrees } = await reviewedProject(async () => NO_QUALITY);
  whilePlanning(() => service[turnOff](false));
  const removed = vi.spyOn(worktrees, 'remove');
  await merge({ [HOME]: 'export const home = () => "ok";\n// touched\n' });
  await eventually(() => expect(removed).toHaveBeenCalled());
  // A second plan takes far longer than the refresh needs to act on the first.
  expect(await service.planDeep()).toMatchObject({ state: 'ready' });
  expect(prompts).toHaveLength(1);
  const view = await service.get();
  expect(view.lastAutoRefreshAt).toBeNull();
  expect(view.checking.active).toBe(false);
});

test('between daily audits, a merge touching a flagged finding starts one scoped Fast re-check per 15 minutes', async () => {
  const audit = JSON.stringify({ approaches: [], findings: [homeClaim], structure: [] });
  const { service, conn, prompts, clock, merge } = await reviewedProject(async () => audit);
  const chat = leadChat(conn);
  await merge({ [LOGIN]: 'export const login = 1;\n' });
  await eventually(async () => expect((await service.get()).changedFilesSinceReview).toBe(0));
  const { lastAutoRefreshAt } = await service.get();
  expect(prompts).toHaveLength(5);

  await merge({ [HOME]: 'export const home = () => "ok";\n// touched\n' });
  await eventually(async () => expect((await service.get()).changedFilesSinceReview).toBe(0));
  expect(prompts).toHaveLength(6);
  expect(prompts[5]).toContain('This is an incremental review');
  expect((await service.get()).lastAutoRefreshAt).toBe(lastAutoRefreshAt);

  clock.now += 60_000;
  await merge({ [HOME]: 'export const home = () => "ok";\n// again\n' });
  await service.get();
  expect(prompts).toHaveLength(6);
  // Automatic reviews have no watcher cards. Each real review has a single Lead result.
  expect(chat.cards()).toEqual([]);
  expect(conn.prepare("SELECT count(*) AS n FROM domain_events WHERE kind = 'architecture.audit_ready'").get()).toEqual({ n: 3 });
});

test('a merge whose Deep audit cannot be planned saves why, cools Deep down for a day and still re-checks a flagged edit Fast', async () => {
  const audit = JSON.stringify({ approaches: [], findings: [homeClaim], structure: [] });
  const { service, conn, prompts, clock, merge, worktrees } = await reviewedProject(async () => audit);
  await merge({ [LOGIN]: 'export const login = 1;\n' });
  await eventually(async () => expect((await service.get()).changedFilesSinceReview).toBe(0));
  const { lastAutoRefreshAt } = await service.get();
  expect(prompts).toHaveLength(5);

  // A day on, the Deep audit is due again, but the Reader's window is now too small to plan it.
  clock.now += 86_400_000;
  knownWindow(conn, 'claude', 'opus', 1);
  await merge({ [HOME]: 'export const home = () => "ok";\n// touched\n' });
  await eventually(async () => expect((await service.get()).changedFilesSinceReview).toBe(0));
  const skipped = await service.get();
  expect(skipped.deepPlan).toMatchObject({ state: 'blocked', reason: expect.stringMatching(/^No automatic Deep audit: /) });
  expect(skipped.lastAutoRefreshAt).toBe(lastAutoRefreshAt);
  expect(prompts).toHaveLength(6);
  expect(prompts[5]).toContain('This is an incremental review');

  // Within the cooldown, a further merge neither plans Deep again nor repeats the Fast re-check.
  const replays = vi.spyOn(worktrees, 'createReplay');
  clock.now += 60_000;
  await merge({ [HOME]: 'export const home = () => "ok";\n// again\n' });
  await service.get();
  expect(replays).not.toHaveBeenCalled();
  expect(prompts).toHaveLength(6);
});

test('a chosen schedule starts the Deep audit on its clock or event, never on a merge, and skips for free when no source changed', async () => {
  const { service, prompts, clock, merge, conn, blobs } = await reviewedProject(async () => NO_QUALITY, () => [], 'resolved');
  const DAY = 86_400_000;
  const lastAt = async () => (await service.get()).lastAutoRefreshAt;
  /** A due run, retried while the last audit may still be closing out (which defers it to the next tick). */
  const runDue = async () => {
    const before = await lastAt();
    // Each try settles once the run it started ends.
    await eventually(async () => { await service.runDueSchedule(); expect(await lastAt()).not.toBe(before); });
  };
  await service.setSchedule({ mode: 'daily', hour: 3, minute: 0 });
  expect(await service.get()).toMatchObject({ schedule: { mode: 'daily', hour: 3, minute: 0 }, nextRunAt: expect.any(Number), autoRefresh: true });
  await merge({ [LOGIN]: 'export const login = 1;\n' });
  expect(prompts).toHaveLength(1);

  clock.now += DAY;
  await runDue();
  expect((await service.get()).review?.depth).toBe('deep');
  const ran = prompts.length;
  expect(ran).toBeGreaterThan(1);

  // A commit touching only docs moves HEAD, yet the due audit spends nothing.
  await merge({ 'docs/notes.md': 'Notes\n' });
  clock.now += DAY;
  await runDue();
  expect(prompts).toHaveLength(ran);

  await service.setSchedule({ mode: 'weekly', dayOfWeek: 1, hour: 6, minute: 0 });
  await merge({ [LOGIN]: 'export const login = 2;\n' });
  expect(prompts).toHaveLength(ran);
  clock.now += 7 * DAY;
  await runDue();
  expect(prompts.length).toBeGreaterThan(ran);

  await service.setSchedule({ mode: 'event', event: 'milestone_completed' });
  await merge({ [LOGIN]: 'export const login = 3;\n' });
  const routes = listeners(conn, blobs, service);
  expect(routes.get('audit:release_shipped')!.revision('architecture')).toBeNull();
  const audits = () => conn.prepare("SELECT count(*) AS n FROM domain_events WHERE kind = 'architecture.audit_ready'").get()!.n;
  const before = Number(audits());
  await completeSlice(conn);
  const receipts = () => conn.prepare("SELECT state FROM event_deliveries WHERE listener = 'audit:milestone_completed'").all();
  expect(receipts()).toEqual([{ state: 'pending' }]);
  await dispatchPending(conn, blobs, routes);
  expect(receipts()).toEqual([{ state: 'delivered' }]);
  expect((await service.analyze()).review?.depth).toBe('deep');
  expect(audits()).toBe(before + 1);

  await service.setSchedule({ mode: 'manual' });
  expect(await service.get()).toMatchObject({ autoRefresh: false, nextRunAt: null });
});

test('a deferred audit survives lost acceptance, admits once and skips only covered changes', async () => {
  const fixture = makeFixture();
  const { conn, root, repoDir } = fixture;
  const deps = deepDeps(fixture);
  const first = new ArchitectureService({ conn, repoDir, ...deps, now: () => 1 });
  await first.setSchedule({ mode: 'event', event: 'release_shipped' });
  const listener = 'audit:release_shipped';
  const destination = 'architecture';
  const fact = { kind: 'release.shipped', subject: 'release', occurrence: 'ship', occurredAt: 1, schemaVersion: 1, payload: {} } as const;
  const store = new DomainEventsStore(conn, deps.blobs);
  const target = { listener, destination, configRevision: 1 } as const;
  const eventId = conn.transaction(() => store.record(fact, [target]));
  const subscription = first.auditSubscription('release_shipped');
  const context = { destination, fact, eventId, signal: new AbortController().signal };
  const claim = conn.transaction(() => store.claim(store.due(listener, 1)[0]!, 1, subscription.revision(destination)))!;
  const accept = await subscription.prepare(context);
  if (typeof accept !== 'function') throw new Error('Expected an audit plan');
  expect(() => conn.transaction(() => store.settle(claim, claim.dueAt, accept()))).toThrow('Stale delivery claim');
  await Promise.resolve();
  expect(storedReviews(conn)).toEqual([]);
  expect(first.railState()).toBeNull();
  expect((await first.get()).lastAutoRefreshAt).toBeNull();
  await first.close();
  conn.db.close();

  const live = openProjectDatabase(join(root, 'project.db'));
  cleanups.push(() => live.db.close());
  const paid = runnerEntry();
  const resume = runnerEntry();
  const service = new ArchitectureService({
    conn: live, repoDir, ...deps, worktrees: testWorktrees(live, root, repoDir),
    analyzeRunner: async request => {
      paid.entered();
      await resume.started;
      return { model: null, text: cleanReply(request) };
    },
  });
  const routes = listeners(live, deps.blobs, service);
  const dispatcher = new EventDispatcher(live, deps.blobs, routes);
  vi.useFakeTimers({ now: claim.dueAt });
  cleanups.push(() => vi.useRealTimers());
  dispatcher.start();
  await vi.advanceTimersByTimeAsync(5000);
  await paid.started;
  const runId = service.railState()!.runId;
  expect(live.prepare('SELECT state FROM event_deliveries WHERE event_id = ?').get(eventId)).toEqual({ state: 'delivered' });
  expect(live.prepare('SELECT work_key FROM lead_background WHERE started_at = (SELECT architecture_last_auto_refresh_at FROM project_settings)').all())
    .toEqual([{ work_key: runId }]);
  const audit = routes.get(listener)!;
  const restarted = new DomainEventsStore(live, deps.blobs);
  const record = (subject: string, configRevision: number = target.configRevision) => live.transaction(() =>
    restarted.record({ ...fact, subject, occurredAt: Date.now() }, [{ ...target, configRevision }]));
  const receipt = (id: string) => live.prepare('SELECT state, attempts FROM event_deliveries WHERE event_id = ?').get(id);
  const second = record('second');
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(receipt(second)).toEqual({ state: 'pending', attempts: 0 });
  const done = service.analyze();
  resume.entered();
  await done;
  const stamp = (await service.get()).lastAutoRefreshAt;
  await vi.advanceTimersByTimeAsync(restarted.due(listener, Number.MAX_SAFE_INTEGER)[0]!.dueAt - Date.now());
  await dispatcher.drain();
  expect(receipt(second)).toEqual({ state: 'skipped', attempts: 1 });
  expect((await service.get()).lastAutoRefreshAt).toBe(stamp);
  expect(live.prepare("SELECT subject FROM domain_events WHERE kind = 'architecture.audit_ready'").all()).toEqual([{ subject: runId }]);

  const stale = record('before disable');
  await service.setEnabled(false);
  expect(audit.revision(destination)).toBeNull();
  await service.setEnabled(true);
  const revision = audit.revision(destination)!;
  expect(revision).toBeGreaterThan(target.configRevision);
  await service.setEnabled(true);
  expect(audit.revision(destination)).toBe(revision);
  writeFiles(repoDir, { [LOGIN]: 'export const login = 5;\n' });
  git(repoDir, 'commit', '-am', 'change login');
  await vi.advanceTimersByTimeAsync(1);
  const fresh = record('after enable', revision);
  const next = new EventDispatcher(live, deps.blobs, routes);
  next.start();
  await vi.advanceTimersByTimeAsync(1);
  await next.drain();
  expect(receipt(stale)).toEqual({ state: 'skipped', attempts: 0 });
  expect(receipt(fresh)).toEqual({ state: 'delivered', attempts: 1 });
  await service.analyze();
  expect(live.prepare("SELECT subject FROM domain_events WHERE kind = 'architecture.audit_ready'").all()).toHaveLength(2);
  const daily = await service.setSchedule({ mode: 'daily', hour: 3, minute: 0 });
  await service.setEnabled(false);
  vi.setSystemTime(daily.nextRunAt! + 1);
  expect((await service.setEnabled(true)).nextRunAt).toBe(daily.nextRunAt);
  vi.useRealTimers();
  await service.setSchedule({ mode: 'event', event: 'milestone_completed' });
  expect(routes.get('audit:milestone_completed')!.revision(destination)).toBeTypeOf('number');
  expect(await audit.prepare(context)).toBe('skipped');
  await service.close();
});

test('a Fast update after an audit keeps untouched findings, and keeps a later merge\'s "may be fixed" marks', async () => {
  let release!: (reply: string) => void;
  const held = new Promise<string>((resolve) => { release = resolve; });
  const audit = JSON.stringify({ approaches: [], findings: [homeClaim], structure: [] });
  const { service, prompts, merge, statuses } = await reviewedProject(async (prompt) => (prompt.includes('Code Reader') || prompt.includes('deep audit') ? audit : held));
  await service.setAutoRefresh(false);
  expect((await service.analyze(undefined, 'deep')).review).toMatchObject({ depth: 'deep' });
  await merge({ [LOGIN]: 'export const login = 1;\n' });
  const fast = service.analyze();
  await eventually(() => expect(prompts).toHaveLength(6));
  expect(prompts[5]).toContain('This is an incremental review');
  await merge({ [HOME]: 'export const home = 1;\n' });

  release(NO_QUALITY);
  expect((await fast).review).toMatchObject({ depth: 'fast' });
  expect(await statuses()).toEqual([[HOME, 'may_be_fixed']]);
  expect((await service.get()).history.at(-1)?.findingCount).toBe(0);
});

test('each depth runs on its own model, and coverage counts the unique scanned files the AI read', async () => {
  const fixture = makeFixture();
  const { repoDir, conn } = fixture;
  const depths: string[] = [];
  const service = new ArchitectureService({
    conn, repoDir, ...deepDeps(fixture),
    analyzeRunner: async (request) => {
      depths.push(`${request.pass}:${request.depth}`);
      return { model: null, reads: [HOME, join(repoDir, HOME), 'README.md', '../outside.ts'], text: cleanReply(request) };
    },
  });
  cleanups.push(() => { void service.close(); });
  expect((await service.analyze()).review).toMatchObject({ depth: 'fast', filesRead: 1 });
  // Nothing changed, but a Fast review is not an audit, so asking for one still runs it.
  expect((await service.analyze(undefined, 'deep')).review).toMatchObject({ depth: 'deep', filesRead: 2 });
  expect(depths).toEqual(['map:fast', 'quality:fast', 'reader:deep', 'reader:deep', 'quality:deep', 'synthesis:deep']);
});

test('a failed daily refresh is retried once after a short wait, then waits out the day', async () => {
  const { service, prompts, clock, merge } = await reviewedProject(async () => 'not JSON');
  const failedRun = () => eventually(async () => expect((await service.get()).checking).toMatchObject({ active: false, error: expect.any(String) }));
  // Both of the audit's passes fail, so the run does.
  await merge({ [LOGIN]: 'export const login = 1;\n' });
  await eventually(() => expect(prompts).toHaveLength(3));
  await failedRun();
  await merge({ [LOGIN]: 'export const login = 2;\n' });
  await service.get();
  expect(prompts).toHaveLength(3);

  clock.now += 16 * 60_000;
  await merge({ [LOGIN]: 'export const login = 3;\n' });
  await eventually(() => expect(prompts).toHaveLength(5));
  await failedRun();
  clock.now += 16 * 60_000;
  await merge({ [LOGIN]: 'export const login = 4;\n' });
  await service.get();
  expect(prompts).toHaveLength(5);
});

test('audit results outlive several Fast updates, even when the audit found little', async () => {
  const { service, prompts, merge, statuses } = await reviewedProject(async (prompt) => (
    prompt.includes('Code Reader') && prompt.includes(OF_WEB)
      ? JSON.stringify({ approaches: [], findings: [homeClaim], structure: [] }) : NO_QUALITY
  ));
  await service.setAutoRefresh(false);
  await service.analyze(undefined, 'deep');
  for (const version of [1, 2]) {
    await merge({ [LOGIN]: `export const login = ${version};\n` });
    expect((await service.analyze()).review).toMatchObject({ depth: 'fast' });
    expect(prompts.at(-1)).toContain('This is an incremental review');
    expect(await statuses()).toEqual([[HOME, 'open']]);
  }
});

test('a failed audit pass keeps its own part\'s earlier findings, saves the others, and a retry runs only the failed one', async () => {
  let webFails = true;
  const serverReply = JSON.stringify({ approaches: [], structure: [], findings: [{ ...homeClaim, path: LOGIN, quote: 'export const login = (x: number) => (x > 0 ? x : 0);' }] });
  const { service, prompts, merge, statuses } = await reviewedProject(
    async (prompt) => {
      if (!prompt.includes(OF_WEB)) return serverReply;
      if (webFails) throw new Error('Architecture review timed out');
      return NO_QUALITY;
    },
    undefined,
  );
  await service.setAutoRefresh(false);
  const before = (await service.get()).reviewCommitId;
  await merge({ 'packages/server/src/more.ts': 'export const more = 1;\n' });
  const partial = await service.analyze(undefined, 'deep');
  expect(partial.checking).toMatchObject({ active: false, error: expect.stringContaining('1 of 2 audit passes failed') });
  expect(partial.review).toMatchObject({ filesRead: 2 });
  expect(await statuses()).toEqual([[LOGIN, 'open'], [HOME, 'open']]);
  expect(partial.review?.deepAudit).toMatchObject({ state: 'partial', files: 3, covered: 2, chunks: 2, completedChunks: 1 });
  expect(partial.reviewCommitId).toBe(before);

  webFails = false;
  const asked = prompts.length;
  const complete = await service.analyze(undefined, 'deep');
  // The finished Reader is not asked again, and the checks waited for every Reader.
  expect(prompts.slice(asked)).toEqual([expect.stringContaining(OF_WEB), expect.stringContaining('Structure & design pass'), expect.stringContaining('Deep Architect')]);
  expect(complete.checking.error).toBeNull();
  expect(complete.changedFilesSinceReview).toBe(0);
  expect(complete.review).toMatchObject({ filesRead: 3, deepAudit: { state: 'complete', covered: 3 } });
  // A Reader that does not repeat an earlier finding does not clear it.
  expect(await statuses()).toEqual([[LOGIN, 'open'], [HOME, 'open']]);
});

test('a resumed audit joins approaches with those the finished pass saved, and keeps the ones not repeated', async () => {
  let webReply: string | null = null;
  const approach = (id: string, status: string, files: string[]) => ({ id, title: id, status, files });
  const { service } = await reviewedProject(async (prompt) => {
    if (!prompt.includes(OF_WEB)) {
      return JSON.stringify({ structure: [], findings: [], approaches: [approach('data-access', 'rethink', [LOGIN]), approach('shared', 'good', [LOGIN])] });
    }
    if (webReply === null) throw new Error('Architecture review timed out');
    return webReply;
  });
  await service.setAutoRefresh(false);
  expect((await service.analyze(undefined, 'deep')).checking.error).toContain('1 of 2 audit passes failed');

  webReply = JSON.stringify({ structure: [], findings: [], approaches: [approach('data-access', 'good', [HOME])] });
  const { checking, patterns } = await service.analyze(undefined, 'deep');
  expect(checking.error).toBeNull();
  expect(patterns).toHaveLength(2);
  expect(patterns).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'data-access', status: 'rethink', files: [LOGIN, HOME] }),
    expect.objectContaining({ id: 'shared', files: [LOGIN] }),
  ]));
});

test('a merge after a partly failed audit makes the next one ask every part again', async () => {
  let webFails = true;
  const { service, prompts, merge } = await reviewedProject(async (prompt) => {
    if (webFails && prompt.includes(OF_WEB)) throw new Error('Architecture review timed out');
    return NO_QUALITY;
  });
  await service.setAutoRefresh(false);
  await service.analyze(undefined, 'deep');
  webFails = false;
  await merge({ [LOGIN]: 'export const login = 1;\n' });
  const asked = prompts.length;
  expect((await service.analyze(undefined, 'deep')).checking.error).toBeNull();
  expect(prompts.slice(asked).map((prompt) => prompt.includes(OF_WEB)).sort()).toEqual([false, false, false, true]);
});

test('a Deep audit asked for during a Fast review is refused, not answered with the Fast result', async () => {
  let release!: (reply: string) => void;
  const held = new Promise<string>((resolve) => { release = resolve; });
  const { service, prompts, merge } = await reviewedProject(() => held);
  await service.setAutoRefresh(false);
  await merge({ [LOGIN]: 'export const login = 1;\n' });
  const fast = service.analyze();
  await eventually(() => expect(prompts).toHaveLength(2));
  await expect(service.analyze(undefined, 'deep')).rejects.toThrow('A Fast review is already running');
  release(NO_QUALITY);
  expect((await fast).review).toMatchObject({ depth: 'fast' });
});

test('a review asked for another window leaves the running review\'s checking progress as it is, and a queued one that skips AI is history only', async () => {
  const { repoDir, conn } = makeFixture();
  const chat = leadChat(conn);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = 0;
  const service = new ArchitectureService({
    conn, repoDir, analyzeRunner: async ({ pass }) => {
      asked += 1;
      await held;
      return { model: null, text: pass === 'quality' ? NO_QUALITY : JSON.stringify({ systemSummary: 'Shows pages.', roles: webRoles }) };
    },
  });
  cleanups.push(() => { void service.close(); });
  service.startAnalyzeAsync({ windowDays: 30, sessionId: chat.id });
  await eventually(() => expect(asked).toBeGreaterThan(0));
  const running = (await service.get(30)).checking;
  expect(running.total).toBeGreaterThan(0);
  // Queued behind the first on the same code: it inherits that review once it runs, and so asks no AI of its own.
  service.startAnalyzeAsync({ windowDays: 90, sessionId: chat.id });
  expect((await service.get(30)).checking).toEqual(running);
  release();
  await Promise.all([service.analyze(30), service.analyze(90)]);
  // The map and quality passes of the first review only.
  expect(asked).toBe(2);
  await eventually(() => expect(chat.cards().map(({ state }) => state)).toEqual(['completed', 'completed']));
  expect(chat.cards().map(({ skipped }) => skipped ?? false)).toEqual([false, true]);
  expect(conn.db.prepare("SELECT count(*) AS n FROM domain_events WHERE kind = 'architecture.audit_ready'").get()).toEqual({ n: 1 });
  expect(chat.reports()).toHaveLength(2);
});

test('concurrent scans and reviews return only snapshots for their requested windows', async () => {
  const { repoDir, conn } = makeFixture();
  const service = new ArchitectureService({
    conn, repoDir, analyzeRunner: async ({ pass }) => ({ model: null, text: pass === 'quality' ? NO_QUALITY : JSON.stringify({ systemSummary: 'Shows pages.', roles: webRoles }) }),
  });
  cleanups.push(() => { void service.close(); });
  await Promise.all([service.scan(30), service.scan(7)]);
  expect((await service.get(90)).hasSnapshot).toBe(false);
  expect(conn.prepare('SELECT window_days FROM architecture_snapshots ORDER BY window_days').all())
    .toEqual([{ window_days: 7 }, { window_days: 30 }]);
  const views = await Promise.all([service.analyze(30), service.analyze(90)]);
  expect(views.map((view) => view.windowDays)).toEqual([30, 90]);
  expect(views[1]?.history).toHaveLength(1);
});

test('history counts fused findings after review and rescan, using each window’s own static findings', async () => {
  const { repoDir, conn } = makeFixture();
  let tick = 100;
  const service = new ArchitectureService({
    conn, repoDir, now: () => ++tick,
    analyzeRunner: async ({ pass }) => ({ model: null, text: JSON.stringify(pass === 'quality' ? {
      approaches: [], findings: [{
        kind: 'fragile', path: 'packages/web/src/screens/Home.ts', quote: 'export const home = () => "ok";', quoteLine: 1,
        why: 'Page owns navigation rules.', costToOwner: 'Rules change in two places.', simplerAlternative: 'Move the rule to the router.',
      }],
    } : { systemSummary: 'Shows pages.', roles: webRoles }) }),
  });
  cleanups.push(() => { void service.close(); });
  await service.scan(30);
  const login = 'packages/server/src/auth/login.ts';
  const peer = 'packages/server/src/auth/session.ts';
  writeFiles(repoDir, { [login]: "import './session';", [peer]: "import './login';" });
  expect((await service.scan(7)).findings).toHaveLength(1);

  const reviewed = await service.analyze(30);
  expect(reviewed.findings).toMatchObject([{ kind: 'fragile', quoteLine: 1, costToOwner: 'Rules change in two places.', status: 'open' }]);
  expect(reviewed.history.at(-1)?.findingCount).toBe(1);
  // The area filter narrows the list only: health and the counts stay whole-project.
  const { healthPct } = reviewed;
  expect(await service.get(30, 'structure')).toMatchObject({ findings: [], bugCount: 1, structureCount: 0, healthPct });
  // The open AI finding shows on its part and in the totals, until it is kept as-is.
  const web = (view: typeof reviewed) => view.parts.find((part) => part.id === 'packages/web');
  expect(web(reviewed)).toMatchObject({ troubleCount: 0, watchCount: 1, tone: 'watch', statusLabel: 'Minor: 1' });
  expect(reviewed).toMatchObject({ troubleCount: 0, watchCount: 1 });
  expect(reviewed.healthPct).toBeLessThan(100);
  expect(reviewed.healthPct + reviewed.watchPct + reviewed.troublePct).toBe(100);
  const kept = await service.keepAsIs({ windowDays: 30, findingKey: reviewed.findings[0]!.key, keptAsIs: true });
  expect(web(kept)).toMatchObject({ watchCount: 0, tone: 'calm' });
  expect(kept).toMatchObject({ healthPct: 100, watchPct: 0, watchCount: 0 });
  await service.keepAsIs({ windowDays: 30, findingKey: reviewed.findings[0]!.key, keptAsIs: false });
  const week = await service.get(7);
  expect(week.findings).toHaveLength(2);
  expect(week.history.at(-1)?.findingCount).toBe(2);

  writeFiles(repoDir, { [login]: 'export const login = true;' });
  expect((await service.scan(30)).history.map((point) => point.findingCount)).toEqual([1, 1]);
});

test('a missing Git baseline re-reviews every file without redrawing an unchanged map', async () => {
  const { repoDir, conn } = makeFixture();
  const passes: string[] = [];
  const service = new ArchitectureService({
    conn, repoDir, analyzeRunner: async ({ pass }) => {
      passes.push(pass);
      return { model: null, text: pass === 'quality' ? NO_QUALITY : JSON.stringify({ systemSummary: 'Shows pages.', roles: webRoles }) };
    },
  });
  cleanups.push(() => { void service.close(); });
  await service.analyze();
  conn.prepare("UPDATE architecture_snapshots SET snapshot_json = json_set(snapshot_json, '$.review.reviewCommitId', ?)").run('f'.repeat(40));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect((await service.get()).changedFilesSinceReview).toBe(2);
    await service.analyze();
    expect(passes).toEqual(['map', 'quality', 'quality']);
    expect(warn).toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});


function runnerEntry() {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  return { entered, started };
}

test('an ACP architecture review grants only one-time reads and stays out of chat.list', async () => {
  const { root, repoDir, conn } = makeFixture();
  const blobs = new BlobStore(join(root, 'blobs'));
  // Force the streamed reply through the same blob path as larger reviews.
  conn.db.exec('UPDATE project_settings SET inline_payload_max_bytes = 32 WHERE id = 1');
  const reads = new ChatReads(conn, (hash) => blobs.read(hash));
  const list = () => [reads.list({}), reads.list({ includeDone: true, archived: 'all' })];
  const before = list();
  const roles: string[] = [];
  const answers: unknown[] = [];
  const service = new ArchitectureService({
    conn, repoDir, blobs,
    snapshots: architectSnapshots,
    onTurnUsage: ({ bucket }) => roles.push(bucket.role),
    spawn: () => {
      expect(list()).toEqual(before);
      const runner = mockRunner(7001, {
        notification: () => undefined,
        request: async (method) => {
          if (method === 'session/new') return { sessionId: 'review', configOptions: [{ id: 'model', category: 'model' }] };
          if (method !== 'session/prompt') return {};
          const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }];
          for (const kind of ['read', 'search', 'fetch', 'think', 'edit', 'delete', 'execute', 'other', undefined]) {
            const toolCall = { toolCallId: String(answers.length), kind };
            answers.push(await runner.peer.request('session/request_permission', { sessionId: 'review', toolCall, options }));
          }
          runner.peer.notify('session/update', { sessionId: 'review', update: { sessionUpdate: 'tool_call', toolCallId: 'read-home', title: `Read ${join(repoDir, HOME)}`, kind: 'read', locations: [{ path: join(repoDir, HOME) }], status: 'completed' } });
          await eventually(async () => expect((await service.get(30)).checking.steps?.find((s) => s.id === 'read')?.label).toBe(`Reading ${HOME}…`));
          runner.peer.notify('session/update', { sessionId: 'review', update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ systemSummary: 'Shows pages.', roles: webRoles, findings: [], approaches: [] }) },
          } });
          return CAPTURED.claude.promptResult;
        },
      });
      return runner.child;
    },
  });
  cleanups.push(() => { void service.close(); });
  const reviewed = await service.analyze();
  expect(reviewed).toMatchObject({ systemSummary: 'Shows pages.', review: { depth: 'fast', filesRead: 1 } });
  const allowed = { outcome: { outcome: 'selected', optionId: 'once' } };
  const denied = { outcome: { outcome: 'cancelled' } };
  const onePass = [allowed, allowed, allowed, allowed, denied, denied, denied, denied, denied];
  expect(answers).toEqual([...onePass, ...onePass]);
  expect(list()).toEqual(before);
  expect(roles).toEqual(['other', 'other']);
});

test('an ACP review runs in a disposable worktree of the scanned commit, unrestricted there, and removes it on success, failure and cancel', async () => {
  const { root, repoDir, conn, firstCommit } = makeFixture();
  const worktrees = testWorktrees(conn, root, repoDir);
  const live = () => git(repoDir, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length - 1;
  let outcome: 'cancelled' | 'error' | 'hang' | 'ok' = 'cancelled';
  const { entered, started } = runnerEntry();
  const seen: { cwd: string; head: string; answer: unknown }[] = [];
  const service = new ArchitectureService({
    conn, repoDir, worktrees, blobs: new BlobStore(join(root, 'blobs')), snapshots: architectSnapshots,
    spawn: () => {
      let cwd = '';
      const runner = mockRunner(7003, {
        notification: () => undefined,
        request: async (method, params) => {
          if (method === 'session/new') {
            ({ cwd } = params as { cwd: string });
            return { sessionId: 'review', configOptions: [{ id: 'model', category: 'model' }] };
          }
          if (method !== 'session/prompt') return {};
          const answer = await runner.peer.request('session/request_permission', {
            sessionId: 'review', toolCall: { toolCallId: 'ls', kind: 'execute' }, options: [{ optionId: 'once', kind: 'allow_once' }],
          });
          seen.push({ cwd, head: git(cwd, 'rev-parse', 'HEAD'), answer });
          if (outcome === 'cancelled') return { stopReason: 'cancelled' };
          if (outcome === 'error') throw new Error('runner broke');
          if (outcome === 'hang') {
            entered();
            await new Promise<void>((resolve) => runner.child.once('exit', resolve));
          }
          const path = join(cwd, HOME);
          runner.peer.notify('session/update', { sessionId: 'review', update: { sessionUpdate: 'tool_call', toolCallId: 'read-home', title: `Read ${path}`, kind: 'read', locations: [{ path }], status: 'completed' } });
          runner.peer.notify('session/update', { sessionId: 'review', update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ systemSummary: 'Shows pages.', roles: webRoles, findings: [], approaches: [] }) },
          } });
          return CAPTURED.claude.promptResult;
        },
      });
      return runner.child;
    },
  });
  cleanups.push(() => { void service.close(); });
  await service.scan();
  // A merge landing after the scan must not move the code under the review.
  writeFiles(repoDir, { 'later.txt': 'later\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'later');

  await expect(service.analyze()).rejects.toThrow('Architecture review was cancelled');
  expect(live()).toBe(0);
  outcome = 'error';
  await expect(service.analyze()).rejects.toThrow('runner broke');
  expect(live()).toBe(0);
  outcome = 'hang';
  const running = service.analyze();
  await started;
  expect(live()).toBe(1);
  await service.cancel();
  await running;
  expect(live()).toBe(0);
  outcome = 'ok';
  expect((await service.analyze()).review).toMatchObject({ filesRead: 1 });
  expect(live()).toBe(0);

  for (const each of seen) {
    expect(each.cwd).not.toBe(repoDir);
    expect(each).toMatchObject({ head: firstCommit, answer: { outcome: { outcome: 'selected', optionId: 'once' } } });
  }
});

test('each Deep pass holds its own host slot and checkout, on a one-slot host and however it ends', async () => {
  const fixture = makeFixture();
  const { repoDir, conn } = fixture;
  const trees = () => git(repoDir, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length - 1;
  let held = 0;
  let grants = 0;
  let deny = false;
  let outcome: 'ok' | 'error' | 'hang' = 'ok';
  const { entered, started } = runnerEntry();
  const seen: { cwd: string; budget: unknown; held: number; trees: number; tools: boolean }[] = [];
  const service = new ArchitectureService({
    conn, repoDir, ...deepDeps(fixture),
    lease: async (work) => {
      if (deny) throw new Error('No slot');
      // One slot: asking for a second while the first is held would never be answered.
      if (held > 0) throw new Error('Deadlock');
      held += 1;
      try {
        return await work({ leaseId: 'lease', budget: { pressure: 'normal', cpuCores: 1, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, memoryMb: (grants += 1) }, waitMs: 0 });
      } finally { held -= 1; }
    },
    analyzeRunner: async (request) => {
      const { cwd, budget, signal, tools = true } = request;
      seen.push({ cwd, budget, held, trees: trees(), tools });
      if (outcome === 'error') throw new Error('runner broke');
      if (outcome === 'hang') {
        entered();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return { model: null, reads: [join(cwd, HOME), HOME], text: cleanReply(request) };
    },
  });
  cleanups.push(() => { void service.close(); });

  expect((await service.analyze(undefined, 'deep')).review).toMatchObject({ depth: 'deep', filesRead: 2 });
  // The map, two Readers, the design check and synthesis, each in its own directory beside the run's verifying checkout.
  // Only a pass that may use tools is given a checkout.
  expect(seen.map(({ budget }) => budget)).toMatchObject([1, 2, 3, 4, 5].map((memoryMb) => ({ memoryMb })));
  expect(new Set(seen.map(({ cwd }) => cwd)).size).toBe(5);
  expect(seen.map(({ tools }) => tools)).toEqual([true, false, false, true, false]);
  expect(seen.every((pass) => pass.held === 1 && pass.trees === (pass.tools ? 2 : 1))).toBe(true);
  expect(trees()).toBe(0);

  const commit = async (value: number) => {
    writeFiles(repoDir, { [HOME]: `export const home = () => ${value};\n` });
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-m', `home ${value}`);
    await service.scan();
  };
  await commit(1);
  deny = true;
  await expect(service.analyze(undefined, 'deep')).rejects.toThrow('No slot');
  expect(trees()).toBe(0);
  deny = false;
  outcome = 'error';
  await expect(service.analyze(undefined, 'deep')).rejects.toThrow('runner broke');
  expect([held, trees()]).toEqual([0, 0]);
  outcome = 'hang';
  const running = service.analyze(undefined, 'deep');
  await started;
  await service.cancel();
  await running;
  expect([held, trees()]).toEqual([0, 0]);

  // A Fast review still holds one slot for the whole run, in one checkout.
  outcome = 'ok';
  await commit(2);
  const [asked, granted] = [seen.length, grants];
  await service.analyze();
  const fast = seen.slice(asked);
  expect(grants).toBe(granted + 1);
  expect(fast.every((pass) => pass.budget === undefined && pass.cwd === fast[0]!.cwd && pass.trees === 1)).toBe(true);
});

test('ArchitectureService rejects invalid JSON, empty {}, and missing-role replies while preserving prior review and reviewCommitId', async () => {
  const { repoDir, recordsDir, conn, firstCommit } = makeFixture();
  let reply = 'not json at all';
  let qualityReply = NO_QUALITY;
  const service = new ArchitectureService({
    conn, repoDir, recordsDir,
    analyzeRunner: async ({ pass }) => ({ model: 'claude/sonnet', text: pass === 'quality' ? qualityReply : reply }),
  });
  cleanups.push(() => { void service.close(); });

  await service.scan(30);
  await expect(service.analyze(30)).rejects.toThrow('invalid JSON');
  expect((await service.get(30)).reviewCommitId).toBeNull();
  expect((await service.get(30)).checking.error).toContain('invalid JSON');

  // Valid initial review saves baseline.
  reply = JSON.stringify({ systemSummary: 'Initial summary.', roles: webRoles, parts: { 'packages/web': { summary: 'Pages' }, 'packages/server': { summary: 'Auth' } } });
  const good = await service.analyze(30);
  expect(good.reviewCommitId).toBe(firstCommit);
  expect(good.systemSummary).toBe('Initial summary.');

  // Make a change so analyze runs again; {} and empty-role replies must fail and keep the prior good review intact.
  writeFiles(repoDir, { 'packages/tools/src/pack.ts': 'export const pack = 1;\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'second');
  await service.scan(30);

  const notesOnly = { systemSummary: 'New summary.', roles: [], parts: { 'packages/web': { summary: 'New pages' } } };
  for (const badReply of [
    '{}', JSON.stringify(notesOnly), JSON.stringify({ systemSummary: '', roles: webRoles }),
    JSON.stringify({ ...notesOnly, patterns: [{ title: 'Screen layout', files: ['packages/web/src/screens/Home.ts'] }] }),
  ]) {
    reply = badReply;
    await expect(service.analyze(30)).rejects.toThrow('incomplete blueprint');
    const kept = await service.get(30);
    expect(kept.reviewCommitId).toBe(firstCommit);
    expect(kept.review).toEqual(good.review);
    expect(kept.roles).toEqual(good.roles);
    expect(kept.checking.active).toBe(false);
  }

  // A good map is kept when the quality reply is unreadable; the earlier quality results stay.
  reply = JSON.stringify({ systemSummary: 'New summary.', roles: webRoles });
  qualityReply = '{}';
  await expect(service.analyze(30)).rejects.toThrow('Quality review returned invalid JSON');
  expect((await service.get(30)).review).toEqual({ ...good.review, systemSummary: 'New summary.' });
  expect((await service.get(30)).reviewCommitId).toBe(firstCommit);
});

test('a working ACP review outlives the idle limit, a stalled one fails, and its saved map lets Retry skip to quality', async () => {
  const { root, repoDir, conn, firstCommit } = makeFixture();
  const passes: string[] = [];
  const held: { say: () => Promise<void>; finish: () => void }[] = [];
  const flush = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
  const service = new ArchitectureService({
    conn, repoDir, blobs: new BlobStore(join(root, 'blobs')), snapshots: architectSnapshots,
    spawn: () => {
      const runner = mockRunner(7002, {
        notification: () => undefined,
        request: async (method, params) => {
          if (method === 'session/new') return { sessionId: 'review', configOptions: [{ id: 'model', category: 'model' }] };
          if (method !== 'session/prompt') return {};
          const quality = JSON.stringify(params).includes('You are reviewing the quality');
          passes.push(quality ? 'quality' : 'map');
          const notify = async (sessionUpdate: string, text: string): Promise<void> => {
            runner.peer.notify('session/update', { sessionId: 'review', update: { sessionUpdate, content: { type: 'text', text } } });
            await flush();
          };
          if (quality) {
            await new Promise<void>((finish) => { held.push({ say: () => notify('agent_thought_chunk', 'Reading.'), finish }); });
          }
          await notify('agent_message_chunk', quality ? NO_QUALITY : JSON.stringify({ systemSummary: 'Shows pages.', roles: webRoles }));
          return CAPTURED.claude.promptResult;
        },
      });
      return runner.child;
    },
  });
  cleanups.push(() => { void service.close(); });
  await service.scan();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  cleanups.push(() => vi.useRealTimers());
  const untilHeld = async (count: number): Promise<void> => { while (held.length < count) await flush(); };

  const stalled = expect(service.analyze()).rejects.toThrow('Architecture quality pass stalled with no activity');
  await untilHeld(1);
  vi.advanceTimersByTime(300_000);
  await stalled;
  expect(await service.get()).toMatchObject({ systemSummary: 'Shows pages.', reviewCommitId: null, review: null });

  const retry = service.analyze();
  await untilHeld(2);
  for (let i = 0; i < 2; i += 1) {
    vi.advanceTimersByTime(290_000);
    await held[1]!.say();
  }
  held[1]!.finish();
  expect((await retry).reviewCommitId).toBe(firstCommit);
  expect(passes).toEqual(['map', 'quality', 'quality']);
});

test('a System Map pass that keeps working is given ten minutes, then its timeout names it', async () => {
  const { root, repoDir, conn } = makeFixture();
  let say: (() => Promise<void>) | undefined;
  const flush = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
  const service = new ArchitectureService({
    conn, repoDir, blobs: new BlobStore(join(root, 'blobs')), snapshots: architectSnapshots,
    spawn: () => {
      const runner = mockRunner(7003, {
        notification: () => undefined,
        request: async (method) => {
          if (method === 'session/new') return { sessionId: 'review', configOptions: [{ id: 'model', category: 'model' }] };
          if (method !== 'session/prompt') return {};
          say = async () => {
            runner.peer.notify('session/update', { sessionId: 'review', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Reading.' } } });
            await flush();
          };
          return new Promise<never>(() => undefined);
        },
      });
      return runner.child;
    },
  });
  cleanups.push(() => { void service.close(); });
  await service.scan();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  cleanups.push(() => vi.useRealTimers());

  let failure: unknown;
  const running = service.analyze().catch((error: unknown) => { failure = error; });
  while (!say) await flush();
  for (let i = 0; i < 2; i += 1) {
    vi.advanceTimersByTime(290_000);
    await say();
  }
  vi.advanceTimersByTime(19_999);
  await flush();
  expect(failure).toBeUndefined();
  vi.advanceTimersByTime(1);
  await running;
  expect(failure).toMatchObject({ message: 'Architecture map pass timed out' });
});

test('an unreadable ACP reply is asked for once more in the same session, keeping what the first turn read', async () => {
  const { root, repoDir, conn } = makeFixture();
  const prompts: string[] = [];
  let sessions = 0;
  let repairs = true;
  const service = new ArchitectureService({
    conn, repoDir, blobs: new BlobStore(join(root, 'blobs')), snapshots: architectSnapshots,
    spawn: () => {
      sessions += 1;
      const runner = mockRunner(7004, {
        notification: () => undefined,
        request: async (method, params) => {
          if (method === 'session/new') return { sessionId: 'review', configOptions: [{ id: 'model', category: 'model' }] };
          if (method !== 'session/prompt') return {};
          const prompt = JSON.stringify(params);
          prompts.push(prompt);
          const say = (text: string): void => runner.peer.notify('session/update', { sessionId: 'review', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
          const first = !prompt.includes('could not be read');
          if (first) {
            const path = join(repoDir, HOME);
            runner.peer.notify('session/update', { sessionId: 'review', update: { sessionUpdate: 'tool_call', toolCallId: `read-${prompts.length}`, title: `Read ${path}`, kind: 'read', locations: [{ path }], status: 'completed' } });
          }
          if (first || !repairs) say('{"findings":[');
          else say(JSON.stringify({ systemSummary: 'Shows pages.', roles: webRoles, findings: [], approaches: [] }));
          return CAPTURED.claude.promptResult;
        },
      });
      return runner.child;
    },
  });
  cleanups.push(() => { void service.close(); });
  expect((await service.analyze()).review).toMatchObject({ filesRead: 1 });
  // Map and quality: one session each, with one repair turn apiece.
  expect({ sessions, turns: prompts.length }).toEqual({ sessions: 2, turns: 4 });

  repairs = false;
  writeFiles(repoDir, { [HOME]: 'export const home = () => "new";\n' });
  git(repoDir, 'commit', '-am', 'change');
  await service.scan();
  await expect(service.analyze()).rejects.toThrow('invalid JSON');
  expect({ sessions, turns: prompts.length }).toEqual({ sessions: 3, turns: 6 });
});

test('promptAssembler never injects # Project architecture even when snapshots and reviews exist', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  const service = new ArchitectureService({
    conn, repoDir, recordsDir,
    analyzeRunner: async ({ pass }) => ({
      model: 'claude/sonnet',
      text: pass === 'quality' ? NO_QUALITY : JSON.stringify({
        systemSummary: 'Web App shows pages. Host Server handles sign-in.', roles: webRoles,
        parts: { 'packages/web': { summary: 'Screens and previews', overview: 'UI screens.' } },
        findings: {},
      }),
    }),
  });
  cleanups.push(() => { void service.close(); });

  await service.analyze(30);
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at)
    VALUES ('worker-1', 'Coder', 'claude', 'opus', 'open', 1, 1)`);

  const assemble = promptAssembler(conn, { recordsDir, globalRules: async () => 'Global rule', projectRules: async () => 'Project rule' });
  const built = await assemble({ sessionId: 'worker-1', instructions: 'Build carefully.', task: 'Task A' });
  expect(built).not.toContain('# Project architecture');
  expect(built).not.toContain('Screens and previews');
  expect(assemblePrompt({ instructions: 'Role', globalRules: 'G', projectRules: 'P', docs: [], recordsDir, task: 'Do work' }).text).not.toContain('# Project architecture');
});

test('ArchitectureService heals older snapshots per window, carrying the paid AI review onto the new part IDs', async () => {
  const { root, repoDir, recordsDir, conn, firstCommit } = makeFixture();
  const legacyPayload = (windowDays: number, scannerVersion?: number) => ({
    ...(scannerVersion === undefined ? {} : { scannerVersion }),
    commitSha: firstCommit,
    historyUnavailable: false,
    truncated: false,
    windowDays,
    scannedAt: 500,
    fileCount: 2,
    healthPct: 50,
    watchPct: 0,
    troublePct: 50,
    troubleCount: 1,
    watchCount: 0,
    cycleCount: 0,
    cycles: [],
    outdatedDocCount: 0,
    outdatedDocs: [],
    changedFiles: 0,
    parts: [{ id: 'web', path: 'packages/web' }, { id: 'gone', path: 'packages/gone' }],
    links: [],
    files: [],
    coChangeGroups: [],
    findings: [],
    review: {
      reviewCommitId: firstCommit,
      reviewedAt: 500,
      model: 'claude/sonnet',
      systemSummary: 'Preserved summary across v2 rescan.',
      parts: { web: { summary: 'Preserved web summary', overview: 'UI screens.' } },
      findings: {},
      roles: ['web', 'gone'].map((id) => ({
        id, tierId: 'client', kind: 'internal', optional: false, name: id, summary: '', paths: [], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId: id,
      })),
    },
  });
  const insertLegacy = conn.prepare(`INSERT INTO architecture_snapshots
    (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
    VALUES (?, ?, ?, 2, 50, 0, 50, 1, 0, 0, 0, ?, ?)`);
  insertLegacy.run('legacy-30', firstCommit, 30, JSON.stringify(legacyPayload(30, 3)), 500);
  insertLegacy.run('legacy-7', firstCommit, 7, JSON.stringify(legacyPayload(7)), 400);
  const rows = () => conn.prepare(`SELECT id, window_days AS windowDays, json_extract(snapshot_json, '$.scannerVersion') AS v,
    json_extract(snapshot_json, '$.review.systemSummary') AS summary FROM architecture_snapshots ORDER BY window_days, id`).all();

  // A rescan that fails leaves the legacy rows, and the review inside them, untouched on disk; analysis will not use them.
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  const analyzeRunner = vi.fn(async () => {
    expect(conn.prepare(`SELECT json_extract(snapshot_json, '$.scannerVersion') AS v FROM architecture_snapshots WHERE window_days = 30`).get())
      .toEqual({ v: SCANNER_VERSION });
    throw new Error('stop after the scan');
  });
  const broken = new ArchitectureService({ conn, repoDir: join(root, 'missing-repo'), recordsDir, now: () => 1_000, analyzeRunner });
  expect((await broken.get(30)).scannedAt).toBe(500);
  await expect(broken.analyze(30)).rejects.toThrow();
  expect(analyzeRunner).not.toHaveBeenCalled();
  await broken.close();
  expect(rows().map((row) => (row as { id: string }).id)).toEqual(['legacy-7', 'legacy-30']);

  const service = new ArchitectureService({ conn, repoDir, recordsDir, now: () => 2_000, analyzeRunner });
  cleanups.push(() => { void service.close(); });

  // The saved view answers at once, while analysis waits for the rescan running behind it.
  expect((await service.get(30)).scannedAt).toBe(500);
  expect(rows().map((row) => (row as { id: string }).id)).toEqual(['legacy-7', 'legacy-30']);
  await expect(service.analyze(30)).rejects.toThrow('stop after the scan');
  expect(analyzeRunner).toHaveBeenCalledOnce();

  const healed = await service.get(30);
  expect(healed.hasSnapshot).toBe(true);
  expect(healed.scannedAt).toBe(2_000);
  expect(healed.systemSummary).toBe('Preserved summary across v2 rescan.');
  expect(healed.reviewCommitId).toBe(firstCommit);
  expect(healed.parts.find((p) => p.id === 'packages/web')?.summary).toBe('Preserved web summary');
  expect(healed.roles?.map((role) => [role.id, role.partId])).toEqual([['web', 'packages/web'], ['gone', null]]);
  // Only the healed window's legacy rows are purged, in the same transaction as the new save.
  const afterThirty = rows() as { id: string; windowDays: number; v: number | null; summary: string }[];
  expect(afterThirty.map((row) => [row.windowDays, row.v])).toEqual([[7, null], [30, SCANNER_VERSION]]);
  expect(afterThirty.every((row) => row.summary === 'Preserved summary across v2 rescan.')).toBe(true);

  const rescanned = nextChange(conn, 'architecture_snapshots');
  expect((await service.get(7)).scannedAt).toBe(500);
  await rescanned;
  expect((await service.get(7)).scannedAt).toBe(2_000);
  expect((rows() as { windowDays: number; v: number }[]).map((row) => [row.windowDays, row.v])).toEqual([[7, SCANNER_VERSION], [30, SCANNER_VERSION]]);
});

test('ArchitectureService gates scheduleScan when disabled, scans on enable and prunes to 20 snapshots per window', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  conn.db.exec('UPDATE project_settings SET architecture_enabled = 0 WHERE id = 1');
  let tick = 100;
  const service = new ArchitectureService({ conn, repoDir, recordsDir, debounceMs: 10, now: () => (tick += 100) });
  cleanups.push(() => { void service.close(); });

  expect((await service.get(30)).enabled).toBe(false);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    service.scheduleScan(30);
    vi.advanceTimersByTime(30);
  } finally {
    vi.useRealTimers();
  }
  expect(conn.prepare('SELECT count(*) AS n FROM architecture_snapshots').get()).toEqual({ n: 0 });

  const enabled = await service.setEnabled(true, 30);
  expect(enabled.enabled).toBe(true);
  expect(enabled.hasSnapshot).toBe(true);
  expect(enabled).not.toHaveProperty('files');
  expect(enabled).not.toHaveProperty('tiles');
  expect(enabled.parts[0]?.keyFiles?.length).toBeGreaterThan(0);
  expect(enabled.parts[0]?.folderSummaries?.length).toBeGreaterThan(0);
  expect(enabled.history[0]).toHaveProperty('findingCount', 0);

  // Saving 25 snapshots in window 30 prunes strictly to the newest 20 without touching window 7.
  await service.scan(7);
  for (let i = 0; i < 24; i += 1) await service.scan(30);
  expect(conn.prepare('SELECT count(*) AS n FROM architecture_snapshots WHERE window_days = 30').get()).toEqual({ n: 20 });
  expect(conn.prepare('SELECT count(*) AS n FROM architecture_snapshots WHERE window_days = 7').get()).toEqual({ n: 1 });

  const disabled = await service.setEnabled(false, 30);
  expect(disabled.enabled).toBe(false);
});

function architectureReader(
  { root, repoDir, recordsDir, conn }: ReturnType<typeof makeFixture>, service: ArchitectureService, tool = 'architecture_read',
) {
  seedPrimaryLead(conn, 'lead', { model: 'opus' });
  const handlers = architectureHandlers(service);
  const assembled = assembleLeadTools({
    reminders: new ReminderEngine({ conn, blobs: new BlobStore(join(root, 'blobs')), now: () => 1 }),
    architecture: service,
    conn, blobs: new BlobStore(join(root, 'blobs')), repoDir, recordsDir, post: () => true,
    snapshots: () => ({ workflows: null, quota: null, config: null }), now: () => 1,
    bridge: new HostBridge(() => undefined), projectId: 'p1',
    procedures: { answer: (name, args) => (handlers as Record<string, (a: unknown) => Promise<unknown>>)[name]!(args) as never },
    worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
  });
  const server = new ToolServer(assembled.handlers);
  const token = server.grant({ role: 'lead', sessionId: 'lead', dispatchId: null });
  return async (args: Record<string, unknown>) => {
    const result = await server.call(token, tool, args);
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.value;
  };
}

function packageSnapshot(count: number, size: number): ArchitectureScanSnapshot {
  const parts = Array.from({ length: count }, (_, i) => ({
    id: `packages/pkg${i}`, name: `Pkg ${i}`, path: `packages/pkg${i}`,
    fileCount: size, totalLines: size * 40, troubleCount: 1, watchCount: 0,
    tone: 'watch' as const, statusLabel: '1 trouble spot', summary: `${size} files`, topFiles: [],
  }));
  const files = parts.flatMap((part) => Array.from({ length: size }, (_, j) => ({
    path: `${part.path}/src/画面${j % 4}/file${j}.ts`, name: `file${j}.ts`, partId: part.id, folder: `画面${j % 4}`,
    lines: 40, complexity: 2, edits: 0, failedBuilds: 0, imports: [], importedByCount: 1,
    tone: j === size - 1 ? 'trouble' as const : 'calm' as const, subtitle: '40 lines',
  })));
  return {
    scannerVersion: SCANNER_VERSION, commitSha: 'a'.repeat(40), historyUnavailable: false, hasBuildHistory: false, truncated: false,
    windowDays: 30, scannedAt: 1_000, fileCount: files.length, healthPct: 99, watchPct: 0, troublePct: 1,
    troubleCount: count, watchCount: 0, cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [],
    parts, links: [], files, coChangeGroups: [], candidates: [], skippedFolders: [], findings: [], changedFiles: 0,
  };
}

test('seven parts retain trouble files and real folder totals within the view budget in the map and full Lead reads', async () => {
  const fixture = makeFixture();
  saveSnapshotRow(fixture.conn, packageSnapshot(7, 100));
  const service = new ArchitectureService(fixture);
  cleanups.push(() => { void service.close(); });
  const view = await service.get();
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThan(192_000);
  expect(view.parts).toHaveLength(7);
  for (const part of view.parts) {
    expect(part.keyFiles?.[0]?.tone).toBe('trouble');
    expect(part.folderSummaries?.[0]?.fileCount).toBe(25);
  }
  const read = architectureReader(fixture, service);
  for (const args of [{ detail: 'full' }, { includeFiles: true }]) expect(await read(args)).toEqual(view);
  const summary = await read({}) as { parts: unknown[] };
  expect(summary.parts[0]).not.toHaveProperty('keyFiles');
});

test('seven parts with 10 AI roles and 42 findings fit the view budget without wiping role responsibilities', async () => {
  const fixture = makeFixture();
  const base = packageSnapshot(7, 60);
  const findings = Array.from({ length: 42 }, (_, i) => {
    const file = base.files[(i * 9) % base.files.length]!;
    const severity = i < 14 ? 'trouble' as const : 'watch' as const;
    return {
      key: `file:${file.path}:${i}`, kind: 'too_much_in_one_file' as const,
      label: severity === 'trouble' ? 'Too much in one file' : 'Hard to change safely',
      severity, subject: file.name, path: file.path, partId: file.partId,
      why: `Module ${file.name} combines unrelated routing, validation, and persistence work in one file so edits trigger regressions.`,
      stats: '640 lines · 18 callers · 3 failed builds',
      linkedFiles: base.files.slice(0, 4).map((f) => f.path), actionLabel: 'Fix with Lead' as const,
    };
  });
  const links = base.parts.slice(1).map((part) => ({ from: base.parts[0]!.id, to: part.id, count: 6, busy: false }));
  saveSnapshotRow(fixture.conn, {
    ...base, commitSha: fixture.firstCommit, troubleCount: 14, watchCount: 28, links, findings,
  });

  const tiers = [
    { id: 'client', order: 1, label: 'Client', subtitle: 'Browser screens' },
    { id: 'service', order: 2, label: 'Services', subtitle: 'APIs & control' },
    { id: 'core', order: 3, label: 'Core', subtitle: 'Execution' },
    { id: 'foundation', order: 4, label: 'Foundation', subtitle: 'Data & types' },
  ];
  const roles = Array.from({ length: 10 }, (_, i) => {
    const part = base.parts[i % base.parts.length]!;
    const sampleFile = base.files.find((f) => f.partId === part.id)!.path;
    return {
      id: `role-${i}`, tierId: tiers[i % tiers.length]!.id, kind: 'internal', optional: false,
      name: `Role ${i}`, summary: `Coordinates domain ${i} workflows and state changes.`,
      overview: `Role ${i} owns request validation, state transitions, and downstream events for ${part.name}.`,
      paths: [part.path], partId: part.id, patternIds: [`pat-${i % 4}`],
      owns: [
        { label: `Primary workflow ${i}`, detail: part.path },
        { label: `Boundary validation ${i}`, detail: 'Input schemas' },
        { label: `Status reporting ${i}`, detail: 'Live updates' },
      ],
      staysOutOf: [
        { label: `Direct SQL writes ${i}`, detail: 'Storage layer' },
        { label: `External credentials ${i}`, detail: 'Host service' },
      ],
      flowSteps: [
        { order: 1, title: `Receive ${i}`, summary: 'Validates incoming commands.', file: sampleFile },
        { order: 2, title: `Process ${i}`, summary: 'Applies rules and updates state.', file: sampleFile },
        { order: 3, title: `Publish ${i}`, summary: 'Emits compact change events.', file: sampleFile },
      ],
    };
  });
  const patterns = Array.from({ length: 4 }, (_, i) => ({
    id: `pat-${i}`, category: 'Boundaries', title: `Convention ${i}`,
    rule: `Every module in group ${i} goes through one typed entry point.`,
    files: [base.files[i]!.path], status: 'consistent', driftingFiles: [],
  }));
  const flows = roles.slice(1, 8).map((r) => ({
    id: `role-0->${r.id}`, fromRoleId: 'role-0', toRoleId: r.id, label: `Sends commands to ${r.name}`, busy: false, dashed: false,
  }));

  const service = new ArchitectureService({
    ...fixture,
    analyzeRunner: async ({ pass }) => ({
      model: 'claude/sonnet',
      text: JSON.stringify(pass === 'quality' ? { findings: [], approaches: patterns }
        : { systemSummary: 'Seven packages split UI, services, execution, and shared storage cleanly.', tiers, roles, flows }),
    }),
  });
  cleanups.push(() => { void service.close(); });

  const view = await service.analyze(30);
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThan(192_000);
  expect(view.parts).toHaveLength(7);
  for (const part of view.parts) expect(part.keyFiles?.length).toBeGreaterThan(0);
  expect(view.roles).toHaveLength(10);
  for (const role of view.roles ?? []) {
    expect(role.owns.length).toBeGreaterThan(0);
    expect(role.staysOutOf.length).toBeGreaterThan(0);
    expect(role.flowSteps.length).toBeGreaterThan(0);
  }
  expect(view.findings.length).toBeGreaterThanOrEqual(14);
  expect(view.findings.slice(0, 14).every((f) => f.severity === 'trouble')).toBe(true);

  const read = architectureReader(fixture, service);
  const full = await read({ detail: 'full' }) as typeof view;
  expect(full.roles?.every((role) => role.owns.length > 0 && role.staysOutOf.length > 0)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(await read({})))).toBeLessThan(16_000);
});

test('4,000 files, large cycles, groups, links and docs fit both UTF-8 payload budgets', async () => {
  const fixture = makeFixture();
  const scan = packageSnapshot(100, 40);
  const cycle = scan.files.slice(0, 500).map((file) => file.path);
  const path = cycle[0]!;
  const outdatedDocs = scan.parts.map((part) => ({
    path: `${part.path}/README.md`, title: part.name, reason: 'Outdated', detail: 'Changed recently. '.repeat(60), daysOld: 20,
  }));
  saveSnapshotRow(fixture.conn, {
    ...scan, cycleCount: 1, cycles: [cycle], outdatedDocCount: outdatedDocs.length, outdatedDocs,
    links: scan.parts.slice(1).map((part) => ({ from: 'packages/pkg0', to: part.id, count: 10, busy: true })),
    coChangeGroups: [{ primaryFile: path, files: cycle, sharedCommits: 6, totalCommits: 8, affinity: 0.75, label: 'Group', detail: 'Edited together' }],
    findings: [{
      key: `cycle:${cycle.join(',')}`, kind: 'circular_imports', label: 'Circular imports', severity: 'watch', subject: path,
      path, partId: 'packages/pkg0', why: 'Import loop', stats: '500 files', linkedFiles: cycle, actionLabel: 'Fix with Lead',
    }],
  });
  const service = new ArchitectureService(fixture);
  cleanups.push(() => { void service.close(); });
  const view = await service.get();
  expect(view.fileCount).toBe(4_000);
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThan(192_000);
  expect(view.cycles[0]?.length).toBeLessThanOrEqual(10);
  expect(view.findings[0]?.linkedFiles.length).toBeLessThanOrEqual(10);
  expect(view.coChangeGroups[0]?.files.length).toBeLessThanOrEqual(10);
  expect(view.outdatedDocs.length).toBeLessThanOrEqual(10);
  const summary = await architectureReader(fixture, service)({});
  expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(16_000);
  expect(summary).toMatchObject({ fileCount: 4_000, cycleCount: 1 });
});

test('cancel prevents a queued Architect launch and terminates a running ACP prompt', async () => {
  const { root, repoDir, conn } = makeFixture();
  const { entered, started } = runnerEntry();
  const runner = mockRunner(7002, {
    notification: () => undefined,
    request: (method) => {
      if (method === 'session/new') return { sessionId: 'review', configOptions: [{ id: 'model', category: 'model' }] };
      if (method !== 'session/prompt') return {};
      entered();
      return new Promise<void>((resolve) => runner.child.once('exit', resolve));
    },
  });
  const service = new ArchitectureService({
    conn, repoDir, blobs: new BlobStore(join(root, 'blobs')), spawn: () => runner.child,
    snapshots: architectSnapshots,
  });
  cleanups.push(() => { void service.close(); });
  await service.scan();
  const queued = service.analyze();
  await service.cancel();
  expect((await queued).review).toBeNull();
  expect(conn.prepare('SELECT count(*) AS n FROM turns').get()).toEqual({ n: 0 });

  const running = service.analyze();
  await started;
  await service.cancel();
  expect(await running).toMatchObject({ review: null, fileCount: 2, checking: { active: false, error: null } });
  expect(conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
});

test('checking names the depth and routed model from the start of a review and through its progress', async () => {
  const fixture = makeFixture();
  const { repoDir, recordsDir, conn } = fixture;
  const { entered, started } = runnerEntry();
  const deep = { runner: 'codex', model: 'gpt-6.3-astra', effort: 'high' } as const;
  knownWindow(conn, deep.runner, deep.model);
  const service = new ArchitectureService({
    conn, repoDir, recordsDir, ...deepDeps(fixture),
    snapshots: () => ({ ...architectSnapshots(), config: { settings: { ...architectSnapshots().config.settings, architectureDeepModel: deep } } }),
    analyzeRunner: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      entered();
    }),
  });
  cleanups.push(() => { void service.close(); });

  const running = service.analyze(30, 'deep');
  expect((await service.get(7)).checking).toMatchObject({ active: true, depth: 'deep', ...deep });
  await started;
  const progress = (await service.get(30)).checking;
  expect(progress).toMatchObject({ active: true, depth: 'deep', ...deep });
  expect(progress.steps?.length).toBeGreaterThan(0);
  await service.cancel(30);
  await running;
});

test('setEnabled(true) auto-starts initial blueprint, streams checking steps, supports cancel, and keeps vital signs on quota failure', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  conn.db.exec('UPDATE project_settings SET architecture_enabled = 0 WHERE id = 1');
  const chat = leadChat(conn);

  const { entered, started } = runnerEntry();
  let aborted = false;
  let attempts = 0;

  const service = new ArchitectureService({
    conn, repoDir, recordsDir,
    analyzeRunner: ({ signal, onProgress }) => {
      attempts += 1;
      onProgress?.({ file: 'packages/web' });
      if (attempts === 1) {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
          entered();
        });
      }
      return Promise.reject(new Error('Usage limit reached'));
    },
  });
  cleanups.push(() => { void service.close(); });

  const enabled = await service.setEnabled(true, 30);
  expect(enabled.enabled).toBe(true);
  expect(enabled.hasSnapshot).toBe(true);
  expect(enabled.checking.active).toBe(true);
  expect(enabled.tiers?.length).toBeGreaterThan(0);

  await started;
  expect(chat.cards()).toEqual([]);
  const running = await service.get(30);
  expect(running.checking.active).toBe(true);
  expect(running.checking.steps?.some((s) => s.id === 'read' && s.label === 'Reading packages/web…')).toBe(true);

  const cancelled = await service.cancel(30);
  expect(aborted).toBe(true);
  expect(cancelled.checking.active).toBe(false);
  expect(cancelled.hasSnapshot).toBe(true);
  expect(cancelled.fileCount).toBe(2);

  await expect(service.analyze(30)).rejects.toThrow('Usage limit reached');
  const failed = await service.get(30);
  expect(failed.checking.active).toBe(false);
  expect(failed.checking.error).toContain('Usage limit reached');
  expect(failed.fileCount).toBe(2);
  expect(failed.roles?.length).toBeGreaterThan(0);
});

test('with three parts an audit ends on the final checks, a failed one retried alone, and coverage adds up until files change', async () => {
  const fixture = makeFixture();
  const { repoDir, conn } = fixture;
  const CORE = 'packages/core/src/core.ts';
  writeFiles(repoDir, { [CORE]: 'export const core = 1;\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'core');
  const isSeams = (prompt: string): boolean => prompt.includes('cross-part pass of a deep audit');
  const isStructure = (prompt: string): boolean => prompt.includes('Structure & design pass');
  const design = {
    ...homeClaim, kind: 'built_twice', path: LOGIN, quote: 'export const login = (x: number) => (x > 0 ? x : 0);',
    support: [{ path: HOME, quote: homeClaim.quote, quoteLine: 1 }], refactor: { preserve: 'Output.', firstStep: 'Share it.', check: 'Compare.' },
  };
  let seamsFails = true;
  let fastReads: string[] | null = null;
  const asked: string[] = [];
  const service = new ArchitectureService({
    conn, repoDir, ...deepDeps(fixture),
    analyzeRunner: async ({ pass, prompt }) => {
      if (pass === 'map') return { model: null, text: DRAWN_MAP };
      if (pass === 'synthesis') {
        asked.push('synthesis');
        return { model: null, text: synthesisReply(prompt) };
      }
      if (isStructure(prompt)) {
        asked.push('structure');
        return { model: null, text: JSON.stringify({ structure: [design] }) };
      }
      asked.push(isSeams(prompt) ? 'seams' : 'part');
      if (isSeams(prompt) && seamsFails) throw new Error('Architecture review timed out');
      if (isSeams(prompt)) return { model: null, text: NO_QUALITY };
      const findings = prompt.includes(OF_WEB) ? [{ ...homeClaim, kind: 'built_twice', linkedFiles: [LOGIN] }] : [];
      const text = JSON.stringify({ findings, approaches: [], structure: [] });
      return { model: null, text: pass === 'reader' ? readerReply(prompt, text) : text, reads: fastReads ?? [] };
    },
  });
  cleanups.push(() => { void service.close(); });

  const partial = await service.analyze(undefined, 'deep');
  // A failed connections check still lets the design check finish.
  expect(asked).toEqual(['part', 'part', 'part', 'seams', 'structure']);
  expect(partial.review?.deepAudit).toMatchObject({ state: 'partial', covered: 3 });
  expect(partial.checking.error).toContain('1 of 5 audit passes failed');
  expect(partial.review).toMatchObject({ filesRead: 3, filesAudited: 3 });

  seamsFails = false;
  asked.length = 0;
  const complete = await service.analyze(undefined, 'deep');
  expect(asked).toEqual(['seams', 'synthesis']);
  expect(complete.checking.error).toBeNull();
  // A design issue is listed under its stable ID and never lowers health.
  expect(complete.findings).toContainEqual(expect.objectContaining({ path: LOGIN, area: 'structure', key: expect.stringMatching(/^structure:v1:/) }));
  expect(complete.findings).toContainEqual(expect.objectContaining({ kind: 'built_twice', path: HOME, linkedFiles: [LOGIN] }));
  expect(complete.review).toMatchObject({ filesRead: 3, filesAudited: 3, deepAudit: { state: 'complete', chunks: 3 } });

  // A Fast review skips the seams pass; the changed file is no longer counted as audited unless it is read again.
  writeFiles(repoDir, { [CORE]: 'export const core = 2;\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'change core');
  expect((await service.scan()).review).toMatchObject({ filesAudited: 2 });
  asked.length = 0;
  fastReads = [HOME];
  const fast = await service.analyze();
  expect(asked).toEqual(['part']);
  expect(fast.review).toMatchObject({ depth: 'fast', filesAudited: 2 });
});

test('a file changed after a partly failed first audit is no longer counted as audited', async () => {
  const fixture = makeFixture();
  const { repoDir, conn } = fixture;
  let serverFails = true;
  const service = new ArchitectureService({
    conn, repoDir, ...deepDeps(fixture),
    analyzeRunner: async (request) => {
      if (serverFails && request.prompt.includes('=== file "packages/server/')) throw new Error('Architecture review timed out');
      return { model: null, text: cleanReply(request) };
    },
  });
  cleanups.push(() => { void service.close(); });
  expect((await service.analyze(undefined, 'deep')).review).toMatchObject({ reviewCommitId: null, filesAudited: 1 });

  serverFails = false;
  writeFiles(repoDir, { [HOME]: 'export const home = () => "changed";\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'change home');
  expect((await service.scan()).review).toMatchObject({ filesAudited: 0 });
  expect((await service.analyze(undefined, 'deep')).review).toMatchObject({ filesRead: 2, filesAudited: 2 });
});

test('audit coverage counts source files only, leaving tests out of both sides', async () => {
  const fixture = makeFixture();
  const { repoDir, conn } = fixture;
  const helper = 'packages/web/test/helpers.ts';
  writeFiles(repoDir, { [helper]: 'export const helper = 1;\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'add test helper');
  const service = new ArchitectureService({
    conn, repoDir, ...deepDeps(fixture),
    analyzeRunner: async (request) => ({ model: null, text: cleanReply(request) }),
  });
  cleanups.push(() => { void service.close(); });

  const view = await service.analyze(undefined, 'deep');
  expect(view).toMatchObject({ fileCount: 3, auditableFileCount: 2, review: { filesRead: 2, filesAudited: 2, deepAudit: { files: 2, covered: 2 } } });
});

const CORE = 'packages/core/src/core.ts';
const AUDIT_PARTS = ['web', 'server', 'core'] as const;
const AUDIT_FILES = { web: HOME, server: LOGIN, core: CORE } as const;

interface HeldPass {
  readonly name: string;
  readonly signal: AbortSignal;
  readonly answer: () => void;
  readonly fail: () => void;
}

/** A three-part project whose every reviewer waits for the test to answer it. */
function parallelAudit(width: number) {
  const fixture = makeFixture();
  const { root, repoDir, conn } = fixture;
  writeFiles(repoDir, { [CORE]: 'export const core = 1;\n' });
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'core');
  const lines = { web: homeClaim.quote, server: 'export const login = (x: number) => (x > 0 ? x : 0);', core: 'export const core = 1;' };
  const held: HeldPass[] = [];
  const asked: string[] = [];
  let arrived = (): void => undefined;
  const nameOf = (pass: string, prompt: string): string => {
    if (pass === 'map' || pass === 'synthesis') return pass;
    if (prompt.includes('Structure & design pass')) return 'design';
    if (prompt.includes('cross-part pass of a deep audit')) return 'connections';
    return AUDIT_PARTS.find((part) => prompt.includes(`=== file "packages/${part}/`))!;
  };
  const textOf = (name: string, prompt: string): string => {
    if (name === 'map') return DRAWN_MAP;
    if (name === 'synthesis') return synthesisReply(prompt);
    const part = AUDIT_PARTS.find((each) => each === name);
    if (!part) return NO_QUALITY;
    const findings = [{ ...homeClaim, path: AUDIT_FILES[part], quote: lines[part] }];
    const approaches = [{ id: 'access', title: `Access in ${part}`, status: part === 'core' ? 'rethink' : 'good', files: [AUDIT_FILES[part]] }];
    return readerReply(prompt, JSON.stringify({ findings, approaches, structure: [] }));
  };
  const deps = deepDeps(fixture);
  const { blobs } = deps;
  let clock = 1_000;
  const service = new ArchitectureService({
    conn, repoDir, ...deps, parallelism: () => width, now: () => ++clock,
    analyzeRunner: ({ pass, prompt, signal, onSession }) => new Promise((resolve, reject) => {
      const name = nameOf(pass, prompt);
      asked.push(name);
      onSession?.(name);
      const end = (settle: () => void) => () => { onSession?.(null); settle(); };
      signal.addEventListener('abort', end(() => reject(signal.reason)), { once: true });
      held.push({
        name, signal, fail: end(() => reject(new Error(`${name} broke`))),
        answer: end(() => resolve({ model: null, text: textOf(name, prompt) })),
      });
      arrived();
    }),
  });
  cleanups.push(() => { void service.close(); });
  /** The next `count` reviewers to start, in plan order. */
  const take = async (count: number): Promise<HeldPass[]> => {
    while (held.length < count) await new Promise<void>((resolve) => { arrived = resolve; });
    const order = ['map', 'core', 'server', 'web', 'connections', 'design', 'synthesis'];
    return held.splice(0).sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  };
  const shown: { label: string; pct: number; session: string | null }[] = [];
  cleanups.push(conn.onChange(({ table }) => {
    const rail = table === 'architecture_checking' ? service.railState() : null;
    if (rail) shown.push({ label: rail.label, pct: rail.progressPct, session: rail.sessionId });
  }));
  const run = () => service.analyze(undefined, 'deep');
  const names = (passes: readonly HeldPass[]): string[] => passes.map(({ name }) => name);
  const savedRows = (): number => (conn.db.prepare('SELECT count(*) AS n FROM architecture_audit_slots').get() as { n: number }).n;
  return { root, repoDir, conn, blobs, service, run, take, names, asked, held, shown, savedRows };
}

/** Answers every reviewer of one clean audit, `width` at a time, the last of each group first. */
async function answerAll(audit: ReturnType<typeof parallelAudit>, width: number) {
  const running = audit.run();
  const groups: string[][] = [];
  for (const phase of [1, 3, 2, 1]) {
    for (let left = phase; left > 0; left -= width) {
      const passes = await audit.take(Math.min(width, left));
      groups.push(audit.names(passes));
      for (const pass of passes.reverse()) pass.answer();
    }
  }
  return { view: await running, groups };
}

test('Deep passes run side by side in phases and merge like a serial run, whichever finishes first', async () => {
  const results = [];
  for (const width of [1, 2, 3]) {
    const audit = parallelAudit(width);
    const { view, groups } = await answerAll(audit, width);
    expect(groups.flat()).toHaveLength(7);
    if (width === 3) expect(groups).toEqual([['map'], [...AUDIT_PARTS].sort(), ['connections', 'design'], ['synthesis']]);
    expect(view.checking).toMatchObject({ error: null, progressPct: 100 });
    results.push({ findings: view.findings, patterns: view.patterns });
  }
  expect(results[0]!.findings).toHaveLength(3);
  expect(results[1]).toEqual(results[0]);
  expect(results[2]).toEqual(results[0]);
});

test('Deep progress counts verified passes, never drops and keeps one transcript link', async () => {
  const audit = parallelAudit(3);
  await answerAll(audit, 3);
  const percents = audit.shown.map(({ pct }) => pct);
  expect(percents).toEqual([...percents].sort((a, b) => a - b));
  expect(audit.shown).toContainEqual({ label: 'Drawing the system map…', pct: 5, session: 'map' });
  // The link follows the earliest reviewer still at work.
  expect(audit.shown).toContainEqual(expect.objectContaining({ label: expect.stringMatching(/^Reading .+ \(1 of 3\)…$/), pct: 17 }));
  expect(audit.shown).toContainEqual(expect.objectContaining({ label: 'Checking connections…', pct: 56 }));
  expect(audit.shown).toContainEqual(expect.objectContaining({ label: 'Combining findings…', pct: 82 }));
  expect(audit.shown.every(({ label }) => !label.includes('.ts'))).toBe(true);
});

test('a failed part blocks both final checks, and the retry asks only for what is missing without losing progress', async () => {
  const audit = parallelAudit(3);
  const chat = leadChat(audit.conn);
  const failedRun = audit.run();
  (await audit.take(1))[0]!.answer();
  const [core, server, web] = await audit.take(3);
  server!.fail();
  core!.answer();
  web!.answer();
  const partial = await failedRun;
  expect(audit.asked).toHaveLength(4);
  expect(partial.checking).toMatchObject({ error: expect.stringContaining('1 of 3 audit passes failed'), progressPct: 43 });
  expect(partial.checking.files.every((file) => file.status === 'pending')).toBe(true);
  expect(partial.reviewCommitId).toBeNull();
  // The header, the map and the two answered Readers, which hold claims and no source.
  expect(audit.savedRows()).toBe(4);
  expect(audit.blobs.list().every((hash) => !audit.blobs.read(hash).includes('"content"'))).toBe(true);

  audit.asked.length = 0;
  audit.shown.length = 0;
  audit.service.startAnalyzeAsync({ depth: 'deep', sessionId: chat.id });
  const [retried] = await audit.take(1);
  expect(retried!.name).toBe('server');
  expect(audit.shown.at(-1)).toMatchObject({ label: expect.stringMatching(/^Reading server.* \(2 of 3\)…$/), pct: 43 });
  retried!.answer();
  const finals = await audit.take(2);
  expect(audit.names(finals)).toEqual(['connections', 'design']);
  const running = audit.run();
  for (const pass of finals) pass.answer();
  (await audit.take(1))[0]!.answer();
  const complete = await running;
  expect(complete.checking.error).toBeNull();
  expect(complete.findings.map(({ path }) => path).sort()).toEqual([CORE, LOGIN, HOME]);
  expect(audit.savedRows()).toBe(0);
});

test.each(['connections', 'design'])('a failed %s check lets the other finish and is retried alone', async (broken) => {
  const audit = parallelAudit(3);
  const chat = leadChat(audit.conn);
  audit.service.startAnalyzeAsync({ depth: 'deep', sessionId: chat.id });
  const running = audit.run();
  (await audit.take(1))[0]!.answer();
  for (const pass of await audit.take(3)) pass.answer();
  for (const pass of await audit.take(2)) (pass.name === broken ? pass.fail : pass.answer)();
  expect((await running).checking.error).toContain('1 of 5 audit passes failed');
  // A partly failed audit's card keeps the share it got through.
  expect(chat.cards().at(-1)).toMatchObject({ state: 'completed', progressPct: 69, label: 'Incomplete' });
  const [report] = chat.reports().map(({ body }) => body);
  expect(report).toContain('Architecture Deep audit is incomplete');
  expect(report).toContain('Read 3 of 3 files (3 of 3 folder groups). Architect: claude/opus. Code Reader: claude/opus.');
  expect(report).not.toContain('finished');

  const retry = audit.run();
  const [only] = await audit.take(1);
  expect(only!.name).toBe(broken);
  only!.answer();
  (await audit.take(1))[0]!.answer();
  expect((await retry).checking.error).toBeNull();
});

test('cancel stops the working and queued reviewers and keeps the answers already verified', async () => {
  const audit = parallelAudit(2);
  const first = audit.run();
  (await audit.take(1))[0]!.answer();
  const [finished, working] = await audit.take(2);
  finished!.answer();
  const [next] = await audit.take(1);
  await audit.service.cancel();
  const cancelled = await first;
  expect([working!.signal.aborted, next!.signal.aborted]).toEqual([true, true]);
  // The final checks were still queued.
  expect(audit.asked).toHaveLength(4);
  expect(audit.savedRows()).toBe(3);
  expect(cancelled).toMatchObject({ checking: { active: false, error: null }, findings: [] });
  expect(git(audit.repoDir, 'worktree', 'list').split('\n')).toHaveLength(1);

  audit.asked.length = 0;
  const retry = audit.run();
  for (const pass of await audit.take(2)) pass.answer();
  for (const pass of await audit.take(2)) pass.answer();
  (await audit.take(1))[0]!.answer();
  expect((await retry).findings).toHaveLength(3);
  expect([...audit.asked].sort()).toEqual([working!.name, next!.name, 'connections', 'design', 'synthesis'].sort());
  // The finished audit leaves no saved answers behind.
  expect(audit.savedRows()).toBe(0);
  expect(audit.blobs.list()).toEqual([]);
});

test('lost saved answers make the retry ask every Reader and check again', async () => {
  const audit = parallelAudit(3);
  const failedRun = audit.run();
  (await audit.take(1))[0]!.answer();
  const [core, server, web] = await audit.take(3);
  core!.answer();
  server!.fail();
  web!.answer();
  await failedRun;
  for (const hash of audit.blobs.list()) new BlobStore(join(audit.root, 'blobs')).remove(hash);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  cleanups.push(() => warn.mockRestore());

  // A fresh store, as after a restart: nothing is cached. The map was saved with its own answer, so it is not redrawn.
  const asked: string[] = [];
  const restarted = new ArchitectureService({
    conn: audit.conn, repoDir: audit.repoDir, blobs: new BlobStore(join(audit.root, 'blobs')),
    worktrees: testWorktrees(audit.conn, audit.root, audit.repoDir), snapshots: architectSnapshots,
    analyzeRunner: async (request) => {
      asked.push(request.pass);
      return { model: null, text: cleanReply(request) };
    },
  });
  cleanups.push(() => { void restarted.close(); });
  expect((await restarted.analyze(undefined, 'deep')).checking.error).toBeNull();
  expect(asked).toEqual(['reader', 'reader', 'reader', 'quality', 'quality', 'synthesis']);
});

/** A Lead chat that asks for background reviews, and the card and reports it is given. */
function leadChat(conn: ReturnType<typeof testProject>, create = true) {
  const id = '11111111-2222-4333-8444-555555555555';
  if (create) seedPrimaryLead(conn, id, { model: 'opus', state: 'open' });
  return {
    id,
    reported: () => nextChange(conn, 'agent_mail'),
    cards: () => (conn.db.prepare("SELECT payload_json AS payload FROM items WHERE session_id = ? AND item_key LIKE 'architecture:%' ORDER BY ordinal").all(id) as { payload: string }[])
      .map((row) => JSON.parse((JSON.parse(row.payload) as { text: string }).text) as Record<string, unknown>),
    reports: () => (conn.db.prepare('SELECT kind, body FROM agent_mail WHERE recipient_session_id = ? ORDER BY id').all(id) as { kind: string; body: string }[]),
  };
}

function addChat(conn: ReturnType<typeof testProject>, id: string): void {
  conn.db.prepare("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES (?, 'Chat', 'claude', 'open', 1, 1)").run(id);
}

const storedReviews = (conn: ReturnType<typeof testProject>) => conn.db.prepare(`SELECT json_extract(detail, '$.windowDays') AS windowDays,
  (SELECT count(*) FROM lead_watch AS w WHERE w.work_key = b.work_key) AS watchers FROM lead_background AS b ORDER BY windowDays`).all();

const cardStates = (conn: ReturnType<typeof testProject>, sessionId: string) => (conn.db
  .prepare("SELECT json_extract(payload_json, '$.state') AS state FROM items WHERE session_id = ? AND item_key LIKE 'architecture:%'")
  .all(sessionId) as { state: string }[]).map(({ state }) => state);

const mailCount = (conn: ReturnType<typeof testProject>, sessionId: string): number =>
  (conn.db.prepare('SELECT count(*) AS n FROM agent_mail WHERE recipient_session_id = ?').get(sessionId) as { n: number }).n;

test('a review follows its stored watchers when they move, and a queued quiet one is stored until it settles', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  for (const id of ['source', 'successor', 'other']) addChat(conn, id);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { entered, started } = runnerEntry();
  const service = new ArchitectureService({
    conn, repoDir, recordsDir,
    analyzeRunner: async (request) => {
      entered();
      await gate;
      return { model: null, text: cleanReply(request) };
    },
  });
  cleanups.push(() => { void service.close(); });
  for (const sessionId of ['source', 'other', 'source']) service.startAnalyzeAsync({ sessionId });
  const quiet = service.analyze(7);
  await started;
  expect(storedReviews(conn)).toEqual([{ windowDays: 7, watchers: 0 }, { windowDays: 30, watchers: 2 }]);

  // What a handover does to the stored subscription.
  conn.db.exec("UPDATE lead_watch SET session_id = 'successor' WHERE session_id = 'source'; UPDATE sessions SET archived_at = 2 WHERE id = 'source'");
  release();
  await quiet;

  expect(conn.prepare("SELECT count(*) AS n FROM domain_events WHERE kind = 'architecture.audit_ready'").get()).toEqual({ n: 1 });
  expect(['source', 'successor', 'other'].map((id) => [mailCount(conn, id), cardStates(conn, id)])).toEqual([
    [0, ['running']], [0, ['completed']], [0, ['completed']],
  ]);
  expect(storedReviews(conn)).toEqual([]);
});

test('the shared health summary matches the view and the report, and follows "Keep as-is"', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  const chat = leadChat(conn);
  const service = new ArchitectureService({
    conn, repoDir, recordsDir,
    analyzeRunner: async ({ pass }) => ({
      model: null, text: pass === 'quality' ? JSON.stringify({ approaches: [], bugs: [{ ...homeClaim, severity: 'trouble' }], structure: [] }) : DRAWN_MAP,
    }),
  });
  cleanups.push(() => { void service.close(); });
  const reported = chat.reported();
  service.startAnalyzeAsync({ sessionId: chat.id });
  await reported;
  const summary = () => summarizeArchitectureHealth(parseStoredSnapshot(latestSnapshotRow(conn, 30)!.snapshotJson)!, readSuppressions(conn));

  const view = await service.get();
  expect(summary()).toMatchObject({ openHighCount: 1, health: { healthPct: view.healthPct } });
  expect(view.healthPct).toBeLessThan(100);
  expect(chat.reports().at(-1)!.body).toContain('High priority: 1,');

  const kept = await service.keepAsIs({ findingKey: view.findings[0]!.key, keptAsIs: true });
  expect(summary()).toMatchObject({ openHighCount: 0, health: { healthPct: kept.healthPct } });
  expect(kept.healthPct).toBe(100);
});

test('startAnalyzeAsync returns at once, keeps one live card in the calling chat and mails it the report', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  const chat = leadChat(conn);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { entered, started } = runnerEntry();
  let tick = 1_000;
  const service = new ArchitectureService({
    conn, repoDir, recordsDir, now: () => (tick += 1_000),
    analyzeRunner: async ({ pass }) => {
      entered();
      await gate;
      const quality = JSON.stringify({ approaches: [], bugs: [homeClaim], structure: [{
        ...homeClaim, kind: 'built_twice', support: [{ path: LOGIN, quote: 'export const login = (x: number) => (x > 0 ? x : 0);', quoteLine: 1 }],
        refactor: { preserve: 'Pages.', firstStep: 'Share it.', check: 'Compare.' },
      }] });
      return { model: 'claude/sonnet', text: pass === 'quality' ? quality : JSON.stringify({ systemSummary: 'Web shows pages.', roles: webRoles, parts: {}, findings: {} }) };
    },
  });
  cleanups.push(() => { void service.close(); });

  const reported = chat.reported();
  const first = service.startAnalyzeAsync({ sessionId: chat.id });
  expect(first).toMatchObject({ started: true, alreadyRunning: false, depth: 'fast' });
  expect(chat.cards()).toEqual([expect.objectContaining({ runId: first.runId, state: 'running' })]);
  await started;
  expect(service.railState()).toMatchObject({ runId: first.runId, depth: 'fast', sessionId: null });
  expect(service.startAnalyzeAsync({ sessionId: chat.id })).toMatchObject({ alreadyRunning: true, runId: first.runId });
  expect(() => service.startAnalyzeAsync({ depth: 'deep', sessionId: chat.id })).toThrow('A Fast review is already running');

  release();
  await reported;
  expect(service.railState()).toBeNull();
  expect(chat.cards()).toEqual([expect.objectContaining({ state: 'completed', progressPct: 100, stats: expect.objectContaining({ findings: expect.any(Number) }) })]);
  expect(chat.reports()).toEqual([{ kind: 'report', body: expect.stringContaining('1 bugs, 1 structure') }]);
  const view = await service.get(undefined, 'structure');
  expect(view).toMatchObject({ bugCount: 1, structureCount: 1, findings: [{ area: 'structure', support: [{ path: LOGIN, quoteLine: 1 }], refactor: { check: 'Compare.' } }] });
});

test('a background review that fails or is cancelled says so in the card and the report; a UI-started one reports to the Lead chat', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  const chat = leadChat(conn);
  let fail = true;
  let entry = runnerEntry();
  const service = new ArchitectureService({
    conn, repoDir, recordsDir,
    analyzeRunner: ({ signal }) => {
      if (fail) return Promise.reject(new Error('runner broke'));
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        entry.entered();
      });
    },
  });
  cleanups.push(() => { void service.close(); });

  let reported = chat.reported();
  service.startAnalyzeAsync({ sessionId: chat.id });
  await reported;
  expect(chat.cards().at(-1)).toMatchObject({ state: 'failed', error: 'runner broke' });
  expect(chat.reports().at(-1)!.body).toBe('Architecture Fast review failed: runner broke');

  fail = false;
  reported = chat.reported();
  service.startAnalyzeAsync({ sessionId: chat.id });
  await entry.started;
  await service.cancel();
  await reported;
  expect(chat.cards().at(-1)).toMatchObject({ state: 'cancelled' });
  expect(chat.reports().at(-1)!.body).toBe('Architecture Fast review was cancelled.');
  expect(storedReviews(conn)).toEqual([]);

  entry = runnerEntry();
  reported = chat.reported();
  const fromUi = service.analyze();
  await entry.started;
  // A refused Deep audit adds no card.
  await expect(service.analyze(undefined, 'deep')).rejects.toThrow('A Fast review is already running');
  await service.cancel();
  await Promise.all([fromUi, reported]);
  expect(chat.cards()).toHaveLength(3);
  expect(chat.reports().at(-1)!.body).toBe('Architecture Fast review was cancelled.');

  // A retired Lead chat cannot receive the next review.
  conn.transaction(() => {
    conn.prepare("INSERT INTO lead_handover (source, request, phase, started_at) VALUES (?, 'r', 'preparing', 1)").run(chat.id);
    conn.prepare("UPDATE sessions SET agent_name = 'Lead history', is_primary_lead = 0, state = 'closed', ended_at = 2, archived_at = 2 WHERE id = ?").run(chat.id);
    seedPrimaryLead(conn, 'successor');
  });
  entry = runnerEntry();
  const unwatched = service.analyze();
  await entry.started;
  await service.cancel();
  await unwatched;
  expect(chat.cards()).toHaveLength(3);
  expect(chat.reports()).toHaveLength(3);
});

test('a Deep audit started from the UI gives the primary Lead chat one card and report, also when Lead joins it', async () => {
  const fixture = makeFixture();
  const { repoDir, recordsDir, conn } = fixture;
  const chat = leadChat(conn);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { entered, started } = runnerEntry();
  const service = new ArchitectureService({
    conn, repoDir, recordsDir, ...deepDeps(fixture),
    analyzeRunner: async (request) => {
      entered();
      await gate;
      return { model: null, text: cleanReply(request) };
    },
  });
  cleanups.push(() => { void service.close(); });

  // Copy the committed database at publication, before the live view and report have been built.
  const path = join(fixture.root, 'published.db');
  const off = conn.onChange(({ table }) => {
    if (table !== 'architecture_snapshots' || !conn.prepare("SELECT 1 FROM lead_background WHERE json_extract(detail, '$.published') IS NOT NULL").get()) return;
    off();
    conn.db.prepare('VACUUM INTO ?').run(path);
  });
  cleanups.push(off);
  const reported = chat.reported();
  const fromUi = service.analyze(30, 'deep');
  expect(chat.cards()).toEqual([expect.objectContaining({ depth: 'deep', state: 'running' })]);
  await started;
  expect(service.startAnalyzeAsync({ sessionId: chat.id })).toMatchObject({ alreadyRunning: true, depth: 'deep' });

  release();
  await Promise.all([fromUi, reported]);
  expect(chat.cards()).toEqual([expect.objectContaining({ state: 'completed' })]);
  expect(chat.reports()).toEqual([{ kind: 'report', body: expect.stringContaining('Architecture Deep audit finished.') }]);
  const reopened = openProjectDatabase(path);
  cleanups.push(() => reopened.db.close());
  const next = new ArchitectureService({ conn: reopened, repoDir });
  next.recover();
  next.recover();
  const recovered = leadChat(reopened, false);
  expect(recovered.cards()).toEqual([expect.objectContaining({ state: 'completed', runId: chat.cards()[0]!['runId'] })]);
  expect(recovered.reports()).toEqual([{ kind: 'report', body: expect.stringContaining('Architecture Deep audit finished.') }]);
  await next.close();
});

test.each(['crash', 'drain'])('a review cut short by an engine %s is settled, reported and captured once by the next engine', async (stop) => {
  const fixture = makeFixture();
  const { root, repoDir, recordsDir, conn } = fixture;
  const chat = leadChat(conn);
  const { entered, started } = runnerEntry();
  const service = new ArchitectureService({
    conn, repoDir, recordsDir, ...deepDeps(fixture),
    analyzeRunner: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      entered();
    }),
  });
  cleanups.push(() => { void service.close(); });
  addChat(conn, 'old');
  service.startAnalyzeAsync({ depth: 'deep', sessionId: chat.id });
  service.startAnalyzeAsync({ depth: 'deep', sessionId: 'old' });
  // A queued review nobody watches is kept too.
  service.startAnalyzeAsync({ windowDays: 7 });
  await started;
  conn.db.exec("UPDATE sessions SET archived_at = 2 WHERE id = 'old'");
  if (stop === 'drain') await service.close();
  conn.db.close();

  const reopened = openProjectDatabase(join(root, 'project.db'), () => 1);
  cleanups.push(() => reopened.db.close());
  const after = leadChat(reopened, false);
  expect(after.cards()).toEqual([expect.objectContaining({ state: 'running' })]);
  const next = new ArchitectureService({ conn: reopened, repoDir, recordsDir });
  cleanups.push(() => { void next.close(); });
  next.recover();
  next.start();
  next.start();
  next.recover();
  expect(after.cards()).toEqual([expect.objectContaining({ state: 'failed', endedAt: expect.any(Number), error: 'The engine restarted while this review ran.' })]);
  expect(after.reports().sort((a, b) => a.body.localeCompare(b.body))).toEqual(['Deep audit', 'Fast review'].map(name => ({
    kind: 'report', body: `Architecture ${name} failed: The engine restarted while this review ran.`,
  })));
  expect(storedReviews(reopened)).toEqual([]);
  expect(cardStates(reopened, 'old')).toEqual(['running']);
  expect(mailCount(reopened, 'old')).toBe(0);
});

test('a review that waited for another window shows as under way as soon as it takes over, through its rescan', async () => {
  const { repoDir, recordsDir, conn } = makeFixture();
  const chat = leadChat(conn);
  const { entered, started } = runnerEntry();
  let fail = (): void => undefined;
  const service = new ArchitectureService({
    conn, repoDir, recordsDir,
    analyzeRunner: () => new Promise((_, reject) => {
      fail = () => reject(new Error('runner broke'));
      entered();
    }),
  });
  cleanups.push(() => { void service.close(); });
  const first = service.analyze(30);
  await started;
  const { runId } = service.startAnalyzeAsync({ windowDays: 7, sessionId: chat.id });
  expect(chat.cards().at(-1)).toMatchObject({ runId, label: 'Waiting for another review to finish…' });

  // The first change seen once the queued review is current comes before its rescan is saved.
  const takeover = new Promise<unknown>((resolve) => {
    const off = conn.onChange(({ table }) => {
      const rail = service.railState();
      if (table !== 'architecture_checking' || rail?.runId !== runId) return;
      off();
      resolve({ label: rail.label, card: chat.cards().at(-1)!['label'], scanned: conn.prepare('SELECT count(*) AS n FROM architecture_snapshots WHERE window_days = 7').get() });
    });
    cleanups.push(off);
  });
  fail();
  await expect(first).rejects.toThrow('runner broke');
  expect(await takeover).toEqual({ label: 'Scanning the codebase…', card: 'Scanning the codebase…', scanned: { n: 0 } });
});

test('a finding kept as-is stays listed without being repeated, until its code goes', async () => {
  const { service, prompts, merge } = await reviewedProject(async () => NO_QUALITY, () => [], 'resolved');
  await service.setAutoRefresh(false);
  const home = (await service.get()).findings.find((finding) => finding.path === HOME)!;
  await service.keepAsIs({ findingKey: home.key, keptAsIs: true, note: 'On purpose.' });

  await merge({ [LOGIN]: 'export const login = 1;\n' });
  for (const depth of ['deep', 'fast'] as const) {
    if (depth === 'fast') await merge({ [LOGIN]: 'export const login = 2;\n' });
    expect((await service.analyze(undefined, depth)).findings).toMatchObject([{ key: home.key, keptAsIs: true, status: 'open' }]);
  }
  expect(prompts.find((prompt, at) => at > 0 && prompt.includes(home.key))).toContain('(owner note: On purpose.)');

  await merge({ [HOME]: 'export const home = 1;\n' });
  expect((await service.analyze()).findings).toEqual([]);
});

/** A fixture whose Deep audit is answered at once, recording what each pass was launched with. */
function auditedFixture(extra: Partial<ConstructorParameters<typeof ArchitectureService>[0]> = {}) {
  const fixture = makeFixture();
  const { repoDir, conn } = fixture;
  const deps = deepDeps(fixture);
  const asked: { pass: string; tools: boolean; model: string | undefined; prompt: string }[] = [];
  const restart = (overrides: Partial<ConstructorParameters<typeof ArchitectureService>[0]> = {}) => {
    const service = new ArchitectureService({
      conn, repoDir, ...deps,
      analyzeRunner: async (request) => {
        asked.push({ pass: request.pass, tools: request.tools !== false, model: request.route?.model, prompt: request.prompt });
        return { model: null, text: cleanReply(request) };
      },
      ...extra, ...overrides,
    });
    cleanups.push(() => { void service.close(); });
    return service;
  };
  return { ...fixture, ...deps, asked, restart, service: restart() };
}

test('Lead plans a Deep audit, starts it on one-run models and reads both back, leaving settings alone', async () => {
  const settings = { leadDefault: { runner: 'claude', model: 'opus' } } as const;
  const fixture = auditedFixture({ snapshots: () => ({ config: { settings }, workflows: null, quota: null }) });
  const { service, conn, asked } = fixture;
  const readerModel = { runner: 'codex', model: 'small-reader' } as const;
  knownWindow(conn, readerModel.runner, readerModel.model);
  const lead = architectureReader(fixture, service, 'architecture');
  const read = architectureReader({ ...fixture, conn: testProject() }, service);

  const plan = await lead({ action: 'plan_deep', readerModel }) as { planId: string };
  expect(plan).toMatchObject({ state: 'ready', reader: readerModel, architect: settings.leadDefault });
  await expect(lead({ action: 'analyze', readerModel })).rejects.toThrow('only a Deep audit');
  await expect(service.analyze(undefined, 'fast', { planId: plan.planId })).rejects.toThrow('only a Deep audit');
  expect(await lead({ action: 'analyze', depth: 'deep', readerModel, planId: 'f'.repeat(64) }))
    .toMatchObject({ started: false, plan: { reason: expect.stringContaining('plan has changed') } });
  expect(asked).toEqual([]);

  expect(await lead({ action: 'analyze', depth: 'deep', readerModel, planId: plan.planId }))
    .toMatchObject({ started: true, depth: 'deep', reader: readerModel, files: 2, chunks: 2 });
  await service.analyze(undefined, 'deep', { readerModel });
  expect(asked.filter(({ pass }) => pass === 'reader').map(({ model }) => model)).toEqual(['small-reader', 'small-reader']);
  expect(settings).toEqual({ leadDefault: { runner: 'claude', model: 'opus' } });
  const deepAudit = { state: 'complete', files: 2, covered: 2, architect: settings.leadDefault, reader: readerModel };
  expect(await read({})).toMatchObject({ auditableFileCount: 2, review: { deepAudit } });
  expect(await lead({ action: 'analyze', depth: 'deep' })).toMatchObject({ started: false, plan: { state: 'current' } });

  // Even the smallest summary keeps both models and the counts.
  const view = await service.get();
  const audit = { chunks: 2, completedChunks: 1, activeReaders: 1, covered: 1, files: 2, role: 'reader' as const };
  const crowded = {
    ...view, tiers: [{ id: 't', order: 0, label: 'x'.repeat(20_000), subtitle: '' }],
    checking: { ...view.checking, active: true, audit, steps: [{ id: 'read', label: 'Reading web (2 of 2)…', status: 'running' as const }] },
  };
  const small = architectureReader({ ...fixture, conn: testProject() }, { ...service, get: () => Promise.resolve(crowded) } as unknown as ArchitectureService);
  const summary = await small({});
  expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(16 * 1024);
  expect(summary).toMatchObject({ summaryTruncated: true, auditableFileCount: 2, review: { deepAudit }, checking: { audit, label: 'Reading web (2 of 2)…' } });
});

/** Each top-level part needs its own Reader, so one source file per part exercises the group limits. */
function addGroups(repoDir: string, groups: number): void {
  writeFiles(repoDir, Object.fromEntries(Array.from({ length: groups }, (_, i) => [`bulk${i}/index.ts`, `export const v${i} = ${i};\n`])));
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'bulk');
}

test('a Deep plan counts the files and names both models without asking any model, then reads as current once audited', async () => {
  const readerModel = { runner: 'codex', model: 'small-reader' } as const;
  const snapshots = () => ({
    config: { settings: { leadDefault: { runner: 'claude', model: 'opus' }, architectureReaderModel: readerModel } }, workflows: null, quota: null,
  } as const);
  const live: Promise<unknown>[] = [];
  const { service, conn, repoDir, asked } = auditedFixture({
    snapshots,
    analyzeRunner: async (request) => {
      live.push(service.get().then(({ checking }) => [request.pass, checking.model]));
      asked.push({ pass: request.pass, tools: request.tools !== false, model: request.route?.model, prompt: request.prompt });
      return { model: null, text: cleanReply(request) };
    },
  });
  knownWindow(conn, readerModel.runner, readerModel.model);
  const sourceBytes = [HOME, LOGIN].reduce((sum, path) => sum + statSync(join(repoDir, path)).size, 0);

  const plan = await service.planDeep();
  expect(plan).toMatchObject({
    state: 'ready', files: 2, sourceBytes, chunks: 2, savedChunks: 0, readerStarts: 2, architectStarts: 3,
    architect: { runner: 'claude', model: 'opus' }, reader: readerModel, maxChunks: 0, automaticMaxChunks: 0,
  });
  expect(plan.planId).toEqual(expect.any(String));
  expect(asked).toEqual([]);

  const stale = await service.analyze(undefined, 'deep', { planId: 'an-older-plan' });
  expect(stale.deepPlan).toMatchObject({ planId: plan.planId, reason: expect.stringContaining('The plan has changed') });
  // No review started, so a later read reports no failed one.
  expect((await service.get()).checking).toMatchObject({ active: false, error: null });
  expect(asked).toEqual([]);

  // Never committed, so no part of the audited code.
  writeFiles(repoDir, { 'pyproject.toml': '' });
  const done = await service.analyze(undefined, 'deep', { planId: plan.planId! });
  expect(done.checking.error).toBeNull();
  // Readers run on their own model with no tools; the Architect's passes run on its model, and synthesis gets no tools.
  expect(asked.map(({ pass, model, tools }) => [pass, model, tools])).toEqual([
    ['map', 'opus', true], ['reader', 'small-reader', false], ['reader', 'small-reader', false],
    ['quality', 'opus', true], ['synthesis', 'opus', false],
  ]);
  // While each pass runs, the model named beside the progress is that of the side working.
  expect(await Promise.all(live)).toEqual(asked.map(({ pass, model }) => [pass, model]));
  expect(asked.filter(({ prompt }) => prompt.includes('pyproject.toml'))).toEqual([]);
  expect(await service.planDeep()).toMatchObject({ state: 'current', planId: null, chunks: 2, savedChunks: 2 });
  await service.analyze(undefined, 'deep');
  expect(asked).toHaveLength(5);
  expect(await service.planDeep(undefined, { readerModel: { runner: 'claude', model: 'opus' } })).toMatchObject({ state: 'ready' });
});

test('a Deep audit of more than 8 or 32 groups is ready and starts without confirmation, also after a merge', async () => {
  const { service, repoDir, asked, conn, blobs } = auditedFixture({ debounceMs: 0 });
  addGroups(repoDir, 9);
  const plan = await service.planDeep();
  expect(plan).toMatchObject({ state: 'ready', planId: expect.any(String) });
  expect(plan.chunks).toBeGreaterThan(8);
  const done = await service.analyze(undefined, 'deep');
  expect(done.deepPlan).toBeUndefined();
  expect(done.checking.error).toBeNull();
  expect(asked.filter(({ pass }) => pass === 'reader')).toHaveLength(plan.chunks);

  addGroups(repoDir, 34);
  const huge = await service.planDeep();
  expect(huge).toMatchObject({ state: 'ready', reason: null });
  expect(huge.chunks).toBeGreaterThan(32);

  // The default after-merge schedule audits every group on its own, never refusing for their count.
  const readers = asked.filter(({ pass }) => pass === 'reader').length;
  await dispatchMerge(conn, blobs, service);
  await eventually(async () => expect((await service.get()).review?.deepAudit).toMatchObject({ state: 'complete', chunks: huge.chunks }));
  expect(asked.filter(({ pass }) => pass === 'reader').length - readers).toBe(huge.chunks);
});

test('only a Reader and synthesis are refused every tool by a real runner', async () => {
  const answers: [string, unknown][] = [];
  const { root, repoDir, conn } = makeFixture();
  const deps = deepDeps({ root, repoDir, conn });
  const service = new ArchitectureService({
    conn, repoDir, ...deps,
    spawn: () => {
      const runner = mockRunner(7005, {
        notification: () => undefined,
        request: async (method, params) => {
          if (method === 'session/new') return { sessionId: 'review', configOptions: [{ id: 'model', category: 'model' }] };
          if (method !== 'session/prompt') return {};
          const prompt = (params as { prompt: { text: string }[] }).prompt.map(({ text }) => text).join('');
          const pass = /^receipt: /m.test(prompt) ? 'reader' : prompt.includes('keepFindings') ? 'synthesis'
            : prompt.includes('Structure & design pass') ? 'quality' : 'map';
          answers.push([pass, await runner.peer.request('session/request_permission', {
            sessionId: 'review', toolCall: { toolCallId: 'read', kind: 'read' }, options: [{ optionId: 'once', kind: 'allow_once' }],
          })]);
          runner.peer.notify('session/update', { sessionId: 'review', update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: cleanReply({ pass, prompt }) },
          } });
          return CAPTURED.claude.promptResult;
        },
      });
      return runner.child;
    },
  });
  cleanups.push(() => { void service.close(); });
  expect((await service.analyze(undefined, 'deep')).checking.error).toBeNull();
  const allowed = { outcome: { outcome: 'selected', optionId: 'once' } };
  const denied = { outcome: { outcome: 'cancelled' } };
  expect(answers).toEqual([['map', allowed], ['reader', denied], ['reader', denied], ['quality', allowed], ['synthesis', denied]]);
});

test('a lost lease stops the reviewer that held it and nothing is published', async () => {
  const lost = new AbortController();
  const { service } = auditedFixture({
    strictLease: (work) => work({ leaseId: null, budget: undefined, waitMs: 0, lost: lost.signal }),
    analyzeRunner: async ({ pass, signal }) => {
      if (pass === 'map') return { model: null, text: DRAWN_MAP };
      lost.abort(new Error('Lost agent lease (renewal timed out)'));
      signal.throwIfAborted();
      return { model: null, text: NO_QUALITY };
    },
  });
  await expect(service.analyze(undefined, 'deep')).rejects.toThrow('Lost agent lease');
  expect(await service.get()).toMatchObject({ reviewCommitId: null, checking: { active: false } });
});

test('a failed final save keeps every answer, so the next engine publishes without asking any model again', async () => {
  const { service, conn, asked, restart } = auditedFixture();
  const fail = `CREATE TRIGGER disk_full BEFORE UPDATE ON architecture_snapshots
    WHEN (SELECT count(*) FROM architecture_audit_slots) >= 6 BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
  conn.db.exec(fail);
  await expect(service.analyze(undefined, 'deep')).rejects.toThrow('disk full');
  expect((await service.get()).reviewCommitId).toBeNull();
  expect(asked).toHaveLength(5);

  conn.db.exec('DROP TRIGGER disk_full');
  asked.length = 0;
  const published = await restart().analyze(undefined, 'deep');
  expect(published.checking.error).toBeNull();
  expect(published.review?.deepAudit).toMatchObject({ state: 'complete', covered: 2 });
  expect(asked).toEqual([]);
  expect((conn.db.prepare('SELECT count(*) AS n FROM architecture_audit_slots').get() as { n: number }).n).toBe(0);
});

test('a Fast review after a partial Deep audit ends every pending audit, so the next one keeps what it found', async () => {
  let broken = true;
  const { service, conn, blobs } = auditedFixture({
    analyzeRunner: async (request) => {
      if (broken && request.prompt.includes('=== file "packages/server/')) throw new Error('server broke');
      const text = request.depth === 'fast' ? JSON.stringify({ approaches: [], findings: [homeClaim] }) : cleanReply(request);
      return { model: null, text };
    },
  });
  const pending = () => conn.db.prepare('SELECT DISTINCT window_days AS days FROM architecture_audit_slots').all().map((row) => row.days);
  for (const days of [7, 30] as const) {
    expect((await service.analyze(days, 'deep')).checking.error).toContain('1 of 2 audit passes failed');
    // A partial audit keeps its own answers, and ends one built on the results it replaced.
    expect(pending()).toEqual([days]);
  }
  expect(await service.planDeep(30)).toMatchObject({ savedChunks: 1, readerStarts: 1 });

  expect((await service.analyze(30, 'fast')).findings).toMatchObject([{ path: HOME }]);
  expect([pending(), blobs.list()]).toEqual([[], []]);
  expect(await service.planDeep(30)).toMatchObject({ savedChunks: 0, readerStarts: 2 });

  broken = false;
  const audited = await service.analyze(30, 'deep');
  expect(audited.review?.deepAudit).toMatchObject({ state: 'complete', covered: 2 });
  expect(audited.findings).toMatchObject([{ path: HOME, status: 'open' }]);
});

test('a Reader that never gets a slot says so and leaves the others running', async () => {
  let queued = (): void => undefined;
  const waiting = new Promise<void>((resolve) => { queued = resolve; });
  let leases = 0;
  const { service, asked } = auditedFixture({
    strictLease: (work, signal) => {
      leases += 1;
      if (leases !== 2) return work({ leaseId: null, budget: undefined, waitMs: 0 });
      queued();
      return new Promise((_, reject) => {
        signal!.addEventListener('abort', () => reject(new LeaseError('Could not acquire agent lease (expired)')), { once: true });
      });
    },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  cleanups.push(() => vi.useRealTimers());
  const running = service.analyze(undefined, 'deep');
  await waiting;
  vi.advanceTimersByTime(300_000);
  expect((await running).checking.error).toMatch(/^1 of 2 audit passes failed.*No reviewer slot became free in time\.$/);
  expect(asked.map(({ pass }) => pass)).toEqual(['map', 'reader']);
});

test('an audit stopped by its two-hour limit says so, and the next one asks only for the rest', async () => {
  let reached = (): void => undefined;
  const stuck = new Promise<void>((resolve) => { reached = resolve; });
  let readers = 0;
  const { service, asked, restart } = auditedFixture();
  const slow = restart({
    analyzeRunner: async (request) => {
      if (request.pass === 'reader') readers += 1;
      if (readers < 2) return { model: null, text: cleanReply(request) };
      reached();
      return new Promise((_, reject) => { request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }); });
    },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  cleanups.push(() => vi.useRealTimers());
  const stopped = expect(slow.analyze(undefined, 'deep')).rejects.toThrow('The audit reached its two-hour limit.');
  await stuck;
  vi.advanceTimersByTime(2 * 60 * 60_000);
  await stopped;

  expect((await service.analyze(undefined, 'deep')).review?.deepAudit).toMatchObject({ state: 'complete', covered: 2 });
  expect(asked.map(({ pass }) => pass)).toEqual(['reader', 'quality', 'synthesis']);
});
