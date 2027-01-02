import { GUIDE_INDEX, readGuide } from '../../src/guardrails/guides';
import { parseSurfaceDetails, type DispatchId, type ResolvedMcpServer, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, EngineeringStandardsStore, OwnersStore, writeProjectChecks, writeSetup, type SqlConnection } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { externalMcp } from '../../src/acp/external-mcp';
import { DISPATCH, dispatchProject, mockRunner } from '../_helpers/acp';
import type { Worktrees } from '../../src/git/worktrees';
import { promptAssembler } from '../../src/files/prompt';
import { subscription } from '../_helpers/routing';
import { ToolServer } from '../../src/tools/server';
import { leasedBy, type LeaseClient } from '../../src/views/session';
import type { DeploymentTarget, ReleaseJobOutput } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { commit, sh, tempRepo, testWorktrees } from '../_helpers/git';
import type { HostBridge, HostInput } from '../../src/tools/preview';
import { COMPANION_DEPLOYMENT } from '../_helpers/images';
import { ReleaseRunner } from '../../src/release/runner';
import { computePublishPlan } from '../../src/release/publish-plan';
import { ReleaseStore, TAKEN_VERSION } from '../../src/release/store';
import type { SliceId } from '@relay-v3/contract';
import { liveAdapters, releaseNotes, runCheck, setUpBuild, stepTask, type LiveDeps } from '../../src/pipeline/adapters';
import { JobCaller } from '../../src/pipeline/remote';
import { SetupError } from '../../src/execution/setup-command';
import { CHANGED_FILES_ENV } from '../../src/execution/check-execution';
import { addPlannedSlice, assembleEngine, seedProject, waitUntil, writeIn } from '../_helpers/assembled';
import { addSlice, sliceRow, testProject, workflow } from '../_helpers/pipeline';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** A new temp folder, removed after the test. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const [OPUS, GEMINI] = [{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'gemini' }] as const;
const catalog = [OPUS, GEMINI].map((slot) => ({ ...slot, available: true }));
const review: WorkflowStep = { ...(workflow('feature').steps.find((step) => step.step_name === 'review') as WorkflowStep), models: [OPUS, GEMINI] };

/** Slice `s1`'s run `r1` on the `feature` workflow, looking only at the repository, its review dispatch `d1` running. */
function reviewRun(): SqlConnection {
  const conn = dispatchProject('review');
  conn.db.exec(`UPDATE runs SET workflow_slug = 'feature', workflow_kind = 'delivery';
    UPDATE slices SET spec_markdown = 'Build the thing.';`);
  return conn;
}

/** The project check run as a merge runs it: recorded on the slice's merge dispatch in `worktree`, its result told as a step outcome. */
async function mergeCheck(deps: LiveDeps, worktree: { id: string; path: string }, signal = new AbortController().signal) {
  const step = workflow('feature').steps.find((s) => s.step_type === 'merge') as WorkflowStep;
  const ran = await runCheck(deps, worktree.path, signal, () => undefined, { sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step, worktree: worktree as never });
  return { outcome: ran.passed ? 'succeeded' : 'failed', summary: ran.summary, failureKind: ran.failureKind };
}

test('a review step is prompted with its core mechanics, its brief, standards and the Living Docs with no host agent consulted, recorded against its session, and one that gives no verdict keeps the reviewer\'s last words', async () => {
  const conn = reviewRun();
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'records', 'docs'), { recursive: true });
  writeFileSync(join(dir, 'records', 'docs', 'engine.md'), '---\ntitle: Engine\nsummary: Engine guide.\nalwaysInclude: true\n---\n\nEngine notes.\n');
  writeFileSync(join(dir, 'records', 'docs', 'style.md'), '---\ntitle: Style\nsummary: Style guide.\nalwaysInclude: false\n---\n\nStyle details.\n');
  new EngineeringStandardsStore(conn, 'project').save(0, [{ do: 'Reuse the engine.', dont: 'Duplicate checks.' }]);
  new OwnersStore(conn).saveApproved(0, 'main', [{
    id: 'engine', job: 'Checks', paths: ['src/engine.ts'], protectedPatterns: ['runCheck('], pureRoots: [],
  }], new Map([['engine', new Map([['runCheck(', 0]])]]));
  const prompts: string[] = [];
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees: { project: { repoDir: dir }, toolsEnv: async () => ({}) } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    assemble: promptAssembler(conn, { recordsDir: join(dir, 'records'), readHost: async () => ({ rev: 1, rows: [{ do: 'Be plain.', dont: 'Use jargon.' }] }) }),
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
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: { ...review, brief: 'Check the plan\'s acceptance.' }, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });

  expect(result).toMatchObject({ outcome: 'failed', summary: 'The reviewer gave no verdict. Its last words: Two problems found.' });
  expect(prompts).toHaveLength(1);
  const first = prompts[0]!;
  expect(first).toContain('| Be plain. | Use jargon. |\n| Reuse the engine. | Duplicate checks. |');
  expect(first.split(GUIDE_INDEX)).toHaveLength(2);
  expect(first).toContain('- `Checks` — `src/engine.ts`');
  expect(first).not.toContain('runCheck(');
  expect(first).not.toContain(readGuide('testing'));
  // The local reviewer needs the records directory to open indexed docs. It belongs only in that index.
  expect(first.replace(`from \`${join(dir, 'records')}/\``, '')).not.toContain(dir);
  expect(first).toMatch(/independent, adversarial reviewer[\s\S]*Be plain\.[\s\S]*Engine notes\.[\s\S]*# Slice: Slice s1\n\nBuild the thing\.[\s\S]*This step's brief:\nCheck the plan's acceptance\.[\s\S]*relay `verdict` tool/);
  expect(first).toContain('- docs/style.md — Style guide.');
  expect(first).not.toContain('Style details.');
  // The review is recorded as handed the build's work; its full text is the step's ask, kept inline or in the blob its hash names.
  const kept = conn.prepare("SELECT json_extract(config_json, '$.handoff.kind') AS kind, json_extract(config_json, '$.handoff.inlineText') AS inline, handoff_blob_hash AS hash FROM step_dispatches WHERE id = ?").get(DISPATCH) as { kind: string; inline: string | null; hash: string | null };
  expect(kept.kind).toBe('build_to_review');
  expect(kept.inline !== null || kept.hash !== null).toBe(true);
  expect(first).toContain(kept.inline ?? new BlobStore(join(dir, 'blobs')).read(kept.hash as string));
  // The docs given whole are recorded against the step's own session.
  expect(conn.prepare('SELECT s.agent_name AS agent, k.pack_name AS pack FROM knowledge_deliveries AS k JOIN sessions AS s ON s.id = k.session_id ORDER BY pack').all())
    .toEqual([{ agent: 'review', pack: 'docs/engine.md' }]);
});

test('a review step\'s prompt names the slice\'s attached records, one missing from disk marked and the step still run', async () => {
  const conn = reviewRun();
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-records-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'records', 'designs'), { recursive: true });
  writeFileSync(join(dir, 'records', 'designs', 'home.html'), '<p>home</p>');
  conn.db.exec(`INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES
    ('s1', 'designs/home.html', 'Match it', 1), ('s1', 'qa/gone.png', '', 1)`);
  const prompts: string[] = [];
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }), recordsDir: join(dir, 'records'),
    worktrees: { project: { repoDir: dir }, toolsEnv: async () => ({}) } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => mockRunner(9, {
      notification: () => undefined,
      request: (method, params) => {
        if (method === 'session/prompt') prompts.push((params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
        return Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' });
      },
    }).child,
  });

  await adapters.steps.review.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: review, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });

  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(`# Attached records\n\n`);
  expect(prompts[0]).toContain(`- Design: ${join(dir, 'records', 'designs/home.html')} (from slice) — Match it\n`);
  expect(prompts[0]).toContain(`- Screenshot: ${join(dir, 'records', 'qa/gone.png')} (from slice) (missing on disk)\n`);
  expect(prompts[0]).toMatch(/\(missing on disk\)\n\n# Step\n\nReview the change/);
});

test('a delivery step starts with only the external MCP servers enabled for all agents, never those scoped to Lead and playbooks', async () => {
  const conn = reviewRun();
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-mcp-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const resolve = (ids: readonly string[]): Promise<ResolvedMcpServer[]> =>
    Promise.resolve(ids.map((id) => ({ transport: 'stdio', id, slug: id, command: `${id}-mcp`, args: [], env: [] })));
  const enabled = [{ id: 'lead-only', slug: 'lead-only', scope: 'lead_and_playbooks' as const }, { id: 'everyone', slug: 'everyone', scope: 'all_agents' as const }];
  const attached: string[][] = [];
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees: { project: { repoDir: dir }, toolsEnv: async () => ({}) } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    externalMcp: externalMcp({ enabled: () => enabled, resolve }),
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => mockRunner(10, {
      notification: () => undefined,
      request: (method, params) => {
        if (method === 'session/new') attached.push((params as { mcpServers: { name: string }[] }).mcpServers.map(({ name }) => name));
        return Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' });
      },
    }).child,
  });

  await adapters.steps.review.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: review, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });

  expect(attached).toEqual([['relay-worker', 'everyone']]);
});

test.each([
  { agent: 'leaves its work uncommitted', selfCommits: false },
  { agent: 'commits its own work', selfCommits: true },
])('a local build whose agent $agent is set up once, its check runs any owed setup in its one test slot, and a check that could not run owes setup again', async ({ selfCommits }) => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = reviewRun();
  conn.db.exec(`UPDATE runs SET pipeline_json = '{"usesWorktree":true}'; UPDATE step_dispatches SET step_type = 'agent' WHERE id = '${DISPATCH}';`);
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'true')").run();
  const log = join(root, 'setup.log');
  conn.transaction(() => writeSetup(conn, { workspaceCommand: `echo ran >> '${log}'` }));
  const setUps = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
  const events: string[] = [];
  let seq = 0;
  // One host for the worktrees' own setups and for the steps and checks, as in the engine.
  const leases: LeaseClient = {
    requestLease: async (kind) => { const id = `${kind}:${++seq}`; events.push(`req:${id}`); return { granted: true, leaseId: id }; },
    renewLease: async () => 'granted',
    releaseLease: (id) => { events.push(`rel:${id}`); },
  };
  const worktrees = testWorktrees(conn, root, repo, { lease: leasedBy(leases, 'test') });
  const deps: LiveDeps = {
    conn, blobs: new BlobStore(join(root, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }), worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    leases,
    spawn: () => mockRunner(8, {
      notification: () => undefined,
      request: (method) => {
        const path = worktrees.buildFor('r1')?.path;
        if (method === 'session/prompt' && path) {
          if (selfCommits) commit(path, { 'app.js': 'built\n' });
          else writeIn(path, 'app.js', 'built\n');
        }
        return Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' });
      },
    }).child,
  };
  const adapters = liveAdapters(deps);
  const context = (step: WorkflowStep) => ({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });
  const build = { ...(workflow('feature').steps.find((s) => s.step_name === 'build') as WorkflowStep), models: [OPUS] };
  const taken = () => events.splice(0).filter((event) => event.startsWith('req:')).map((event) => event.replace(/:\d+$/, ''));

  expect(await adapters.steps.agent.run(context(build))).toMatchObject({ outcome: 'succeeded' });
  expect([setUps(), taken()]).toEqual([1, ['req:agent', 'req:test']]);
  const tree = worktrees.buildFor('r1') as NonNullable<ReturnType<Worktrees['buildFor']>>;
  // The build's own commit owes no second setup: the check takes its one slot and nothing else.
  expect(await mergeCheck(deps, tree)).toMatchObject({ outcome: 'succeeded' });
  expect([setUps(), taken()]).toEqual([1, ['req:test']]);
  // A turn on a copy already set up asks for no test slot.
  await adapters.steps.review.run(context(review));
  expect(taken()).toEqual(['req:agent']);

  // A check that could not run leaves setup owed: the next one sets up first, in its own single slot.
  conn.prepare("UPDATE project_checks SET cwd = 'nowhere'").run();
  expect(await mergeCheck(deps, tree)).toMatchObject({ outcome: 'failed', failureKind: 'did_not_run' });
  conn.prepare("UPDATE project_checks SET cwd = '.'").run();
  expect(await mergeCheck(deps, tree)).toMatchObject({ outcome: 'succeeded' });
  expect([setUps(), taken()]).toEqual([2, ['req:test', 'req:test']]);

  // A setup that fails inside a check ends it as did_not_run (never thrown), and owes setup again.
  conn.transaction(() => writeSetup(conn, { workspaceCommand: 'echo boom; exit 3' }));
  expect(await mergeCheck(deps, tree)).toMatchObject({ outcome: 'failed', failureKind: 'did_not_run', summary: expect.stringContaining('boom') });
  conn.transaction(() => writeSetup(conn, { workspaceCommand: `echo ran >> '${log}'` }));
  expect(await mergeCheck(deps, tree)).toMatchObject({ outcome: 'succeeded' });
  expect([setUps(), taken()]).toEqual([3, ['req:test', 'req:test']]);
});

