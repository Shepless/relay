import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CAPTURED, mockRunner } from '../acp/fixture';
import { RpcError } from '../acp/rpc';
import { testWorktrees } from '../git/fixture';
import { LeaseError } from '../pipeline/containment';
import { testProject } from '../pipeline/fixture';
import type { AuditHeader, SlotAnswer } from './audit-checkpoint';
import { AuditJournal } from './audit-journal';
import type { PassKind } from './audit-plan';
import { scheduleAudit } from './deep-review';
import { ArchitectureService } from './service';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

const AUDIT: readonly PassKind[] = ['reader', 'reader', 'reader', 'reader', 'reader', 'seams', 'structure', 'synthesis'];
const READERS = [0, 1, 2, 3, 4];
/** How the runners refuse an account (claude-agent-acp, codex-acp): only the code says that a plan's allowance is used up. */
const SIGNED_OUT = new RpcError(-32000, 'Authentication required');
const USED_UP = new RpcError(-32003, "You've hit your session limit");
const THROTTLED = new RpcError(-32603, 'API Error: Request rejected (429)');

/** Runs the scheduler with asks that stay open until `flush` answers them all, recording each batch open at once. */
async function run(kinds: readonly PassKind[], { limit = 8, fail = {} as Record<number, unknown>, unsaveable = -1 } = {}) {
  const answers = new Map<number, string>();
  const open: { index: number; settle: () => void }[] = [];
  const waves: number[][] = [];
  let done = false;
  const scheduled = scheduleAudit<string>({
    kinds, limit, signal: new AbortController().signal,
    slots: {
      answer: (index) => answers.get(index),
      save: (index, answer) => {
        if (index === unsaveable) throw new Error('disk full');
        answers.set(index, answer);
      },
    },
    ask: (index) => new Promise((resolve, reject) => {
      open.push({ index, settle: () => (index in fail ? reject(fail[index]) : resolve(`answer ${index}`)) });
    }),
  }).finally(() => { done = true; });
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    if (open.length === 0) continue;
    waves.push(open.map((ask) => ask.index));
    for (const ask of open.splice(0)) ask.settle();
  }
  const failures = await scheduled;
  return { waves, failed: [...failures.keys()], saved: [...answers.keys()].sort((a, b) => a - b) };
}

test('Readers run three wide, then the two final checks together, then synthesis alone', async () => {
  expect((await run(AUDIT)).waves).toEqual([[0, 1, 2], [3, 4], [5, 6], [7]]);
  expect((await run(AUDIT, { limit: 1 })).waves).toEqual([...AUDIT.keys()].map((index) => [index]));
});

test('50 Readers still run three wide, with the final checks and synthesis after all of them', async () => {
  const kinds: PassKind[] = [...Array.from({ length: 50 }, () => 'reader' as const), 'seams', 'structure', 'synthesis'];
  const { waves } = await run(kinds);
  expect(waves.slice(0, 17).every((wave) => wave.length === 3 || wave.length === 2)).toBe(true);
  expect(waves.slice(-2)).toEqual([[50, 51], [52]]);
});

test('a failed Reader keeps its siblings and blocks the final checks; a failed final check blocks synthesis', async () => {
  expect(await run(AUDIT, { fail: { 1: new Error('bad reply') } })).toMatchObject({ failed: [1], saved: [0, 2, 3, 4] });
  expect(await run(AUDIT, { fail: { 5: new Error('bad reply') } })).toMatchObject({ failed: [5], saved: [...READERS, 6] });
});

test('stops starting passes when every other one would fail the same way', async () => {
  for (const systemic of [SIGNED_OUT, USED_UP, THROTTLED, new LeaseError('Lost agent lease (denied)')]) {
    expect(await run(AUDIT, { fail: { 0: systemic } })).toMatchObject({ waves: [[0, 1, 2]], failed: [0], saved: [1, 2] });
  }
  expect(await run(AUDIT, { unsaveable: 1 })).toMatchObject({ waves: [[0, 1, 2]], failed: [1], saved: [0, 2] });
});

