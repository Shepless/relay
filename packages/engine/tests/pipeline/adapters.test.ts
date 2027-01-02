import { GUIDE_INDEX, readGuide } from '../../src/guardrails/guides';
import { parseSurfaceDetails, type ResolvedMcpServer, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, EngineeringStandardsStore, OwnersStore, writeProjectChecks, writeSetup, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { afterEach, expect, test, vi, describe } from 'vitest';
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
import { ReleaseStore } from '../../src/release/store';
import type { SliceId } from '@relay-v3/contract';
import { liveAdapters, releaseNotes, runCheck, type LiveDeps } from '../../src/pipeline/adapters';
import { JobCaller } from '../../src/pipeline/remote';
import { SetupError } from '../../src/execution/setup-command';
import { CHANGED_FILES_ENV } from '../../src/execution/check-execution';
import { addPlannedSlice, assembleEngine, seedProject, waitUntil, writeIn } from '../_helpers/assembled';
import { addSlice, sliceRow, testProject, workflow } from '../_helpers/pipeline';
import { buildSliceTask } from '../../src/pipeline/slice-prompt';
import { checkRepairScope, type ScopeInput } from '../../src/pipeline/scope-guard';
import { jobInputs, MissingInputError } from '../../src/pipeline/job-inputs';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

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

/** A command that passes only when the changed-file list holds exactly `expected` (NUL-separated in the file `$RELAY_CHANGED_FILES` names). */
const receives = (expected: string) => `test "$(tr '\\0' '|' < "$${CHANGED_FILES_ENV}")" = '${expected}'`;

test('spaces, unicode, shell metacharacters, both sides of a rename and deletions arrive intact and are never run as shell', async () => {
  const odd = ['a b/é ü.ts', '$(touch pwned);x.ts', 'old name.ts', 'new name.ts', 'gone.ts'];
  const { run } = checkStepOver([{ cwd: '.', command: `${receives(odd.join('|'))} && test ! -e pwned` }], () => odd);
  expect(await run()).toMatchObject({ outcome: 'succeeded' });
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

test('a retry after the image push failed, or a crash-resume while running, keeps the pinned recipe and commit', async () => {
  const pushFailed = await republish('held', 'push', true);
  expect(pushFailed).toMatchObject({ target: JSON.stringify(OLD_RECIPE), commitId: pushFailed.pinned });
  const resumed = await republish('running', 'build', false);
  expect(resumed).toMatchObject({ target: JSON.stringify(OLD_RECIPE), commitId: resumed.pinned });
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

describe('slice-prompt', () => {
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const slice = { id: 's1', title: 'Slice s1', plan: '  Build the thing.\n' };

function project() {
  const conn = testProject();
  addSlice(conn, 's1');
  const dataDir = mkdtempSync(join(tmpdir(), 'relay-slice-prompt-'));
  dirs.push(dataDir);
  const recordsDir = join(dataDir, 'records'); // `uploads/` is its sibling in the project's data folder
  mkdirSync(join(recordsDir, 'designs'), { recursive: true });
  writeFileSync(join(recordsDir, 'designs', 'home.html'), '<p>home</p>');
  const attach = (owner: 'slice_id' | 'milestone_id', id: string, path: string, note = ''): void => {
    conn.prepare(`INSERT INTO record_attachments (${owner}, path, note, created_at) VALUES (?, ?, ?, 1)`).run(id, path, note);
  };
  return { conn, recordsDir, attach };
}

test('attached records are named by absolute path, kind, source and note, a missing file marked and never failing, and left out for a conflict resolution', async () => {
  const { conn, recordsDir, attach } = project();
  attach('slice_id', 's1', 'designs/home.html', 'Match the header');
  attach('slice_id', 's1', 'qa/gone.png');
  attach('milestone_id', 'm1', 'reports/spec.md', 'Rules');
  attach('milestone_id', 'm1', 'docs/rules.md');
  attach('milestone_id', 'm1', 'uploads/brief.pdf', 'Client brief');
  mkdirSync(join(recordsDir, 'reports'));
  mkdirSync(join(recordsDir, '..', 'uploads'));
  writeFileSync(join(recordsDir, '..', 'uploads', 'brief.pdf'), 'pdf');
  writeFileSync(join(recordsDir, 'reports', 'spec.md'), '# Spec');

  const task = await buildSliceTask(conn, recordsDir, slice, 'build', 'Do it.');
  expect(task).toBe([
    '# Slice: Slice s1', '', 'Build the thing.', '',
    '# Attached records', '',
    'Work from these saved records (open them from disk; an HTML design is a mock-up to match):',
    `- Design: ${join(recordsDir, 'designs/home.html')} (from slice) — Match the header`,
    `- Screenshot: ${join(recordsDir, 'qa/gone.png')} (from slice) (missing on disk)`,
    `- Doc: ${join(recordsDir, 'docs/rules.md')} (from milestone) (missing on disk)`,
    `- Spec: ${join(recordsDir, 'reports/spec.md')} (from milestone) — Rules`,
    `- Upload: ${join(recordsDir, '..', 'uploads', 'brief.pdf')} (from milestone) — Client brief`,
    '', '# Step', '', 'Do it.',
  ].join('\n'));
  expect(await buildSliceTask(conn, recordsDir, slice, 'review', 'Review.')).toContain('check it against them');
  expect(await buildSliceTask(conn, recordsDir, slice, 'none', 'Resolve.')).toBe('# Slice: Slice s1\n\nBuild the thing.\n\n# Step\n\nResolve.');
});
});

describe('scope-guard', () => {
const scope = (patch: Partial<ScopeInput>): ScopeInput => ({
  changed: [], buildFiles: ['src/app.ts', 'src/app.test.ts'], planPaths: ['docs/'], failurePaths: [], failureKind: 'tests_failed', failureText: 'Step test failed', auditor: 'none', ...patch,
});

test('editing unrelated test files on a timeout or flaky failure blocks the repair under both auditors', () => {
  expect(checkRepairScope(scope({ changed: ['src/app.ts', 'src/slow.test.ts'], failureText: 'Test timed out in 5000ms', auditor: 'review' })))
    .toEqual({ kind: 'block', unrelated: ['src/slow.test.ts'], reason: expect.stringContaining('timeout or flaky') });
  expect(checkRepairScope(scope({ changed: ['tests/test_api.py'], failureKind: 'timed_out', failureText: '', auditor: 'review' })))
    .toMatchObject({ kind: 'block', reason: expect.stringContaining('timeout or flaky') });
  expect(checkRepairScope(scope({ changed: ['src/x.spec.tsx'], failureText: 'a flaky assertion', auditor: 'none' })))
    .toMatchObject({ kind: 'block', reason: expect.stringContaining('timeout or flaky') });
});

test('unrelated source files block when auditor is none and warn under review without a file-count cliff', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `lib/f${i}.ts`);
  expect(checkRepairScope(scope({ changed: ['src/app.ts', ...files(1)], auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['lib/f0.ts'], reason: expect.stringContaining('lib/f0.ts') });
  expect(checkRepairScope(scope({ changed: ['lib/a.ts', 'lib/b.ts'], failureKind: null, auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['lib/a.ts', 'lib/b.ts'], reason: expect.stringContaining('lib/a.ts, lib/b.ts') });
  expect(checkRepairScope(scope({ changed: ['src/app.ts', ...files(1)], auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['lib/f0.ts'] });
  expect(checkRepairScope(scope({ changed: files(5), auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: files(5) });
  expect(checkRepairScope(scope({ changed: files(12), auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: [...files(12)].sort() });
});

});

describe('job-inputs', () => {
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project() {
  const root = mkdtempSync(join(tmpdir(), 'relay-job-inputs-'));
  dirs.push(root);
  const dataDir = join(root, 'data');
  const recordsDir = join(dataDir, 'records');
  const repoDir = join(root, 'repo');
  const worktreeDir = join(dataDir, 'worktrees', 'build', 'r1');
  const jobDir = join(root, 'job');
  const write = (file: string, text: string): string => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  write(join(recordsDir, 'designs', 'home.html'), '<p>home</p>');
  write(join(recordsDir, 'docs', 'rules.md'), '---\nsummary: The rules\n---\n\nBody');
  write(join(dataDir, 'uploads', 'the brief.pdf'), 'pdf');
  const log = write(join(repoDir, '.git', 'worktrees', 'r1', 'relay-checks', 'check.log'), 'boom');
  mkdirSync(worktreeDir, { recursive: true });
  const inputs = jobInputs({ recordsDir, repoDir, worktreeDir, jobDir });
  const staged = (name: string): string => readFileSync(join(jobDir, name), 'utf8');
  return { dataDir, recordsDir, repoDir, worktreeDir, jobDir, log, inputs, staged };
}

test('a remote prompt names staged copies of its records, docs and logs, and no path on this computer', async () => {
  const { dataDir, recordsDir, repoDir, worktreeDir, log, inputs, staged } = project();
  const conn = testProject();
  addSlice(conn, 's1');
  for (const path of ['designs/home.html', 'uploads/the brief.pdf']) {
    conn.prepare("INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES ('s1', ?, '', 1)").run(path);
  }
  const plan = `Match ${recordsDir}/designs/home.html. Edit ${worktreeDir}/src/a.ts:12, then run in ${repoDir}.`;
  const task = await buildSliceTask(conn, recordsDir, { id: 's1', title: 'T', plan }, 'build', `Full log: ${log}`, inputs);
  new OwnersStore(conn).saveApproved(0, 'main', [{
    id: 'build', job: 'Build', paths: ['src/a.ts'], protectedPatterns: ['compile('], pureRoots: [],
  }], new Map([['build', new Map([['compile(', 0]])]]));
  new EngineeringStandardsStore(conn, 'project').save(0, [{ do: `Edit ${worktreeDir}/src/a.ts:12`, dont: `Copy ${repoDir}/old.ts` }]);
  const assemble = promptAssembler(conn, {
    recordsDir, readHost: async () => ({ rev: 1, rows: [{ do: `Read ${recordsDir}/designs/home.html`, dont: 'Guess.' }] }),
  });
  const text = await assemble({ sessionId: 'x', instructions: 'Role', task, inputs });

  expect(text).toContain('| Read ../inputs/1-home.html | Guess. |\n| Edit src/a.ts:12 | Copy old.ts |');
  expect(text).toContain(GUIDE_INDEX);
  expect(text).toContain('- `Build` — `src/a.ts`');
  expect(text).not.toContain(dataDir);
  expect(text).not.toContain(repoDir);
  expect(text).toContain('- Design: ../inputs/1-home.html (from slice)');
  expect(text).toContain('- Upload: ../inputs/2-the-brief.pdf (from slice)');
  expect(text).toContain('Match ../inputs/1-home.html. Edit src/a.ts:12, then run in ..');
  expect(text).toContain('Full log: ../inputs/4-check.log');
  expect(text).toContain('# Project docs (read when relevant)\n\n- ../inputs/3-rules.md — The rules');
  expect(inputs.staged().toSorted()).toEqual(['1-home.html', '2-the-brief.pdf', '3-rules.md', '4-check.log']);
  expect(staged('1-home.html')).toBe('<p>home</p>');
  expect(staged('4-check.log')).toBe('boom');

  const unsafe = promptAssembler(conn, {
    recordsDir, readHost: async () => ({ rev: 2, rows: [{ do: `Read ${dataDir}/project.db`, dont: 'Guess.' }] }),
  });
  await expect(unsafe({ sessionId: 'x', instructions: 'Role', task, inputs })).rejects.toThrow(MissingInputError);
});

test('an input that cannot be staged fails the prompt, so the step stays local', async () => {
  const { dataDir, recordsDir, repoDir, inputs } = project();
  const conn = testProject();
  addSlice(conn, 's1');
  conn.prepare("INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES ('s1', 'reports/gone.md', '', 1)").run();
  await expect(buildSliceTask(conn, recordsDir, { id: 's1', title: 'T', plan: 'P' }, 'build', 'Go', inputs)).rejects.toThrow(MissingInputError);
  for (const path of [`${recordsDir}/reports/gone.md`, `${dataDir}/project.db`, `${repoDir}/.git/gone.log`]) {
    await expect(inputs.rewrite(`Read ${path}`)).rejects.toThrow(MissingInputError);
  }
  // A file that passed the check but cannot be copied (here a folder has its place).
  const late = project();
  mkdirSync(join(late.jobDir, '1-home.html'), { recursive: true });
  await expect(late.inputs.add('designs/home.html')).rejects.toThrow(MissingInputError);
});

test('job-input-binding scopes the starting commit to the authenticated caller, even on the same dispatch', async () => {
  const server = new ToolServer({ task_done: (_, caller) => JobCaller.inputOf(caller) });
  const input = { inputCommit: 'a'.repeat(40), localPath: null };
  const job = new JobCaller('worker', DISPATCH, { preTurnHead: input.inputCommit, path: 'host' }, true);
  const lookup = (token: string) => server.call(token, 'task_done', { task: 1 });
  const token = server.grant(job);
  expect(await lookup(token)).toEqual({ ok: true, value: input });
  expect(await lookup(server.grant({ ...job }))).toEqual({ ok: true, value: undefined });
  job.expire();
  expect(await lookup(token)).toEqual({ ok: true, value: undefined });
});
});