test('a check queued for its test lease is marked as waiting on its dispatch until the lease is granted or cancelled', async () => {
  const conn = reviewRun();
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-wait-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'true')").run();
  const waiting = () => (conn.prepare("SELECT json_extract(config_json, '$.waitingFor') AS slot FROM step_dispatches WHERE id = ?").get(DISPATCH) as { slot: string | null }).slot;
  const seen: (string | null)[] = [];
  const cancel = new AbortController();
  const leases: LeaseClient = {
    requestLease: async (_kind, _runId, signal) => {
      seen.push(waiting());
      if (signal?.aborted) throw new Error('cancelled');
      return { granted: true, leaseId: 'l1' };
    },
    renewLease: async () => 'granted',
    releaseLease: () => { seen.push(waiting()); },
  };
  const deps = {
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, leases,
    worktrees: { project: { repoDir: dir }, buildFor: () => ({ id: 'w1', path: dir }), setUpIfPending: async () => undefined, finishAdoptions: async () => undefined, invalidateSetup: async () => undefined, changedFiles: async () => [], toolsEnv: async () => ({}) } as unknown as Worktrees,
  } as unknown as LiveDeps;
  const check = (signal: AbortSignal) => mergeCheck(deps, { id: 'w1', path: dir }, signal);

  await check(cancel.signal);
  cancel.abort();
  await expect(check(cancel.signal)).rejects.toThrow('cancelled');

  expect(seen).toEqual(['test_slot', null, 'test_slot']);
  expect(waiting()).toBeNull();
});

test('a dispatch shows setup only while a setup really runs (a fresh build, or one a check sets up), even a silent one, and clears it when it ends or fails', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = reviewRun();
  const waiting = () => (conn.prepare("SELECT json_extract(config_json, '$.waitingFor') AS slot FROM step_dispatches WHERE id = ?").get(DISPATCH) as { slot: string | null }).slot;
  // A setup that prints nothing: what the dispatch says is read the moment the command starts.
  conn.transaction(() => writeSetup(conn, { machine: null, workspaceCommand: 'test ! -e fail' }));
  conn.transaction(() => writeProjectChecks(conn, [{ cwd: '.', command: 'true' }]));
  const seen: (string | null)[] = [];
  const worktrees = testWorktrees(conn, root, repo, { onLaunch: () => { seen.push(waiting()); return () => undefined; } });
  const build = await worktrees.createBuild('r1', 'relay/s1/r1', undefined, { deferSetup: true });
  const context = { dispatchId: DISPATCH, signal: new AbortController().signal, heartbeat: () => undefined };
  const deps = { conn, blobs: new BlobStore(join(root, 'blobs')), now: () => 5, worktrees, leases: { requestLease: async (kind: string) => ({ granted: true, leaseId: kind }), renewLease: async () => 'granted', releaseLease: () => undefined } } as unknown as LiveDeps;

  await setUpBuild(deps, build, context);
  expect(waiting()).toBeNull();
  await setUpBuild(deps, build, context); // already set up: nothing runs and nothing is said
  await worktrees.invalidateSetup(build);
  expect(await mergeCheck(deps, build)).toMatchObject({ outcome: 'succeeded' });
  expect(seen).toEqual(['setup', 'setup']);
  expect(waiting()).toBeNull();

  writeFileSync(join(build.path, 'fail'), '');
  await worktrees.invalidateSetup(build);
  await expect(setUpBuild(deps, build, context)).rejects.toThrow();
  expect(seen).toEqual(['setup', 'setup', 'setup']);
  expect(waiting()).toBeNull();
});

test('a docs-only revert (docs, .relay records, .gitignore) and no test proofs takes the docs-scoped check: it rules deterministic docs/file/diff proofs, by whom and when, live, without spawning an agent', async () => {
  const conn = reviewRun();
  conn.db.exec(`UPDATE runs SET workflow_slug = 'revert' WHERE id = 'r1';
    INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met, ruled_reason) VALUES
      ('s1', 2, 'guide-diff', 'Updated docs/guide.md in diff', 'git diff', 0, 'guide not updated'),
      ('s1', 3, 'readme-file', 'README.md exists in worktree', 'file', 0, NULL),
      ('s1', 4, 'docs-general', 'Docs updated cleanly', 'docs', 0, NULL),
      ('s1', 5, 'missing-doc', 'docs/missing.md exists', 'file', 0, NULL),
      ('s1', 6, 'needs-review', 'Tone checked by human', 'review', 0, NULL),
      ('s1', 7, 'code-file', 'src/config.ts exists', 'file', 0, NULL),
      ('s1', 8, 'outside', '../outside.md exists', 'file', 0, NULL),
      ('s1', 9, 'readme-diff', 'README.md updated', 'git diff', 0, NULL),
      ('s1', 10, 'named-path', 'The guide is updated', 'git diff: docs/guide.md', 0, NULL),
      ('s1', 11, 'review-path', 'The guide reads well', 'review of docs/guide.md', 0, NULL);`);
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
  let clock = 5;
  const deps: LiveDeps = {
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => clock, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees: {
      project: { repoDir: root },
      buildFor: () => ({ id: 'w1', path: root }),
      setUpIfPending: async () => undefined, finishAdoptions: async () => undefined, invalidateSetup: async () => undefined,
      toolsEnv: async () => ({}),
      changedFiles: async () => { clock = 12; return ['docs/guide.md', '.relay/records/plan.json', 'web/.gitignore']; },
    } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('revert')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => { spawned += 1; throw new Error('must not spawn an agent'); },
  };
  const seen: string[] = [];
  const changed = conn.changed.bind(conn);
  conn.changed = (table, entityId) => { seen.push(`${table}:${entityId}`); changed(table, entityId); };

  const result = await mergeCheck(deps, { id: 'w1', path: root });

  expect(result).toMatchObject({ outcome: 'succeeded', summary: expect.stringMatching(/^Docs-scoped check passed \(3 doc files/) });
  expect(spawned).toBe(0);
  // the run is recorded with the time listing the diff took
  expect(conn.prepare("SELECT duration_ms AS ms FROM check_runs WHERE command = 'docs-scoped-check'").get()).toEqual({ ms: 7 });
  // a ruling is written whole: a reason left by an earlier not-met ruling is cleared
  const unruled = { met: 0, by: null, at: null, reason: null };
  const ruled = { met: 1, by: 'merge', at: 12, reason: null };
  expect(conn.prepare(`SELECT check_key AS key, met, ruled_by AS by, ruled_at AS at, ruled_reason AS reason
    FROM acceptance_checks WHERE slice_id = 's1' ORDER BY position`).all()).toEqual([
    { key: 'guide-diff', ...ruled },
    { key: 'readme-file', ...ruled },
    { key: 'docs-general', ...unruled },
    { key: 'missing-doc', ...unruled },
    { key: 'needs-review', ...unruled },
    { key: 'code-file', ...unruled },
    { key: 'outside', ...unruled },
    { key: 'readme-diff', ...unruled },
    { key: 'named-path', ...ruled },
    { key: 'review-path', ...unruled },
  ]);
  // the slice's plan view hears of the docs proofs' ruling
  expect(seen.filter((event) => event === 'slices:s1')).toHaveLength(1);
});

test('a docs-only docs slice with a test proof runs the real project check, so a failing one leaves the proof unmet', async () => {
  const { conn, run, recorded, met } = checkStepOver([{ cwd: '.', command: 'exit 1' }], () => ['docs/guide.md']);
  conn.db.exec("UPDATE runs SET workflow_slug = 'docs' WHERE id = 'r1'");
  expect(await run()).toMatchObject({ outcome: 'failed', failureKind: 'tests_failed' });
  expect(recorded()).toEqual([{ cwd: '.', command: 'exit 1', outcome: 'failed', waited: 1 }]);
  expect(met()).toBe(0);
});

type JobInput = HostInput<'host.release.job'>;

/** Milestone `m1` with one completed slice and release `r1` pinned to a registry recipe, over a repository with an `origin`. */
function registryRelease(): { conn: ReturnType<typeof testProject>; repo: string; root: string } {
  const repo = tempRepo();
  cleanups.push(repo.cleanup);
  const remote = join(repo.root, 'remote.git');
  sh(repo.root, 'init', '--quiet', '--bare', '-b', 'main', remote);
  sh(repo.repo, 'remote', 'add', 'origin', remote);
  sh(repo.repo, 'push', '--quiet', 'origin', 'main');
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  conn.prepare(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, created_at, updated_at)
    VALUES ('r1', 'm1', 'm1:1', 'Engine', ?, 'running', 'v1.0.0', 1, 1)`).run(JSON.stringify({ kind: 'registry', registry: 'localhost:5000', image: 'relay' }));
  conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('u1', 'Release', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('dn1', 'u1', 'release_notes', 'agent', 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'open', 1, 1);`);
  return { conn, repo: repo.repo, root: repo.root };
}

/** The live adapters over `conn` and the repository, with a fake sidecar behind the bridge and leases logged in `events`. */
function releaseLive(conn: SqlConnection, root: string, repo: string, sidecar: (input: JobInput) => ReleaseJobOutput, events: string[], deployment: DeploymentTarget = { integrationKey: 'relay', mode: 'none' }, overrides: Partial<LiveDeps> = {}) {
  let seq = 0;
  const leases: LeaseClient = {
    requestLease: async (kind, runId) => { const id = `${kind}:${++seq}`; events.push(`req:${id}:${runId}`); return { granted: true, leaseId: id }; },
    renewLease: async () => 'granted',
    releaseLease: (id) => { events.push(`rel:${id}`); },
  };
  const bridge = { host: (_name: string, input: JobInput) => Promise.resolve(sidecar(input)) } as unknown as Pick<HostBridge, 'host'>;
  return liveAdapters({
    conn, blobs: new BlobStore(join(root, 'blobs')), now: () => 5, deployment: () => Promise.resolve(deployment),
    worktrees: testWorktrees(conn, root, repo), tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: null, quota: null, agents: null, config: null }), leases, bridge, releasePollMs: 1,
    spawn: () => { throw new Error('a release publish spawns no runner'); },
    ...overrides,
  });
}

const phaseOf = (conn: SqlConnection): unknown => (conn.prepare("SELECT data_json ->> '$.publishPhase' AS phase FROM releases WHERE id = 'r1'").get() as { phase: unknown }).phase;

