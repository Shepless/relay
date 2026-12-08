import type { StepSlotConfig, WorkflowStep } from '@relay-v3/contract';
import { BlobStore, type SqlConnection } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { DISPATCH, dispatchProject, mockRunner } from '../acp/fixture';
import type { Worktrees } from '../git/worktrees';
import { promptAssembler } from '../knowledge/deliver';
import { subscription } from '../routing/fixture';
import { ToolServer } from '../tools/server';
import type { LeaseClient } from '../views/session';
import { liveAdapters, routeOf } from './adapters';
import { workflow } from './fixture';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const [OPUS, GEMINI] = [{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'gemini' }] as const;
const catalog = [OPUS, GEMINI].map((slot) => ({ ...slot, available: true }));
const review: WorkflowStep = { ...(workflow('feature').steps.find((step) => step.step_name === 'review') as WorkflowStep), models: [OPUS, GEMINI] };

/** Slice `s1`'s run `r1` on the `feature` workflow, looking only at the repository, its review dispatch `d1` running. */
function reviewRun(): SqlConnection {
  const conn = dispatchProject('review');
  conn.db.exec(`UPDATE runs SET workflow_slug = 'feature', workflow_kind = 'delivery';
    UPDATE slices SET spec_markdown = 'Build the thing.', lanes_json = '["relay-v3/packages/engine/src/**"]';`);
  return conn;
}