test('a real reviewer refused for its account stops the audit, however the runner says so; any other failure does not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-refused-'));
  const repoDir = join(root, 'repo');
  for (const part of ['web', 'server']) {
    mkdirSync(join(repoDir, 'packages', part), { recursive: true });
    writeFileSync(join(repoDir, 'packages', part, 'main.ts'), 'export const main = 1;\n');
  }
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: repoDir }); };
  git('init', '-b', 'main');
  git('add', '.');
  git('commit', '-m', 'init');
  const map = JSON.stringify({ systemSummary: 'Shows pages.', roles: [{ id: 'web', name: 'Web', partId: 'packages/web', paths: ['packages/web/main.ts'] }] });
  /** How many Readers are asked when each is answered by `refuse`: an error thrown, or text said before the turn ends. */
  const readersAsked = async (name: string, refuse: () => string): Promise<number> => {
    const conn = testProject(join(root, `${name}.db`));
    conn.db.exec('UPDATE project_settings SET architecture_enabled = 1 WHERE id = 1');
    // The window the model reported before, without which a Reader cannot be sized.
    conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at) VALUES ('seed', 'Seed', 'claude', 'opus', 'closed', 1, 1);
      INSERT INTO turns (session_id, ordinal, source, state, runner_kind, model_id, context_size, created_at) VALUES ('seed', 1, 'system', 'done', 'claude', 'opus', 200000, 1)`);
    let prompts = 0;
    const service = new ArchitectureService({
      conn, repoDir, blobs: new BlobStore(join(root, 'blobs')), worktrees: testWorktrees(conn, root, repoDir),
      snapshots: () => ({ config: { settings: { leadDefault: { runner: 'claude', model: 'opus' } } }, workflows: null, quota: null }),
      spawn: () => {
        const runner = mockRunner(7100, {
          notification: () => undefined,
          request: (method) => {
            if (method === 'session/new') return { sessionId: 'review', configOptions: [{ id: 'model', category: 'model' }] };
            if (method !== 'session/prompt') return {};
            const text = (prompts += 1) === 1 ? map : refuse();
            runner.peer.notify('session/update', { sessionId: 'review', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
            return CAPTURED.claude.promptResult;
          },
        });
        return runner.child;
      },
    });
    try {
      await service.analyze(30, 'deep').catch(() => undefined);
      return prompts - 1;
    } finally {
      await service.close();
      conn.db.close();
    }
  };
  const throws = (error: Error) => () => { throw error; };
  try {
    expect(await readersAsked('quota', throws(USED_UP))).toBe(1);
    expect(await readersAsked('throttled', throws(THROTTLED))).toBe(1);
    expect(await readersAsked('auth', throws(SIGNED_OUT))).toBe(1);
    expect(await readersAsked('provider', () => '⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.')).toBe(1);
    expect(await readersAsked('other', throws(new Error('runner broke')))).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a restarted audit asks only what the journal lost, and only synthesis when that is all', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-phases-'));
  const conn = openProjectDatabase(join(root, 'project.db'));
  const store = { conn, blobs: new BlobStore(join(root, 'blobs')) };
  const route = { runner: 'work', model: 'opus' } as const;
  const reader = (path: string) => ({ kind: 'reader' as const, partId: null, files: [{ path, digest: path }] });
  const header: AuditHeader = {
    commitSha: 'a'.repeat(40), windowDays: 30, versions: { scanner: 1, blueprint: 1, planner: 1, prompt: 1, verifier: 1 },
    routes: { architect: route, reader: route }, profile: { sourceBytes: 1, promptBytes: 2 },
    passes: [reader('a.ts'), reader('b.ts'), { kind: 'structure' }, { kind: 'synthesis' }],
    baseline: { findings: [], patterns: [] }, priorIds: [], changedPaths: [], candidates: [],
  };
  const claims: SlotAnswer = { route, reply: { findings: [], approaches: [] } };
  const selection: SlotAnswer = { route, reply: { keepFindings: [], keepApproaches: [], duplicates: [], reject: [] } };
  const signal = new AbortController().signal;
  const resume = async (journal: AuditJournal, failing: number | null) => {
    const asked: number[] = [];
    await scheduleAudit<SlotAnswer>({
      kinds: header.passes.map((pass) => pass.kind), slots: journal, limit: 3, signal,
      ask: async (index) => {
        asked.push(index);
        if (index === failing) throw new Error('bad reply');
        return index === 3 ? selection : claims;
      },
    });
    return asked;
  };
  try {
    expect(await resume(AuditJournal.start(store, header), 1)).toEqual([0, 1]);
    expect(await resume(AuditJournal.restore(store, header)!, 3)).toEqual([1, 2, 3]);
    expect(await resume(AuditJournal.restore(store, header)!, null)).toEqual([3]);
    expect(await resume(AuditJournal.restore(store, header)!, null)).toEqual([]);
  } finally {
    conn.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