test('a live registry publish holds a test lease, beats on every poll, records each phase until it is done, and moves past a version taken meanwhile', async () => {
  const { conn, repo, root } = registryRelease();
  // Someone tagged v1.0.0 after the notes chose it: the publish moves to v1.0.1 before anything is built.
  sh(repo, 'tag', '--annotate', 'v1.0.0', '--message', 'Not Relay\'s');
  const pinned = sh(repo, 'rev-parse', 'main');
  const events: string[] = [];
  const seen: string[] = [];
  const adapters = releaseLive(conn, root, repo, (input) => {
    seen.push(`${input.op}${input.op === 'start' ? `:${input.phase}:${input.version}:${input.commitId === pinned}` : ''}@${String(phaseOf(conn))}`);
    const phase = input.op === 'start' ? input.phase : input.jobId as 'build' | 'push';
    return { jobId: phase, phase, status: input.op === 'start' ? 'running' : 'succeeded', image: 'relay', digest: null, outputTail: '', error: null, durationMs: null };
  }, events);
  let beats = 0;
  const published = await adapters.release.publish.publish({
    idempotencyKey: 'm1:1', version: 'v1.0.0', notes: 'Engine', signal: new AbortController().signal, releaseId: 'r1', runId: 'u1', heartbeat: () => (beats += 1),
  });
  await adapters.settled('release:r1');

  expect(published).toEqual({ version: 'v1.0.1', commitId: pinned });
  expect(seen).toEqual(['start:build:v1.0.1:true@build', 'poll@build', 'start:push:v1.0.1:true@push', 'poll@push']);
  expect(beats).toBe(2);
  expect(events).toEqual(['req:test:1:r1', 'rel:test:1']);
  // Past the point of no return the phase stays recorded: only the release's own atomic end clears it.
  expect(phaseOf(conn)).toBe('push');
  expect(conn.prepare("SELECT version, commit_id AS commitId FROM releases WHERE id = 'r1'").get()).toEqual({ version: 'v1.0.1', commitId: pinned });
  expect(sh(join(root, 'remote.git'), 'rev-parse', 'v1.0.1^{commit}')).toBe(pinned);
});

test('a publish refuses the owner\'s version once something else took it, and frees a release stopped at git to take another', async () => {
  const { conn, repo, root } = registryRelease();
  conn.prepare("UPDATE releases SET data_json = json_object('versionSource', 'owner', 'publishPhase', 'git')").run();
  sh(repo, 'tag', 'v1.0.0'); // tagged after the owner chose it
  const adapters = releaseLive(conn, root, repo, () => { throw new Error('nothing may be built'); }, []);
  await expect(adapters.release.publish.publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, releaseId: 'r1', runId: 'u1' }))
    .rejects.toThrow('Version v1.0.0 is already taken');
  expect(conn.prepare('SELECT version, commit_id AS commitId FROM releases').get()).toEqual({ version: 'v1.0.0', commitId: null });
  expect(phaseOf(conn)).toBeNull();
  expect(sh(repo, 'tag', '--list')).toBe('v1.0.0');
});

test('a resumed publish whose version check itself fails keeps the recorded git phase', async () => {
  const { conn, repo, root } = registryRelease();
  conn.prepare("UPDATE releases SET data_json = json_object('versionSource', 'owner', 'publishPhase', 'git')").run();
  const flaky = new Proxy(conn, {
    get: (target, key) => {
      if (key === 'prepare') return (sql: string) => (sql === TAKEN_VERSION ? (() => { throw new Error('database is locked'); })() : target.prepare(sql));
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const adapters = releaseLive(conn, root, repo, () => { throw new Error('nothing may be built'); }, [], undefined, { conn: flaky });
  await expect(adapters.release.publish.publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, releaseId: 'r1', runId: 'u1' }))
    .rejects.toThrow('database is locked');
  expect(phaseOf(conn)).toBe('git');
});

test('the live gate plans companion images by the files changed since the last release and the host\'s registry probe, and a publish records each image it pushes', async () => {
  const { conn, repo, root } = registryRelease();
  const base = sh(repo, 'rev-parse', 'main');
  commit(repo, { 'updater/main.go': 'package main\n' });
  const head = sh(repo, 'rev-parse', 'main');
  conn.prepare('UPDATE releases SET target = ? WHERE id = ?').run(JSON.stringify(COMPANION_DEPLOYMENT), 'r1');
  const asked: unknown[] = [];
  const started: unknown[] = [];
  const startedAt = (): unknown[] => [...new Set(started)]; // every image's job starts at the one commit
  const releaseCommit = (): unknown => (conn.prepare("SELECT commit_id AS commitId FROM releases WHERE id = 'r1'").get() as { commitId: string | null }).commitId;
  const adapters = releaseLive(conn, root, repo, (input) => {
    if (input.op === 'start') started.push(input.commitId);
    if ('targets' in input) {
      asked.push(input);
      return { results: (input.targets as { id: string; image: string; tag: string }[]).map((target) => ({ ...target, status: 'missing', digest: null, error: null })) } as unknown as ReleaseJobOutput;
    }
    const phase = input.op === 'start' ? input.phase : input.jobId as 'build' | 'push';
    return { jobId: phase, phase, status: input.op === 'start' ? 'running' : 'succeeded', image: 'relay', digest: `sha256:${phase}`, outputTail: '', error: null, durationMs: null };
  }, []);

  const facts = await adapters.release.prepareGate(new ReleaseStore(conn).load('r1')!, base);
  expect(facts).toMatchObject({ target: COMPANION_DEPLOYMENT, headCommitId: head });
  expect(await facts?.changedFiles()).toEqual(['updater/main.go']);
  expect(await facts?.changedFilesByBase?.(base)).toEqual(['updater/main.go']);
  await facts?.probe([{ id: 'updater', image: 'acme/updater', tag: 'latest' }]);
  expect(asked).toEqual([{ registry: 'ghcr.io', connectionId: 'conn-1', targets: [{ id: 'updater', image: 'acme/updater', tag: 'latest' }] }]);

  // Without companions there is nothing to plan.
  conn.prepare('UPDATE releases SET target = ? WHERE id = ?').run(JSON.stringify({ ...COMPANION_DEPLOYMENT, companions: undefined }), 'r1');
  expect(await adapters.release.prepareGate(new ReleaseStore(conn).load('r1')!, base)).toBeNull();

  // A publish of a release holding a plan keeps each image's digest as it is pushed, the companion left out among them.
  conn.prepare('UPDATE releases SET target = ? WHERE id = ?').run(JSON.stringify(COMPANION_DEPLOYMENT), 'r1');
  const plan = await computePublishPlan({ target: COMPANION_DEPLOYMENT, version: 'v1.0.0', headCommitId: head, baseCommitId: null, changedFiles: () => Promise.resolve([]), probe: () => Promise.resolve([]), overrides: {}, now: 1 });
  conn.prepare("UPDATE releases SET state = 'awaiting_gate'").run(); // a plan is only written while the release can still change
  conn.transaction(() => new ReleaseStore(conn).savePublishPlan('r1', plan!, 1));
  conn.prepare("UPDATE releases SET state = 'running'").run();
  // Main moves on while the plan is under review: the publish still ships the commit the plan was made at.
  commit(repo, { 'updater/main.go': 'package main // moved\n' });
  const moved = sh(repo, 'rev-parse', 'main');
  expect(moved).not.toBe(head);
  const request = { idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, releaseId: 'r1', runId: 'u1' };
  await adapters.release.publish.publish(request);
  await adapters.settled('release:r1');
  expect(new ReleaseStore(conn).publishedImages('r1').map(({ id, status }) => [id, status])).toEqual([['docs', 'skipped'], ['primary', 'pushed'], ['updater', 'pushed'], ['signer', 'pushed']]);
  expect(startedAt()).toEqual([head]);
  expect(releaseCommit()).toBe(head);
  expect(sh(join(root, 'remote.git'), 'rev-parse', 'v1.0.0^{commit}')).toBe(head);

  // A pin that disagrees with the plan fails before any job starts, and is left as it was.
  conn.prepare("UPDATE releases SET commit_id = ? WHERE id = 'r1'").run(moved);
  started.length = 0;
  await expect(adapters.release.publish.publish(request)).rejects.toThrow('The release commit no longer matches its image plan');
  expect(startedAt()).toEqual([]);
  expect(releaseCommit()).toBe(moved);

  // A retry before git unpins the commit and the plan, so the publish takes main's new head.
  conn.prepare("UPDATE releases SET state = 'held', data_json = json_remove(json_remove(data_json, '$.publishPhase'), '$.publishedImages') WHERE id = 'r1'").run();
  conn.transaction(() => new ReleaseStore(conn).unpinForRetry('r1', 2));
  conn.prepare("UPDATE releases SET target = ? WHERE id = 'r1'").run(JSON.stringify(COMPANION_DEPLOYMENT));
  const fresh = await adapters.release.prepareGate(new ReleaseStore(conn).load('r1')!, base);
  expect(fresh?.headCommitId).toBe(moved);
  conn.transaction(() => new ReleaseStore(conn).savePublishPlan('r1', { ...plan!, headCommitId: moved }, 3));
  conn.prepare("UPDATE releases SET state = 'running' WHERE id = 'r1'").run();
  await adapters.release.publish.publish({ ...request, version: 'v1.0.1' });
  await adapters.settled('release:r1');
  expect(startedAt()).toEqual([moved]);
  expect(releaseCommit()).toBe(moved);
});

test('the live gate pins an unpinned release to the project\'s deployment and announces it even with no companions, and never overwrites a deployment saved meanwhile', async () => {
  const { conn, repo, root } = registryRelease();
  const changes: string[] = [];
  conn.onChange(({ table, entityId }) => changes.push(`${table}:${entityId}`));
  const targetOf = (): string => (conn.prepare("SELECT target FROM releases WHERE id = 'r1'").get() as { target: string }).target;
  conn.prepare("UPDATE releases SET target = '' WHERE id = 'r1'").run();
  const plain = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, []);
  expect(await plain.release.prepareGate(new ReleaseStore(conn).load('r1')!, null)).toBeNull();
  expect(targetOf()).toBe(JSON.stringify({ integrationKey: 'relay', mode: 'none' }));
  expect(changes).toContain('releases:r1');

  // The owner saves a deployment while the project's one is still being read: the stale one must not replace it.
  conn.prepare("UPDATE releases SET target = '' WHERE id = 'r1'").run();
  const racing = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, [], { integrationKey: 'relay', mode: 'none' }, {
    deployment: () => { conn.prepare('UPDATE releases SET target = ? WHERE id = ?').run(JSON.stringify(COMPANION_DEPLOYMENT), 'r1'); return Promise.resolve({ integrationKey: 'relay', mode: 'none' }); },
  });
  const facts = await racing.release.prepareGate(new ReleaseStore(conn).load('r1')!, null);
  expect(targetOf()).toBe(JSON.stringify(COMPANION_DEPLOYMENT));
  expect(facts?.target).toEqual(COMPANION_DEPLOYMENT);
});

test('an aborted live registry publish cancels its sidecar job, releases its lease and keeps the phase it stopped in', async () => {
  const { conn, repo, root } = registryRelease();
  const events: string[] = [];
  const ops: string[] = [];
  const adapters = releaseLive(conn, root, repo, (input) => {
    ops.push(input.op);
    return { jobId: 'job-1', phase: 'build', status: input.op === 'cancel' ? 'cancelled' : 'running', image: 'relay', digest: null, outputTail: '', error: null, durationMs: null };
  }, events);
  const controller = new AbortController();
  let beats = 0;
  await expect(adapters.release.publish.publish({
    idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: controller.signal, releaseId: 'r1', runId: 'u1',
    heartbeat: () => ((beats += 1) === 2 ? controller.abort(new Error('reaped by the watchdog')) : undefined),
  })).rejects.toThrow('reaped by the watchdog');
  expect(ops).toEqual(['start', 'poll', 'cancel']);
  expect(events).toEqual(['req:test:1:r1', 'rel:test:1']);
  expect(phaseOf(conn)).toBe('build');
  expect(sh(repo, 'tag', '--list')).toBe('');
});