/** A finished, successful dispatch of run `r1` on `route`, ended at `at`. */
const built = (conn: SqlConnection, id: string, stepType: string, route: StepSlotConfig, at: number): void => {
  conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, runner_kind, model_id, created_at, updated_at, ended_at)
    VALUES (?, 'r1', ?, ?, 'ended', 'succeeded', ?, ?, 1, ?, ?)`).run(id, stepType, stepType, route.runner, route.model, at, at);
};

test('a review is routed away from the family of the run\'s latest build, a repair included', () => {
  const conn = reviewRun();
  const availability = { catalog, subscriptions: [subscription('claude', 0)], now: 1 };
  built(conn, 'b1', 'agent', GEMINI, 10);
  expect(routeOf(conn, 'r1', 'feature', review, [], availability)).toMatchObject({ kind: 'dispatch', route: OPUS });

  // The repair on Opus is now the work under review: Gemini, not Opus, reviews it.
  built(conn, 'p1', 'repair', OPUS, 20);
  expect(routeOf(conn, 'r1', 'feature', review, [], availability)).toMatchObject({ kind: 'dispatch', route: GEMINI });
});

test('a review step is prompted with the rules and the packs for the slice\'s lanes, recorded against its session, and one that gives no verdict keeps the reviewer\'s last words', async () => {
  const conn = reviewRun();
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'knowledge', 'engine'), { recursive: true });
  writeFileSync(join(dir, 'knowledge', 'engine', 'pack.md'), '---\ntitle: Engine\npaths: [relay-v3/packages/engine/src/**]\n---\nEngine notes.\n');
  const prompts: string[] = [];
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, recipe: () => Promise.resolve({ kind: 'none' }),
    worktrees: { project: { repoDir: dir } } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    assemble: promptAssembler(conn, { knowledgeDir: join(dir, 'knowledge'), globalRules: async () => '- Be plain.', projectRules: async () => '- v3 only.' }),
    spawn: () => {
      const runner = mockRunner(7, {
        notification: () => undefined,
        request: (method, params) => {
          if (method === 'session/new') return Promise.resolve({ sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] });
          if (method !== 'session/prompt') return Promise.resolve({});
          prompts.push((params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
          // The reviewer says what it found, then ends its turn without calling `verdict`.
          runner.peer.notify('session/update', { sessionId: 't1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Two problems found.' } } });
          return Promise.resolve({ stopReason: 'end_turn' });
        },
      });
      return runner.child;
    },
  });

  const result = await adapters.steps.review.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: review, attempt: 1, triedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined,
  });

  expect(result).toMatchObject({ outcome: 'failed', summary: 'The reviewer gave no verdict. Its last words: Two problems found.' });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatch(/- Be plain\.[\s\S]*- v3 only\.[\s\S]*Engine notes\.[\s\S]*# Slice: Slice s1\n\nBuild the thing\.[\s\S]*relay `verdict` tool/);
  // The pack given is recorded against the step's own session.
  expect(conn.prepare('SELECT s.agent_name AS agent, k.pack_name AS pack FROM knowledge_deliveries AS k JOIN sessions AS s ON s.id = k.session_id').all())
    .toEqual([{ agent: 'reviewer', pack: 'engine' }]);
});

test('liveAdapters acquires and releases agent leases for model steps and test leases for command checks', async () => {
  const conn = reviewRun();
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-lease-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  conn.prepare("UPDATE project_settings SET check_command = 'true' WHERE id = 1").run();
  const events: string[] = [];
  let seq = 0;
  const leases: LeaseClient = {
    requestLease: async (kind) => { const id = `${kind}:${++seq}`; events.push(`req:${id}`); return { granted: true, leaseId: id }; },
    renewLease: async () => 'granted',
    releaseLease: (id) => { events.push(`rel:${id}`); },
  };
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, recipe: () => Promise.resolve({ kind: 'none' }),
    worktrees: { project: { repoDir: dir }, buildFor: () => ({ id: 'w1', path: dir }) } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    leases,
    spawn: () => mockRunner(8, {
      notification: () => undefined,
      request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' }),
    }).child,
  });

  await adapters.steps.review.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: review, attempt: 1, triedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined,
  });
  const testStep = workflow('feature').steps.find((s) => s.step_type === 'command') as WorkflowStep;
  const checked = await adapters.steps.command.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: testStep, attempt: 1, triedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined,
  });
  expect(checked.outcome).toBe('succeeded');
  expect(events).toEqual(['req:agent:1', 'rel:agent:1', 'req:test:2', 'rel:test:2']);
});

test('a docs-only revert (docs, .relay records, .gitignore) takes the docs-scoped check: it rules test proofs of any case and deterministic docs/file/diff proofs, by whom and when, live, without spawning an agent', async () => {
  const conn = reviewRun();
  conn.db.exec(`UPDATE runs SET workflow_slug = 'revert' WHERE id = 'r1';
    INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met, ruled_reason) VALUES
      ('s1', 1, 'tests-pass', 'Docs check passes', 'Tests', 0, 'test asserts a mock'),
      ('s1', 2, 'guide-diff', 'Updated docs/guide.md in diff', 'git diff', 0, 'guide not updated'),
      ('s1', 3, 'readme-file', 'README.md exists in worktree', 'file', 0, NULL),
      ('s1', 4, 'docs-general', 'Docs updated cleanly', 'docs', 0, NULL),
      ('s1', 5, 'missing-doc', 'docs/missing.md exists', 'file', 0, NULL),
      ('s1', 6, 'needs-review', 'Tone checked by human', 'review', 0, NULL),
      ('s1', 7, 'code-file', 'src/config.ts exists', 'file', 0, NULL),
      ('s1', 8, 'outside', '../outside.md exists', 'file', 0, NULL),
      ('s1', 9, 'readme-diff', 'README.md updated', 'git diff', 0, NULL);`);
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-docs-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  // The worktree sits in `dir`, with a doc beside it that a check must not reach through `..`.
  const root = join(dir, 'wt');
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'docs', 'guide.md'), '# Guide\n');
  writeFileSync(join(root, 'README.md'), '# Readme\n');
  writeFileSync(join(root, 'src', 'config.ts'), 'export {};\n');
  writeFileSync(join(dir, 'outside.md'), '# Outside\n');
  let spawned = 0;
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, recipe: () => Promise.resolve({ kind: 'none' }),
    worktrees: {
      project: { repoDir: root },
      buildFor: () => ({ id: 'w1', path: root }),
      changedFiles: async () => ['docs/guide.md', '.relay/records/plan.json', 'web/.gitignore'],
    } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('revert')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => { spawned += 1; throw new Error('must not spawn an agent'); },
  });
  const seen: string[] = [];
  const changed = conn.changed.bind(conn);
  conn.changed = (table, entityId) => { seen.push(`${table}:${entityId}`); changed(table, entityId); };

  const testStep = workflow('revert').steps.find((s) => s.step_type === 'command') as WorkflowStep;
  const result = await adapters.steps.command.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: testStep, attempt: 1, triedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined,
  });

  expect(result).toMatchObject({ outcome: 'succeeded', summary: expect.stringMatching(/^Docs-scoped check passed \(3 doc files/) });
  expect(spawned).toBe(0);
  // a ruling is written whole: a reason left by an earlier not-met ruling is cleared
  const unruled = { met: 0, by: null, at: null, reason: null };
  const ruled = { met: 1, by: testStep.step_name, at: 5, reason: null };
  expect(conn.prepare(`SELECT check_key AS key, met, ruled_by AS by, ruled_at AS at, ruled_reason AS reason
    FROM acceptance_checks WHERE slice_id = 's1' ORDER BY position`).all()).toEqual([
    { key: 'tests-pass', ...ruled },
    { key: 'guide-diff', ...ruled },
    { key: 'readme-file', ...ruled },
    { key: 'docs-general', ...unruled },
    { key: 'missing-doc', ...unruled },
    { key: 'needs-review', ...unruled },
    { key: 'code-file', ...unruled },
    { key: 'outside', ...unruled },
    { key: 'readme-diff', ...unruled },
  ]);
  // the slice's plan view hears of both rulings: the test proofs' and the docs proofs'
  expect(seen.filter((event) => event === 'slices:s1')).toHaveLength(2);
});