test('release notes list only the completed slices, at a constant query cost on 300 slices of which 200 are released', async () => {
  const { conn, repo } = registryRelease();
  commit(repo, { 'package.json': '{"name":"x"}' });
  conn.db.exec(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at)
    SELECT 's' || i, 'm1', 'Slice s' || i, i, CASE WHEN i <= 201 THEN 'released' ELSE 'completed' END, 1, 1 FROM n;`);
  // The open-version check reads `releases_open`, a partial index holding only the open releases, every one of which it needs.
  const allowScans = { releases: 'the partial releases_open index holds only the open releases' };
  const notes = await withinBudget(conn.db, { maxQueries: 5, allowScans }, (db) =>
    releaseNotes({ prepare: (sql) => db.prepare(sql) }, repo, 'r1', new AbortController().signal));
  const listed = notes.notes.split('\n').filter((line) => line.startsWith('- '));
  expect(listed).toHaveLength(100);
  expect(listed[0]).toBe('- Slice s1');
  expect(listed).not.toContain('- Slice s2');
  expect(notes.version).toBe('v0.1.0');
});

test('withLease grants reach the work: the budget and lease wait into runCommand and check_runs, the budget into a writable session only', async () => {
  const conn = reviewRun();
  conn.db.exec("UPDATE runs SET pipeline_json = '{\"usesWorktree\":true}'");
  const { repo: dir, cleanup } = tempRepo();
  cleanups.push(cleanup);
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'true')").run();
  const budget = { cpuCores: 2, nice: 10, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' as const };
  const leases: LeaseClient = {
    requestLease: async (kind) => ({ granted: true, leaseId: kind, resourceBudget: budget }),
    renewLease: async () => 'granted',
    releaseLease: () => undefined,
  };
  let setUps = 0;
  const spawned: { budget: unknown; setUps: number; tools: unknown }[] = [];
  const deps: LiveDeps = {
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees: { project: { repoDir: dir }, buildFor: () => ({ id: 'w1', path: dir, baseCommit: 'base' }), setUpIfPending: async () => { setUps += 1; }, finishAdoptions: async () => undefined, invalidateSetup: async () => undefined, changedFiles: async () => [], toolsEnv: async () => ({ RELAY_TOOLS_MARK: 'prepared' }) } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    leases,
    spawn: (...args: unknown[]) => {
      spawned.push({ budget: args[4], setUps, tools: (args[3] as Record<string, string> | undefined)?.RELAY_TOOLS_MARK });
      return mockRunner(8, {
        notification: () => undefined,
        request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' }),
      }).child;
    },
  };
  const adapters = liveAdapters(deps);
  const context = (step: WorkflowStep) => ({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });
  const steps = workflow('feature').steps;
  const build = { ...(steps.find((s) => s.step_name === 'build') as WorkflowStep), models: [OPUS] };

  await adapters.steps.review.run(context(review));
  await adapters.steps.agent.run(context(build));
  // The review step runs uncontained; the worktree build step is contained by the agent lease's budget, and each starts only once its worktree is
  // set up. Both local runners see the project's prepared tools.
  expect(spawned).toEqual([{ budget: undefined, setUps: 1, tools: 'prepared' }, { budget, setUps: 2, tools: 'prepared' }]);

  expect(await mergeCheck(deps, { id: 'w1', path: dir })).toMatchObject({ outcome: 'succeeded' });
  expect(conn.prepare('SELECT cpu_budget AS cpu, lease_wait_ms >= 0 AS waited FROM check_runs').all()).toEqual([{ cpu: 2, waited: 1 }]);
});

/** A merge check on slice `s1` over `checks`, in a `dir` holding their folders and whose diff (`changed`) is read from git as `changedFiles` says. */
function checkStepOver(checks: { cwd: string; command: string }[], changed: () => string[], setUpIfPending = async (): Promise<void> => undefined) {
  const conn = reviewRun();
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-multi-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const { cwd } of checks) mkdirSync(join(dir, cwd), { recursive: true });
  conn.transaction(() => writeProjectChecks(conn, checks));
  conn.db.exec("INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES ('s1', 1, 'tests', 'Tests pass', 'tests', 0)");
  const leases: LeaseClient = { requestLease: async (kind) => ({ granted: true, leaseId: kind }), renewLease: async () => 'granted', releaseLease: () => undefined };
  const invalidated: string[] = [];
  const worktrees = { project: { repoDir: dir }, buildFor: () => ({ id: 'w1', path: dir, baseCommit: 'base' }), setUpIfPending, finishAdoptions: async () => undefined, invalidateSetup: async ({ id }: { id: string }) => void invalidated.push(id), changedFiles: async () => changed(), toolsEnv: async () => ({}) } as unknown as Worktrees;
  const blobs = new BlobStore(join(dir, 'blobs'));
  const deps: LiveDeps = {
    conn, blobs, now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }), leases,
    worktrees,
    tools: undefined as never, snapshots: () => ({ workflows: null, quota: null, agents: null, config: null }), spawn: () => { throw new Error('no runner here'); },
  };
  const run = () => mergeCheck(deps, { id: 'w1', path: dir, baseCommit: 'base' } as never);
  const recorded = () => conn.prepare('SELECT cwd, command, outcome, lease_wait_ms IS NOT NULL AS waited FROM check_runs ORDER BY id').all().map((row) => ({ ...row }));
  const met = () => (conn.prepare("SELECT met FROM acceptance_checks WHERE check_key = 'tests'").get() as { met: number }).met;
  /** A check run the way a release verify or baseline runs it: no slice record, no diff scope. */
  const unscoped = () => runCheck({ conn, blobs, now: () => 5, leases, worktrees }, dir, new AbortController().signal, () => undefined);
  return { conn, run, recorded, met, unscoped, invalidated };
}

test('a slice build runs the root checks and the subfolder checks its diff touches under one lease, one run each with its folder, and proves its tests only when all pass', async () => {
  let changed = ['game/a.ts'];
  const { conn, run, recorded, met } = checkStepOver([
    { cwd: '.', command: 'true' }, { cwd: 'game', command: 'true' }, { cwd: 'ticket fetcher', command: 'echo fetcher broke; exit 2' },
  ], () => changed);

  // The fetcher is untouched, so it is skipped (its failure would otherwise fail this step).
  expect(await run()).toMatchObject({ outcome: 'succeeded' });
  expect(recorded()).toEqual([{ cwd: '.', command: 'true', outcome: 'passed', waited: 1 }, { cwd: 'game', command: 'true', outcome: 'passed', waited: 1 }]);
  expect(met()).toBe(1);

  // A shared file runs every check; one failing keeps the slice's tests unproven (as at the start) and says which folder failed.
  conn.db.exec("UPDATE acceptance_checks SET met = 0 WHERE check_key = 'tests'");
  changed = ['game/a.ts', 'package.json'];
  expect(await run()).toMatchObject({ outcome: 'failed', failureKind: 'tests_failed', summary: expect.stringMatching(/^The project check in ticket fetcher: [\s\S]*fetcher broke/) });
  expect(recorded().slice(2).map(({ cwd, outcome }) => [cwd, outcome])).toEqual([['.', 'passed'], ['game', 'passed'], ['ticket fetcher', 'failed']]);
  expect(met()).toBe(0);
});

test('a project with machine setup is not set up at worktree creation, and its setup and checks then run with the prepared tools', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(() => { // the prepared tool folders are read-only
    execFileSync('chmod', ['-R', 'u+w', root]);
    cleanup();
  });
  const conn = reviewRun();
  const log = join(root, 'install.log');
  conn.transaction(() => writeSetup(conn, {
    machine: { command: 'mkdir -p "$TOOLS_DIR/bin"', path: ['bin'], os: ['linux', 'darwin'] },
    workspaceCommand: `echo "$PATH" | cut -d: -f1 >> '${log}'`,
  }));
  const worktrees = testWorktrees(conn, root, repo, {}, join(root, 'environments'));
  const build = await worktrees.createBuild('r1', 'relay/s1/r1');
  expect(existsSync(log)).toBe(false);

  await worktrees.setUpIfPending(build);
  const home = readFileSync(log, 'utf8').trim();
  expect(home).toMatch(/environments\/[0-9a-f]+\/bin$/);

  conn.transaction(() => writeProjectChecks(conn, [{ cwd: '.', command: `test "$(echo "$PATH" | cut -d: -f1)" = '${home}'` }]));
  const leases: LeaseClient = { requestLease: async (kind) => ({ granted: true, leaseId: kind }), renewLease: async () => 'granted', releaseLease: () => undefined };
  const ran = await runCheck({ conn, blobs: new BlobStore(join(root, 'blobs')), now: () => 5, leases, worktrees }, build.path, new AbortController().signal, () => undefined);
  expect(ran.passed).toBe(true);
});

/** A command that passes only when the changed-file list holds exactly `expected` (NUL-separated in the file `$RELAY_CHANGED_FILES` names). */
const receives = (expected: string) => `test "$(tr '\\0' '|' < "$${CHANGED_FILES_ENV}")" = '${expected}'`;
/** Passes only when the variable is unset; its name is split so the command does not opt in. */
const receivesNothing = `! env | grep -q "${CHANGED_FILES_ENV.slice(0, 8)}""${CHANGED_FILES_ENV.slice(8)}"`;
const receivesNone = `test -z "$${CHANGED_FILES_ENV}"`;

test('a single configured command that names the changed-file variable receives the diff; an ordered check that does not opt in does not', async () => {
  const single = checkStepOver([{ cwd: '.', command: receives('src/a.ts|src/b.ts') }], () => ['src/a.ts', 'src/b.ts']);
  expect(await single.run()).toMatchObject({ outcome: 'succeeded' });
  const plain = checkStepOver([{ cwd: '.', command: receivesNothing }, { cwd: 'game', command: receivesNothing }], () => ['game/a.ts']);
  expect(await plain.run()).toMatchObject({ outcome: 'succeeded' });
});

test('spaces, unicode, shell metacharacters, both sides of a rename and deletions arrive intact and are never run as shell', async () => {
  const odd = ['a b/é ü.ts', '$(touch pwned);x.ts', 'old name.ts', 'new name.ts', 'gone.ts'];
  const { run } = checkStepOver([{ cwd: '.', command: `${receives(odd.join('|'))} && test ! -e pwned` }], () => odd);
  expect(await run()).toMatchObject({ outcome: 'succeeded' });
});

test.each([
  ['unknown', undefined], ['empty', []], ['oversized', Array.from({ length: 2001 }, (_, i) => `f${i}.ts`)],
  ['ambiguous (outside the repository)', ['../escape.ts']], ['ambiguous (absolute)', ['/etc/passwd']],
])('an %s diff sends no list, so the check runs in full', async (_name, files) => {
  const { run } = checkStepOver([{ cwd: '.', command: receivesNone }], () => files as string[]);
  expect(await run()).toMatchObject({ outcome: 'succeeded' });
});

test('a run with no slice record or diff scope (release verify, an unscoped baseline) never receives a list', async () => {
  const { unscoped } = checkStepOver([{ cwd: '.', command: receivesNone }], () => ['src/a.ts']);
  expect(await unscoped()).toMatchObject({ passed: true });
});

test('a failed build setup keeps its output in details and leaves setup pending', async () => {
  const { run, invalidated } = checkStepOver([{ cwd: '.', command: 'true' }], () => [], async () => {
    throw new SetupError('workspace_setup_failed', 'The setup command failed:\n\x1b[31mFAIL install\x1b[0m\n/private/build');
  });
  const result = await run();
  expect(result.failureKind).toBe('did_not_run');
  expect(parseSurfaceDetails(result.summary)).toEqual({
    sentence: 'Project checks couldn’t run', highlights: ['FAIL install'], details: 'The setup command failed:\nFAIL install\n/private/build',
  });
  expect(invalidated).toEqual(['w1']);
});

test('a failing check whose early backend failure is followed by a long passing frontend build still tells the repair the failure', async () => {
  const command = 'echo "\u001b[31mFAIL\u001b[0m backend/orders.test.ts > adds tax"; echo "AssertionError: expected 12 to be 13"; seq 1 3000 | sed "s/^/[frontend] built chunk /"; echo "[frontend] build complete"; exit 1';
  const { run } = checkStepOver([{ cwd: '.', command }], () => []);
  const failed = await run();
  expect(failed).toMatchObject({ outcome: 'failed', failureKind: 'tests_failed' });
  const parsed = parseSurfaceDetails(failed.summary ?? '');
  expect(parsed.sentence).not.toContain('\n');
  expect(parsed.sentence).not.toContain('Full log:');
  expect(parsed.sentence).not.toContain('built chunk');
  expect(parsed.highlights).toEqual(['FAIL backend/orders.test.ts > adds tax', 'AssertionError: expected 12 to be 13']);
  expect(parsed.details).not.toContain('\u001b');
  expect(parsed.details).toContain('FAIL backend/orders.test.ts > adds tax');
  expect(parsed.details).toContain('[frontend] build complete');
  expect(parsed.details).toMatch(/lines omitted/);
});

test('every failing check is told to the repair, and one that could not run (a missing folder) is did_not_run, never a test failure', async () => {
  const { conn, run, invalidated } = checkStepOver([{ cwd: 'game', command: 'echo game broke; exit 1' }, { cwd: 'ticket fetcher', command: 'echo fetcher broke; exit 2' }], () => []);
  const evidence = () => conn.prepare("SELECT json_extract(config_json, '$.commandEvidence') AS value FROM step_dispatches WHERE id = ?").get(DISPATCH) as { value: string };
  const failed = await run();
  const keys = (JSON.parse(evidence().value) as { keys: string[] }).keys;
  expect(new Set(keys).size).toBe(2);
  expect(invalidated).toEqual([]);
  expect(failed.summary).toMatch(/The project check in game: [\s\S]*game broke[\s\S]*The project check in ticket fetcher: [\s\S]*fetcher broke/);
  conn.prepare("UPDATE project_checks SET cwd = 'nowhere' WHERE position = 1").run();
  expect(await run()).toMatchObject({ outcome: 'failed', failureKind: 'did_not_run', summary: expect.stringContaining('Check folder "nowhere" does not exist') });
  // A check that could not run leaves the build's setup owed, so resuming sets it up again first.
  expect(JSON.parse(evidence().value)).toEqual({ outcome: 'did_not_run', keys: [] });
  expect(invalidated).toEqual(['w1']);
});

test('a multi-check project is named to a build, and a review sees every check of the latest passing step', async () => {
  const { conn, run } = checkStepOver([{ cwd: 'game', command: 'npm run lint' }, { cwd: 'ticket fetcher', command: 'npm test' }], () => []);
  conn.transaction(() => writeProjectChecks(conn, [{ cwd: 'game', command: 'true' }, { cwd: 'ticket fetcher', command: 'true' }]));
  expect(askFor(conn, 'build', true)).toContain('The project checks are `game: true`, `ticket fetcher: true`; Relay runs them at Merge, not right after your turn.');
  await run();
  expect(askFor(conn, 'review', false)).toMatch(/Latest project check: passed: `game: true` \(took \d+ s\); `ticket fetcher: true` \(took \d+ s\)/);
  expect(askFor(conn, 'build', true)).toMatch(/Recent passing run took `game: true` \d+ s, `ticket fetcher: true` \d+ s;/);
  // Only the 200 newest runs are read: a pass older than those is no longer called recent.
  conn.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
    INSERT INTO check_runs (command, outcome, duration_ms, created_at) SELECT 'other', 'failed', 1000, 1000 + i FROM n`);
  expect(askFor(conn, 'build', true)).not.toContain('passing run took');
});

test('a multi-check repair is shown each failing folder\'s lines, and a failure in a subfolder authorizes its test file while an unrelated test is warned and spotlighted to Round 1 review', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const repairs: string[] = [];
  const reviewPrompts: string[] = [];
  const engine = assembleEngine({
    root, repo,
    async onTurn({ cwd, prompt, callTool }) {
      if (prompt.includes('Review the change')) {
        reviewPrompts.push(prompt);
        return void await callTool('verdict', { verdict: 'approve', summary: 'Clean' });
      }
      if (prompt.includes('Repair this slice')) {
        repairs.push(prompt);
        if (repairs.length === 1) writeIn(cwd, 'game/other.test.js', 'it.skip("everything", () => {});\n');
        else {
          writeIn(cwd, 'game/gate.test.js', 'it("early gate", () => {});\n');
          writeIn(cwd, 'game/app.js', 'export const status = "FIXED";\n');
        }
        return;
      }
      writeIn(cwd, 'game/app.js', 'export const status = "BROKEN";\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn);
  const gate = 'grep -q BROKEN app.js && echo "FAIL gate.test.js > early gate" && exit 1 || exit 0';
  engine.conn.transaction(() => writeProjectChecks(engine.conn, [{ cwd: 'game', command: gate }, { cwd: 'ticket fetcher', command: 'false' }]));
  addPlannedSlice(engine.conn, 's-multi', 'feature', 'Implement game/app.js');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-multi' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-multi').state === 'completed' || sliceRow(engine.conn, 's-multi').hold !== null);

  // `ticket fetcher` is not in the repository, but nothing touched it, so it is never run.
  expect(sliceRow(engine.conn, 's-multi')).toMatchObject({ state: 'completed', hold: null });
  expect(engine.conn.prepare("SELECT DISTINCT cwd FROM check_runs WHERE slice_id = 's-multi'").all().map((row) => ({ ...row }))).toEqual([{ cwd: 'game' }]);
  expect(engine.conn.prepare("SELECT outcome, failure_kind AS kind FROM step_dispatches WHERE step_name = 'check_repair' ORDER BY rowid").all())
    .toEqual([{ outcome: 'succeeded', kind: null }, { outcome: 'succeeded', kind: null }]);
  const warnings = engine.conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = 's-multi' AND kind = 'repair_scope_warning'").all() as { data: string }[];
  expect(warnings.map(({ data }) => JSON.parse(data) as unknown)).toEqual([{ step: 'check_repair', files: ['game/other.test.js'] }]);
  expect(reviewPrompts.at(-1)).toContain('Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):\n- game/other.test.js');
  for (const prompt of repairs) {
    expect(prompt).toContain('FAIL gate.test.js > early gate');
    expect(prompt).not.toContain('Full log:');
  }
}, 60_000);

test('a blocked repair is judged on what it committed during its turn too, and rolled back to where the turn started', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = reviewRun();
  conn.db.exec(`UPDATE runs SET pipeline_json = '{"usesWorktree":true}';
    UPDATE step_dispatches SET step_name = 'repair', step_type = 'repair' WHERE id = '${DISPATCH}';`);
  const worktrees = testWorktrees(conn, root, repo);
  const build = await worktrees.createBuild('r1', 'relay/s1/r1');
  const before = commit(build.path, { 'app.js': 'built\n' });
  const server = new ToolServer({});
  const granted = vi.spyOn(server, 'grant');
  let during: ReturnType<typeof JobCaller.inputOf>;
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(root, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }), worktrees,
    tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => mockRunner(12, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'session/prompt') {
          commit(build.path, { 'unrelated.js': 'committed by the repair\n' });
          during = JobCaller.inputOf(granted.mock.calls[0]![0]);
          writeIn(build.path, 'untracked.js', 'left behind\n');
        }
        return Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' });
      },
    }).child,
  });

  const result = await adapters.steps.repair.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: { ...(workflow('feature').steps.find((step) => step.step_name === 'repair') as WorkflowStep), models: [OPUS] },
    attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null, decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });

  expect(during).toEqual({ inputCommit: before, localPath: build.path });
  expect(JobCaller.inputOf(granted.mock.calls[0]![0])).toBeUndefined();
  expect(result).toMatchObject({ outcome: 'failed', failureKind: 'scope_violation', summary: expect.stringContaining('unrelated.js, untracked.js') });
  expect(sh(build.path, 'rev-parse', 'relay/s1/r1')).toBe(before);
  expect(sh(build.path, 'status', '--porcelain')).toBe('');
});

test.each([
  { where: 'sets a deferred worktree up on the clean build before replaying it, beating its heartbeat', foreign: false },
  { where: 'runs here without the project\'s tools or setup when this computer cannot run them', foreign: true },
])('a conflict resolution $where', async ({ foreign }) => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = reviewRun();
  const asked: unknown[] = [];
  const leases: LeaseClient = {
    requestLease: async (kind, _runId, _signal, _remote, need) => { asked.push(need); return { granted: true, leaseId: kind }; },
    renewLease: async () => 'granted', releaseLease: () => undefined,
  };
  let prompted = '';
  conn.db.exec(`UPDATE runs SET pipeline_json = '{"usesWorktree":true}';
    UPDATE step_dispatches SET step_name = 'resolve_conflict', step_type = 'repair' WHERE id = '${DISPATCH}';`);
  const log = join(root, 'setup.log');
  conn.transaction(() => writeSetup(conn, {
    machine: foreign ? { command: 'true', path: [], os: [process.platform === 'linux' ? 'darwin' : 'linux'] } : null,
    workspaceCommand: `git status --porcelain >> '${log}'; cat shared.txt | tee -a '${log}'`,
  }));
  const worktrees = testWorktrees(conn, root, repo);
  const build = await worktrees.createBuild('r1', 'relay/s1/r1', undefined, { deferSetup: true });
  commit(build.path, { 'shared.txt': 'one\nBUILD\nthree\n' });
  commit(repo, { 'shared.txt': 'one\nMAIN\nthree\n' });
  let conflict = '';
  let beats = 0;
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(root, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }), worktrees, leases,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => mockRunner(14, {
      notification: () => undefined,
      request: (method, params) => {
        if (method === 'session/prompt') {
          prompted = (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '';
          conflict = readFileSync(join(build.path, 'shared.txt'), 'utf8');
          writeIn(build.path, 'shared.txt', 'one\nBOTH\nthree\n');
        }
        return Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' });
      },
    }).child,
  });

  const result = await adapters.steps.repair.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: { ...(workflow('feature').steps.find((step) => step.step_name === 'repair') as WorkflowStep), step_name: 'resolve_conflict', models: [OPUS] },
    attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null, decisions: [], signal: new AbortController().signal, heartbeat: () => { beats += 1; }, routed: () => undefined,
  });

  expect(result).toMatchObject({ outcome: 'succeeded', summary: expect.stringContaining('resolved 1 conflicted files') });
  expect(conflict).toContain('<<<<<<<');
  expect(asked).toEqual([undefined]);
  expect(prompted.includes('not set up on this computer')).toBe(foreign);
  // Set up once, with nothing uncommitted and no conflict marker in sight; never where the project cannot run.
  expect(existsSync(log) ? readFileSync(log, 'utf8') : null).toBe(foreign ? null : 'one\nBUILD\nthree\n');
  expect(beats).toBe(foreign ? 0 : 1);
});

test('a slice no computer can run holds in plain words before any turn or check, spending nothing, and Resume asks again with the same needs', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  // The host's answers: it grants a kind only once a computer that fits it is there.
  const fits = new Set<string>();
  const asked: { kind: string; need: unknown }[] = [];
  const pipelineLeases: LeaseClient = {
    requestLease: async (kind, _runId, _signal, _remote, need) => {
      asked.push({ kind, need });
      return fits.has(kind) ? { granted: true, leaseId: kind } : { granted: false, reason: 'no_match', detail: { cause: 'none_connected' } };
    },
    renewLease: async () => 'granted', releaseLease: () => undefined,
  };
  let turns = 0;
  const engine = assembleEngine({
    root, repo, pipelineLeases,
    async onTurn({ cwd, prompt, callTool }) {
      turns += 1;
      if (prompt.includes('Review the change')) return void await callTool('verdict', { verdict: 'approve', summary: 'Clean' });
      writeIn(cwd, 'app.js', 'export const done = true;\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, 'true');
  engine.conn.transaction(() => writeSetup(engine.conn, { machine: { command: 'true', path: [], os: ['linux', 'darwin'] } }));
  addPlannedSlice(engine.conn, 's-need', 'feature', 'Add app.js');
  const sliceId = 's-need' as SliceId;
  const held = () => waitUntil(() => sliceRow(engine.conn, sliceId).hold !== null);
  const spent = () => engine.conn.prepare('SELECT coalesce(sum(input_tokens + output_tokens), 0) AS n FROM step_dispatches').get()?.['n'];

  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId });
  await held();
  expect(sliceRow(engine.conn, sliceId).hold).toMatchObject({
    code: 'owner_requested',
    reason: expect.stringMatching(/^No computer that can run this project is available\. It needs Linux or macOS\. No other computer is connected to Relay\..*press Resume\.$/),
  });
  expect(asked).toEqual([{ kind: 'agent', need: { os: ['linux', 'darwin'] } }]);
  expect([turns, spent()]).toEqual([0, 0]);

  // A computer for the turns appears, none for the check: the build and review run, then the merge's check holds with nothing recorded.
  fits.add('agent');
  await engine.coordinator.handlers['pipeline.retry']({ target: 'slice', sliceId });
  await held();
  expect(asked.at(-1)).toEqual({ kind: 'test', need: { os: ['linux', 'darwin'] } });
  expect(engine.conn.prepare('SELECT count(*) AS n FROM check_runs').get()?.['n']).toBe(0);
  expect(turns).toBe(2);

  fits.add('test');
  await engine.coordinator.handlers['pipeline.retry']({ target: 'slice', sliceId });
  await waitUntil(() => sliceRow(engine.conn, sliceId).state === 'completed' || sliceRow(engine.conn, sliceId).hold !== null);
  expect(sliceRow(engine.conn, sliceId)).toMatchObject({ state: 'completed', hold: null });
});

test('a repair that changes nothing fails rather than claiming the files its slice already built', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = reviewRun();
  conn.db.exec(`UPDATE runs SET pipeline_json = '{"usesWorktree":true}';
    UPDATE step_dispatches SET step_name = 'repair', step_type = 'repair' WHERE id = '${DISPATCH}';`);
  const worktrees = testWorktrees(conn, root, repo);
  const build = await worktrees.createBuild('r1', 'relay/s1/r1');
  const before = commit(build.path, { 'app.js': 'built\n' });
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(root, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }), worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => mockRunner(13, {
      notification: () => undefined,
      request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' }),
    }).child,
  });

  const result = await adapters.steps.repair.run({
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step: { ...(workflow('feature').steps.find((step) => step.step_name === 'repair') as WorkflowStep), models: [OPUS] },
    attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null, decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });

  expect(result).toMatchObject({ outcome: 'failed', failureKind: 'empty_build', summary: expect.stringContaining('made no changes') });
  expect(result.headCommit).toBeUndefined();
  expect(sh(build.path, 'rev-parse', 'HEAD')).toBe(before);
});

test('a build is recorded as handed the plan, a repair the failed review it fixes, and a repair after an owner change request the owner\'s note', async () => {
  const conn = reviewRun();
  conn.db.exec(`UPDATE runs SET pipeline_json = '{"usesWorktree":true}';
    UPDATE step_dispatches SET step_type = 'agent' WHERE id = '${DISPATCH}';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, verdict, created_at, updated_at, ended_at) VALUES
      ('dv', 'r1', 'review', 'review', 1, 'done', 'succeeded', 'changes_needed', 3, 3, 3),
      ('dr', 'r1', 'repair', 'repair', 1, 'running', NULL, NULL, 4, 4, NULL), ('dg', 'r1', 'repair', 'repair', 2, 'running', NULL, NULL, 5, 5, NULL);`);
  const { root: dir, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees: { project: { repoDir: dir }, buildFor: () => ({ id: 'w1', path: repo, baseCommit: 'base' }), setUpIfPending: async () => undefined, finishAdoptions: async () => undefined, invalidateSetup: async () => undefined, changedFiles: async () => [], toolsEnv: async () => ({}) } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => mockRunner(11, {
      notification: () => undefined,
      request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : { stopReason: 'end_turn' }),
    }).child,
  });
  const stepNamed = (name: string) => ({ ...(workflow('feature').steps.find((s) => s.step_name === name) as WorkflowStep), models: [OPUS] });
  const run = (name: 'agent' | 'repair', dispatchId: DispatchId) => adapters.steps[name].run({
    sliceId: 's1', runId: 'r1', dispatchId, step: stepNamed(name === 'agent' ? 'build' : 'repair'), attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });

  await run('agent', DISPATCH);
  await run('repair', 'dr' as DispatchId);
  conn.prepare("INSERT INTO pipeline_events (slice_id, run_id, kind, data_json, at) VALUES ('s1', 'r1', 'gate_changes_requested', ?, 6)").run(JSON.stringify({ note: 'Rename it' }));
  await run('repair', 'dg' as DispatchId);

  expect(conn.prepare(`SELECT id, json_extract(config_json, '$.handoff.kind') AS kind, json_extract(config_json, '$.handoff.fromStep') AS "from"
    FROM step_dispatches WHERE id IN (?, 'dr', 'dg') ORDER BY created_at`).all(DISPATCH).map((row) => ({ ...row }))).toEqual([
    { id: DISPATCH, kind: 'plan', from: null }, { id: 'dr', kind: 'review_to_repair', from: 'review' }, { id: 'dg', kind: 'gate_note', from: null },
  ]);
});

/** The prompt `stepTask` makes for `step` of slice `s1` (with `playbook`'s brief and output), with the build's changed files and the review's scope when given. */
const askFor = (
  conn: SqlConnection, name: string, builds: boolean, buildFiles: readonly string[] = [], reviewed?: Parameters<typeof stepTask>[4],
  playbook: Pick<WorkflowStep, 'brief' | 'output'> = {}, stepName = name,
): string => {
  // The built-in steps ship a craft brief; only a brief the caller passes belongs in the task under test.
  const step: { -readonly [K in keyof WorkflowStep]: WorkflowStep[K] } = { ...workflow('feature').steps.find((s) => s.step_name === name) as WorkflowStep, ...playbook, step_name: stepName };
  if (playbook.brief === undefined) delete step.brief;
  return stepTask({ conn, blobs: new BlobStore(join(scratchDir(), 'no-blobs')) }, {
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, step, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  }, builds, buildFiles, reviewed);
};

test.each(['build', 'repair'])('a %s step names the project check whatever its stack, and limits the coder to targeted checks', (name) => {
  const conn = reviewRun();
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'pytest -q')").run();
  const ask = askFor(conn, name, true);
  expect(ask).toContain('The project check is `pytest -q`; Relay runs it at Merge, not right after your turn.');
  expect(ask).toContain('never the full project check, a full build, lint or dead-code run, and never in a throwaway worktree');

  // With no check set there is no command to name, but the boundary stays.
  conn.prepare('DELETE FROM project_checks').run();
  const bare = askFor(conn, name, true);
  expect(bare).not.toContain('The project check is');
  expect(bare).toContain('Run only the targeted checks for the files you changed');
});

test('a step that does not build is not given the check boundary', () => {
  const conn = reviewRun();
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'pytest -q')").run();
  expect(askFor(conn, 'build', false)).not.toContain('targeted checks');
});

test('a model step\'s task carries its playbook brief and ends as its output says', () => {
  const conn = reviewRun();
  const brief = 'Follow the house style.';
  expect(askFor(conn, 'build', false, [], undefined, { brief })).toContain(`Do step "build" of this slice in this folder.\n\nThis step's brief:\n${brief}`);
  expect(askFor(conn, 'repair', true, [], undefined, { brief })).toContain(`This step's brief:\n${brief}`);
  expect(askFor(conn, 'review', false, [], undefined, { brief, output: 'verdict' })).toMatch(/This step's brief:\nFollow the house style\.[\s\S]*relay `verdict` tool/);
  expect(askFor(conn, 'build', false)).not.toContain('brief');

  // With no output a step's own default stands: committed code when it builds, else a report.
  expect(askFor(conn, 'build', true)).toMatch(/task_done.*Relay commits and checks what you leave\.$/);
  expect(askFor(conn, 'build', false)).toMatch(/`write_report`\), then end your reply\.$/);
  expect(askFor(conn, 'build', false, [], undefined, { output: 'code' })).toMatch(/`task_done` tool as you finish it, then end your reply\.$/);
  expect(askFor(conn, 'build', true, [], undefined, { output: 'design' })).toMatch(/`save_design`, one HTML page\), check the path it returns with `visual_qa` \(desktop and mobile\)[^.]*, then end your reply\.$/);
  expect(askFor(conn, 'build', false, [], undefined, { output: 'slices' })).toContain('one section per slice with its title, outcome, acceptance checks and tasks');
  expect(askFor(conn, 'build', false, [], undefined, { output: 'none' })).toMatch(/\n\nEnd your reply when the step is done\.$/);
});

test('a review is told what Relay already verified, the latest passing check with its counts when read, and not to re-run anything', () => {
  const conn = reviewRun();
  const record = (outcome: string, countsKnown: number, passed: number, failed: number, command = 'pytest -q'): void => void conn.prepare(
    `INSERT INTO check_runs (slice_id, command, outcome, passed, failed, counts_known, created_at) VALUES ('s1', ?, ?, ?, ?, ?, 1)`,
  ).run(command, outcome, passed, failed, countsKnown);
  const reviewed = { baseCommit: 'abc123', changedFiles: ['src/a.py', 'tests/test_a.py'] };

  const none = askFor(conn, 'review', false, [], reviewed);
  expect(none).toContain('Already verified by Relay:\nBase commit: abc123\nChanged files:\n- src/a.py\n- tests/test_a.py\nProject check: runs in the Merge step after review approval.');
  expect(none).toContain('Do not re-run checks, builds, linters or tests: Relay runs them.');

  record('passed', 1, 12, 0);
  record('failed', 1, 3, 4, 'pytest -q failed-later');
  expect(askFor(conn, 'review', false, [], reviewed)).toContain('Latest project check: passed (12 passed, 0 failed) with `pytest -q`');

  record('passed', 0, 0, 0, 'make test');
  const previous = {
    round: 1, verdict: 'changes_needed' as const, summary: null, findings: ['[must] src/a.py:1 Stale read'],
    defectKeys: ['class:stale-read', 'class:lost-write'], reviewedCommit: 'def456',
  };
  const again = askFor(conn, 'review', false, [], { ...reviewed, rereview: { round: 2, previous, repairFiles: ['src/a.py'], scopeWarnedFiles: [] } });
  expect(again).toContain('Latest project check: passed with `make test`');
  expect(again).toContain('Prior blocking keys: class:stale-read, class:lost-write');
  expect(again).toContain('reuse a prior defectClass only for the same failure');
  expect(again).toContain('each distinct "must" failure its own slug, even in the same file');
});

test.each([
  { how: 'git could not list the files', reviewed: { baseCommit: 'abc123', changedFiles: undefined }, has: ['Base commit: abc123', 'could not be listed; inspect the diff'], lacks: ['Changed files: none'] },
  { how: 'the build changed nothing', reviewed: { baseCommit: 'abc123', changedFiles: [] }, has: ['Changed files: none'], lacks: ['could not be listed'] },
  { how: 'there is no build worktree', reviewed: undefined, has: ['Already verified by Relay:\nProject check:'], lacks: ['Base commit', 'Changed files', 'unknown'] },
])('a review says only what it knows when $how', ({ reviewed, has, lacks }) => {
  const ask = askFor(reviewRun(), 'review', false, [], reviewed);
  for (const text of has) expect(ask).toContain(text);
  for (const text of lacks) expect(ask).not.toContain(text);
});

/** The legacy `{ kind }` pin `registryRelease` leaves, and the deployment the project is bound to since. */
const OLD_RECIPE = { kind: 'registry', registry: 'localhost:5000', image: 'relay' } as const;
const NEW_TARGET: DeploymentTarget = { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'relay-next' };

/**
 * Release `r1`, pinned to `OLD_RECIPE` on the current `main` head and holding or running at `phase`, while the project is now bound to
 * `NEW_TARGET` and `main` has moved on. Retried (when `retried`) and published; answers what the release carries after.
 */
async function republish(state: 'held' | 'running', phase: 'build' | 'push', retried: boolean): Promise<{ target: unknown; commitId: unknown; head: string; pinned: string }> {
  const { conn, repo, root } = registryRelease();
  const pinned = sh(repo, 'rev-parse', 'main');
  conn.prepare("UPDATE releases SET state = ?, commit_id = ?, data_json = ? WHERE id = 'r1'").run(state, pinned, JSON.stringify({ publishPhase: phase }));
  const head = commit(repo, { 'moved.txt': 'main moved\n' });
  const adapters = releaseLive(conn, root, repo, (input) => {
    const job = input.op === 'start' ? input.phase : input.jobId as 'build' | 'push';
    return { jobId: job, phase: job, status: input.op === 'start' ? 'running' : 'succeeded', image: 'relay', digest: null, outputTail: '', error: null, durationMs: null };
  }, [], NEW_TARGET);
  if (retried) await new ReleaseRunner({ conn, adapters: adapters.release, now: () => 5 }).retry('r1');
  await adapters.release.publish.publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, releaseId: 'r1', runId: 'u1', heartbeat: () => undefined });
  await adapters.settled('release:r1');
  const row = conn.prepare("SELECT target, commit_id AS commitId FROM releases WHERE id = 'r1'").get() as { target: string; commitId: string };
  return { ...row, head, pinned };
}

test('a retry after a failed image build publishes the deployment bound since and the new main head', async () => {
  const { target, commitId, head } = await republish('held', 'build', true);
  expect(target).toBe(JSON.stringify(NEW_TARGET));
  expect(commitId).toBe(head);
});

test('a retry after the image push failed, or a crash-resume while running, keeps the pinned recipe and commit', async () => {
  const pushFailed = await republish('held', 'push', true);
  expect(pushFailed).toMatchObject({ target: JSON.stringify(OLD_RECIPE), commitId: pushFailed.pinned });
  const resumed = await republish('running', 'build', false);
  expect(resumed).toMatchObject({ target: JSON.stringify(OLD_RECIPE), commitId: resumed.pinned });
});

test.each(['verify', 'publish'])('a failed release %s stores highlights before clipping colored output', async (step) => {
  const { conn, repo, root } = registryRelease();
  const noise = step === 'verify' ? 5000 : 9000;
  const command = `printf '\\033[31mFAIL install\\033[0m\\n'; printf '%0${noise}d' 0; exit 1`;
  if (step === 'verify') conn.transaction(() => writeSetup(conn, { workspaceCommand: command }));
  conn.prepare("UPDATE releases SET target = ? WHERE id = 'r1'").run(JSON.stringify({ integrationKey: 'relay', mode: 'command', command }));
  const plan = workflow('release', {}, { publish: { max_retries: 0 } });
  conn.prepare("UPDATE runs SET release_id = 'r1', workflow_kind = 'release', pipeline_json = ? WHERE id = 'u1'")
    .run(JSON.stringify({ ...plan, steps: plan.steps.filter(each => each.step_name === step) }));
  const adapters = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, []);
  const runner = new ReleaseRunner({ conn, adapters: adapters.release, now: () => 5 });
  expect(await runner.advance('r1')).toMatchObject({ status: 'progressed' });
  const row = conn.prepare("SELECT last_error AS error FROM step_dispatches WHERE step_name = ?").get(step) as { error: string };
  const parsed = parseSurfaceDetails(row.error);
  expect(parsed.sentence).toBe(step === 'verify' ? 'Project checks couldn’t run' : 'Your release command stopped with an error (exit code 1).');
  expect(parsed.highlights).toEqual(['FAIL install']);
  expect(parsed.details).toContain('0'.repeat(3000));
  expect(row.error).not.toContain('\x1b');
});

test('a one-line Git exception stays in the publish details', async () => {
  const { conn, repo, root } = registryRelease();
  const worktrees = testWorktrees(conn, root, repo);
  const reason = 'git -C /private/build rev-parse main failed';
  worktrees.mainHead = async () => { throw new Error(reason); };
  const adapters = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, [], undefined, { worktrees });
  await expect(adapters.release.publish.publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, releaseId: 'r1', runId: 'u1' }))
    .rejects.toMatchObject({ message: `Release couldn’t be published\n\nTechnical details:\n${reason}` });
});

test('a command publish resumed after main moved runs on the commit the first attempt pinned', async () => {
  const { conn, repo, root } = registryRelease();
  const pinned = sh(repo, 'rev-parse', 'main');
  const ran = join(root, 'ran.txt');
  conn.prepare("UPDATE releases SET target = ? WHERE id = 'r1'").run(JSON.stringify({ integrationKey: 'relay', mode: 'command', command: `git rev-parse HEAD >> '${ran}'` }));
  const adapters = releaseLive(conn, root, repo, () => { throw new Error('a command publish asks no sidecar'); }, []);
  const publish = () => adapters.release.publish.publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, releaseId: 'r1', runId: 'u1' });

  await publish();
  commit(repo, { 'moved.txt': 'main moved\n' });
  await publish();

  expect(conn.prepare("SELECT commit_id AS commitId FROM releases WHERE id = 'r1'").get()).toEqual({ commitId: pinned });
  expect(readFileSync(ran, 'utf8')).toBe(`${pinned}\n${pinned}\n`);
});

test('routeModelStep stamps the chosen route before runnerLaunch fails and preserves typed quota and no_model holds', async () => {
  const conn = reviewRun();
  const dir = mkdtempSync(join(tmpdir(), 'relay-adapters-route-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const CODEX = { runner: 'codex', model: 'gpt-5' } as const;
  const AGY = { runner: 'agy', model: 'gemini-3-pro' } as const;
  const multiCatalog = [CODEX, OPUS, AGY].map((slot) => ({ ...slot, available: true }));
  const brokenCodex = { ...subscription('codex', 0), launch: { command: '', args: [], env: {} } };
  const fullClaude = subscription('claude', 100);
  const agy = subscription('agy', 0);
  const signedOutAgy = { ...agy, auth: { ...agy.auth, signedIn: false } };
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 5, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees: { project: { repoDir: dir }, toolsEnv: async () => ({}) } as unknown as Worktrees,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({
      workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog: multiCatalog },
      quota: { subscriptions: [brokenCodex, fullClaude, signedOutAgy] }, agents: null, config: null,
    }),
    spawn: () => { throw new Error('must not spawn when launch fails or route holds'); },
  });
  const stamped: unknown[] = [];
  const base = {
    sliceId: 's1', runId: 'r1', dispatchId: DISPATCH, attempt: 1, triedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: (route: unknown) => stamped.push(route),
  };

  const launchFail = await adapters.steps.review.run({ ...base, step: { ...review, models: [CODEX, OPUS] }, failedRoutes: [] });
  expect(launchFail).toMatchObject({ outcome: 'failed', route: CODEX, failureKind: 'runner_error' });
  expect(stamped).toEqual([CODEX]);

  const quotaHold = await adapters.steps.review.run({ ...base, step: { ...review, models: [CODEX, OPUS] }, failedRoutes: [CODEX] });
  expect(quotaHold).toMatchObject({ outcome: 'failed', hold: { code: 'quota', detail: { code: 'quota', runners: ['claude'] } } });

  const noModelHold = await adapters.steps.review.run({ ...base, step: { ...review, models: [CODEX, AGY] }, failedRoutes: [CODEX] });
  expect(noModelHold).toMatchObject({
    outcome: 'failed',
    hold: { code: 'no_model', detail: { code: 'no_model', missingSlots: [{ runner: 'agy', model: 'gemini-3-pro', reason: 'signed_out' }] } },
  });
});

const NOTES_STEP = workflow('release').steps.find((step) => step.step_name === 'release_notes') as WorkflowStep;
const noteContext = (signal = new AbortController().signal, step: WorkflowStep = NOTES_STEP) =>
  ({ releaseId: 'r1', runId: 'u1', dispatchId: 'dn1', step, attempt: 1, signal, heartbeat: () => undefined });
const modelSnapshots = (): LiveDeps['snapshots'] => () =>
  ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('release')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null });

/** A runner that, asked for the notes, says `reply` (and keeps the prompt it was given), or never answers when `reply` is null. */
function notesRunner(prompts: string[], reply: string | null): LiveDeps['spawn'] {
  return () => {
    const runner = mockRunner(7, {
      notification: () => undefined,
      request: (method, params) => {
        if (method === 'session/new') return Promise.resolve({ sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] });
        if (method !== 'session/prompt') return Promise.resolve({});
        prompts.push((params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
        if (reply === null) return new Promise(() => undefined);
        runner.peer.notify('session/update', { sessionId: 't1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } });
        return Promise.resolve({ stopReason: 'end_turn' });
      },
    });
    return runner.child;
  };
}

const notesMeta = (conn: SqlConnection): { source: unknown; model: unknown } =>
  conn.prepare("SELECT data_json ->> '$.notesSource' AS source, data_json ->> '$.notesModel' AS model FROM releases WHERE id = 'r1'").get() as { source: unknown; model: unknown };

test('the release notes are the configured release_notes model\'s, written from its brief and the shipped slices, with source and model kept unless the owner already edited them', async () => {
  const { conn, repo, root } = registryRelease();
  commit(repo, { 'package.json': '{"name":"x"}' });
  const prompts: string[] = [];
  const adapters = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, [], undefined, { snapshots: modelSnapshots(), spawn: notesRunner(prompts, '## Features\n- Engine shipped') });
  const result = await adapters.release.notes(noteContext(undefined, { ...NOTES_STEP, brief: 'Mention upgrades.' }));
  expect(result).toEqual({ version: 'v0.1.0', baseVersion: 'v0.0.0', notes: '## Features\n- Engine shipped' });
  expect(prompts[0]).toMatch(/release notes[\s\S]*final message is the notes themselves[\s\S]*- Slice s1[\s\S]*This step's brief:\nMention upgrades\./);
  expect(notesMeta(conn)).toEqual({ source: 'agent', model: 'opus' });

  // An owner edit stays marked as theirs even if the notes step runs again.
  conn.prepare("UPDATE releases SET data_json = '{\"notesSource\":\"owner\"}' WHERE id = 'r1'").run();
  await adapters.release.notes(noteContext());
  expect(notesMeta(conn)).toEqual({ source: 'owner', model: null });
});

test('with no model that can run it, the release notes fall back to the structured draft as deterministic (unless owner-edited); an abort is never swallowed', async () => {
  const { conn, repo, root } = registryRelease();
  commit(repo, { 'package.json': '{"name":"x"}' });
  conn.prepare("UPDATE releases SET data_json = '{\"notesModel\":\"stale\"}' WHERE id = 'r1'").run();
  const unrouted = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, []);
  expect(await unrouted.release.notes(noteContext())).toEqual({ version: 'v0.1.0', baseVersion: 'v0.0.0', notes: 'Engine\n\nWhat changed in this release:\n\n- Slice s1' });
  expect(notesMeta(conn)).toEqual({ source: 'deterministic', model: null });

  // An already-aborted signal on an unroutable release propagates the abort instead of falling back.
  const preAborted = new AbortController();
  preAborted.abort(new Error('already aborted'));
  await expect(unrouted.release.notes(noteContext(preAborted.signal))).rejects.toThrow(/aborted/i);

  // An abort mid-turn while the model is running also propagates without clobbering metadata.
  const controller = new AbortController();
  const asked: string[] = [];
  const hanging = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, [], undefined, { snapshots: modelSnapshots(), spawn: notesRunner(asked, null) });
  const rejected = expect(hanging.release.notes(noteContext(controller.signal))).rejects.toThrow('reaped');
  await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 10_000 });
  controller.abort(new Error('reaped'));
  await rejected;
  expect(notesMeta(conn)).toEqual({ source: 'deterministic', model: null });

  conn.prepare("UPDATE releases SET data_json = '{\"notesSource\":\"owner\"}' WHERE id = 'r1'").run();
  await unrouted.release.notes(noteContext());
  expect(notesMeta(conn)).toEqual({ source: 'owner', model: null });
});

test('the verify check runs in a clean detached worktree of the release\'s commit, never the dirty repository folder, and removes it afterwards', async () => {
  const { conn, repo, root } = registryRelease();
  writeFileSync(join(repo, 'dirty.txt'), 'uncommitted');
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test ! -e dirty.txt && test -e shared.txt')").run();
  const adapters = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, []);
  const verified = sh(repo, 'rev-parse', 'main');
  await adapters.release.check(noteContext());
  expect(sh(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  // The commit that passed stays the release's, however far main moves after.
  commit(repo, { 'later.txt': 'unverified' });
  await adapters.release.check(noteContext());
  expect(conn.prepare("SELECT commit_id AS commitId FROM releases WHERE id = 'r1'").get()).toEqual({ commitId: verified });
  conn.prepare("UPDATE releases SET target = ? WHERE id = 'r1'").run(JSON.stringify({ integrationKey: 'relay', mode: 'none' }));
  expect(await adapters.release.publish.publish({
    idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, releaseId: 'r1', runId: 'u1',
  })).toEqual({ version: 'v1.0.0', commitId: verified });
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test ! -e shared.txt')").run();
  await expect(adapters.release.check(noteContext())).rejects.toThrow('The project check');
  expect(sh(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
});

test('under milestone_branch delivery a slice build starts from its milestone branch\'s tip, under direct from main', async () => {
  const { conn, repo, root } = registryRelease();
  const worktrees = testWorktrees(conn, root, repo);
  sh(repo, 'branch', 'relay/milestone-m1');
  sh(repo, 'switch', '--quiet', 'relay/milestone-m1');
  const tip = commit(repo, { 'milestone.txt': 'on the milestone' });
  sh(repo, 'switch', '--quiet', 'main');
  conn.db.exec("INSERT INTO runs (id, slice_id, objective, workflow_slug, workflow_kind, pipeline_json, state, created_at, updated_at) VALUES ('rb', 's1', 'Build', 'feature', 'delivery', '{\"usesWorktree\":1}', 'active', 1, 1)");
  conn.prepare("UPDATE milestones SET branch_name = 'relay/milestone-m1' WHERE id = 'm1'").run();
  conn.prepare("UPDATE project_settings SET delivery_mode = 'milestone_branch' WHERE id = 1").run();
  const adapters = releaseLive(conn, root, repo, () => { throw new Error('no sidecar'); }, [], undefined, {
    worktrees, snapshots: modelSnapshots(), spawn: notesRunner([], 'built'),
  });
  const buildStep = workflow('feature').steps.find((step) => step.step_type === 'agent') as WorkflowStep;
  const run = (runId: string) => adapters.steps.agent.run({
    sliceId: 's1', runId, dispatchId: DISPATCH, step: buildStep, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });
  await run('rb');
  expect(worktrees.buildFor('rb')).toMatchObject({ baseCommit: tip, branch: 'quick/slice-s1' });
  conn.prepare("UPDATE project_settings SET delivery_mode = 'direct' WHERE id = 1").run();
  conn.db.exec("INSERT INTO runs (id, slice_id, objective, workflow_slug, workflow_kind, pipeline_json, state, created_at, updated_at) VALUES ('rd', 's1', 'Build', 'feature', 'delivery', '{\"usesWorktree\":1}', 'active', 1, 1)");
  await run('rd');
  // A second build of the same slice never reuses a branch still checked out.
  expect(worktrees.buildFor('rd')).toMatchObject({ baseCommit: sh(repo, 'rev-parse', 'main'), branch: 'quick/slice-s1-2' });

  // A pull request alert's fix starts from that pull request's branch as origin has it now (fetched, never a stale copy),
  // and is refused rather than built on main when origin has no such branch.
  const origin = join(root, 'remote.git');
  const clone = join(root, 'colleague');
  sh(root, 'clone', '--quiet', origin, clone);
  sh(clone, 'config', 'user.name', 'Colleague');
  sh(clone, 'config', 'user.email', 'colleague@relay.invalid');
  // A teammate's commit reaches origin's main only: explicit bases (the pull request's branch, the milestone's) still win.
  const theirs = commit(clone, { 'theirs.txt': 'teammate work' });
  sh(clone, 'push', '--quiet', 'origin', 'main');
  sh(clone, 'switch', '--quiet', '-c', 'relay/slice-pr');
  const prHead = commit(clone, { 'pr.txt': 'pr work' });
  sh(clone, 'push', '--quiet', 'origin', 'relay/slice-pr');
  conn.prepare(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, pr_number, pr_branch, updated_at)
    VALUES ('l1', 'github', 'o/r', 'pr_fix', '7', 'o/r#7', 'u7', 'PR 7', 's1', 7, 'relay/slice-pr', 1)`).run();
  conn.db.exec("INSERT INTO runs (id, slice_id, objective, workflow_slug, workflow_kind, pipeline_json, state, created_at, updated_at) VALUES ('rf', 's1', 'Build', 'feature', 'delivery', '{\"usesWorktree\":1}', 'active', 1, 1)");
  await run('rf');
  expect(worktrees.buildFor('rf')?.baseCommit).toBe(prHead);
  sh(clone, 'push', '--quiet', 'origin', ':relay/slice-pr');
  conn.db.exec("INSERT INTO runs (id, slice_id, objective, workflow_slug, workflow_kind, pipeline_json, state, created_at, updated_at) VALUES ('rg', 's1', 'Build', 'feature', 'delivery', '{\"usesWorktree\":1}', 'active', 1, 1)");
  expect(await run('rg')).toMatchObject({ outcome: 'failed', summary: expect.stringContaining('Could not read relay/slice-pr from origin') });
  expect(worktrees.buildFor('rg')).toBeUndefined();
  conn.prepare("UPDATE project_settings SET delivery_mode = 'milestone_branch' WHERE id = 1").run();
  conn.db.exec("DELETE FROM external_links WHERE id = 'l1'");
  conn.db.exec("INSERT INTO runs (id, slice_id, objective, workflow_slug, workflow_kind, pipeline_json, state, created_at, updated_at) VALUES ('rm', 's1', 'Build', 'feature', 'delivery', '{\"usesWorktree\":1}', 'active', 1, 1)");
  await run('rm');
  expect(worktrees.buildFor('rm')?.baseCommit).toBe(sh(repo, 'rev-parse', 'relay/milestone-m1'));
  expect(sh(repo, 'rev-parse', 'main')).not.toBe(theirs);

  // With no explicit base, a new build fetches origin and starts from the teammate's commit, and local main follows it.
  conn.prepare("UPDATE project_settings SET delivery_mode = 'direct' WHERE id = 1").run();
  conn.db.exec("INSERT INTO runs (id, slice_id, objective, workflow_slug, workflow_kind, pipeline_json, state, created_at, updated_at) VALUES ('rh', 's1', 'Build', 'feature', 'delivery', '{\"usesWorktree\":1}', 'active', 1, 1)");
  await run('rh');
  expect([worktrees.buildFor('rh')?.baseCommit, sh(repo, 'rev-parse', 'main')]).toEqual([theirs, theirs]);

  // Build branches read as the work: the milestone's code and the slice's place, then its own ticket, then the milestone's epic over its code.
  const branchOf = async (runId: string): Promise<string | null | undefined> => {
    conn.prepare(`INSERT INTO runs (id, slice_id, objective, workflow_slug, workflow_kind, pipeline_json, state, created_at, updated_at)
      VALUES (?, 's1', 'Build', 'feature', 'delivery', '{"usesWorktree":1}', 'active', 1, 1)`).run(runId);
    await run(runId);
    return worktrees.buildFor(runId)?.branch;
  };
  conn.db.exec("UPDATE milestones SET code = 'M42' WHERE id = 'm1'");
  expect(await branchOf('rn')).toBe('M42/01-slice-s1');
  conn.db.exec(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, milestone_id, updated_at)
    VALUES ('t1', 'jira', 'ENG', 'ticket', 'x1', 'eng-1', 'u', 't', 's1', NULL, 1)`);
  expect(await branchOf('rt')).toBe('M42/ENG-1/slice-s1');
  conn.db.exec(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, milestone_id, updated_at)
    VALUES ('e1', 'jira', 'ENG', 'ticket', 'x9', 'EPIC-9', 'u', 't', NULL, 'm1', 1)`);
  expect(await branchOf('re')).toBe('EPIC-9/ENG-1/slice-s1');
});

test.each([
  { mergeChecks: true, review: 'Project check: runs in the Merge step after review approval', build: 'at Merge, not right after your turn', mergeRepair: 'at Merge, not right after your turn' },
  { mergeChecks: false, review: 'Project check: off on this workflow', build: 'never on this workflow: checks are off at Merge', mergeRepair: 'never on this workflow' },
])('review, build and merge-repair prompts say when the project check runs (merge checks: $mergeChecks)', ({ mergeChecks, review, build, mergeRepair }) => {
  const conn = reviewRun();
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'pytest -q')").run();
  const steps = workflow('feature').steps.map((step) => ({
    ...step,
    ...(step.step_type === 'merge' && !mergeChecks ? { checkBeforeMerge: false } : {}),
  }));
  conn.prepare('UPDATE runs SET pipeline_json = ?').run(JSON.stringify({ steps }));
  const reviewAsk = askFor(conn, 'review', false, [], { baseCommit: 'abc', changedFiles: [] });
  expect(reviewAsk).toContain(review);
  expect(askFor(conn, 'build', true)).toContain(build);
  expect(reviewAsk).toContain('Do not block approval waiting for a recorded project check run');
  // Checks off: the reviewer is never told check-backed items are verified at Merge, nor that Relay runs them.
  if (!mergeChecks) expect(reviewAsk).not.toMatch(/verified at Merge|Relay runs them/);
  // A merge repair returns to the merge, so it is told the merge's timing.
  for (const name of ['check_repair', 'post_rebase_repair']) {
    expect(askFor(conn, 'repair', true, [], undefined, {}, name)).toContain(mergeRepair);
  }
});
