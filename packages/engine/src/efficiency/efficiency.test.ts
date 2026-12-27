import type { WorkflowStep } from '@relay-v3/contract';
import { BlobStore, EfficiencyStore } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { DISPATCH, mockRunner } from '../acp/fixture';
import { SessionRecords } from '../acp/records';
import { Worktrees } from '../git/worktrees';
import { liveAdapters } from '../pipeline/adapters';
import { addSlice, plainConnection, testClock, testProject, testRunner, workflow } from '../pipeline/fixture';
import { RuntimeStore } from '../pipeline/runtime';
import { ReleaseStore } from '../release/store';
import { subscription } from '../routing/fixture';
import { ToolServer } from '../tools/server';
import { adviseEfficiency, readEfficiency } from '../index';
import { stepTimes } from './rollups';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const WINDOW = { since: 0, until: 1_000 };

/** A finished dispatch on `step` of the Feature workflow; `n` copies, numbered from `id`. */
interface Seed {
  id: string;
  n?: number;
  step: string;
  route: [runner: string, model: string, effort: string | null];
  passes: boolean;
  cost: number;
  /** active, wait, held */
  ms: [number, number, number];
  /** input, cache read */
  tokens?: [number, number];
  telemetry?: 'full' | 'partial';
  ended?: boolean;
}

/** A project whose history has the routes and outcomes below: the advisor's four findings, simulated. */
function history(): ReturnType<typeof testProject> {
  const conn = testProject();
  const run = conn.prepare("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, 'Build', '[]', 'active', 1, 1)");
  const insert = conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, slice_kind,
      runner_kind, model_id, effort, outcome, required_repair, input_tokens, cache_read_tokens, telemetry_quality, cost_usd,
      active_ms, wait_ms, held_ms, state, created_at, updated_at, ended_at)
    VALUES (?, ?, ?, 'agent', 1, 'feature', 'delivery', 'feature', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', 10, 10, ?)`);
  const seed = (s: Seed): void => {
    for (let i = 0; i < (s.n ?? 1); i += 1) {
      const passes = s.passes || i === 0;
      const id = `${s.id}${i}`;
      run.run(id);
      insert.run(id, id, s.step, ...s.route, passes ? 'succeeded' : 'failed', passes ? 0 : 1, ...(s.tokens ?? [0, 0]),
        s.telemetry ?? 'full', s.cost, ...s.ms, s.ended === false ? null : 20);
    }
  };
  // Build: opus always passes at $3; mini is $1 but passes once in four, so dearer per success.
  seed({ id: 'opus-build', n: 4, step: 'build', route: ['claude', 'opus', 'high'], passes: true, cost: 3, ms: [60_000, 5_000, 1_000], tokens: [1_000, 9_000] });
  seed({ id: 'mini-build', n: 4, step: 'build', route: ['codex', 'mini', null], passes: false, cost: 1, ms: [30_000, 0, 0], tokens: [1_000, 9_000] });
  // Review: sonnet passes as often as opus for a quarter of the price, but reads almost nothing from cache.
  seed({ id: 'opus-review', n: 3, step: 'review', route: ['claude', 'opus', 'high'], passes: true, cost: 2, ms: [10_000, 0, 0], telemetry: 'partial' });
  seed({ id: 'sonnet-review', n: 3, step: 'review', route: ['claude', 'sonnet', null], passes: true, cost: 0.5, ms: [10_000, 0, 0], tokens: [9_000, 1_000] });
  // Still running: in no rollup.
  seed({ id: 'running', step: 'build', route: ['claude', 'opus', 'high'], passes: true, cost: 50, ms: [999_000, 0, 0], ended: false });
  return conn;
}

const read = (conn: ReturnType<typeof testProject>) =>
  withinBudget(conn.db, { maxQueries: 2 }, (db) => readEfficiency(plainConnection(db), WINDOW));

test('rollups split time and cost by workflow step and rank models with a cache hit rate over full telemetry only, in two indexed queries', async () => {
  const conn = history();
  const { rankings, steps } = await read(conn);

  expect(steps).toEqual([
    { workflowSlug: 'feature', stepName: 'build', dispatches: 8, activeMs: 360_000, waitMs: 20_000, heldMs: 4_000, costUsd: 16 },
    { workflowSlug: 'feature', stepName: 'review', dispatches: 6, activeMs: 60_000, waitMs: 0, heldMs: 0, costUsd: 7.5 },
  ]);
  const route = (step: string, model: string) => rankings.find((row) => row.stepName === step && row.model === model);
  expect(route('build', 'opus')).toMatchObject({ dispatches: 4, firstPassRate: 1, repairRate: 0, totalCostUsd: 12, avgActiveMs: 60_000, cacheHitRate: 0.9 });
  expect(route('build', 'mini')).toMatchObject({ dispatches: 4, firstPassCount: 1, firstPassRate: 0.25, repairRate: 0.75, avgCostUsd: 1 });
  expect(route('review', 'opus')?.cacheHitRate).toBeNull();
  expect(route('review', 'sonnet')?.cacheHitRate).toBe(0.1);
  // The step times narrow by the rankings' own filters, in one query.
  expect(await withinBudget(conn.db, { maxQueries: 1 }, (db) => stepTimes(plainConnection(db), { ...WINDOW, stepName: 'review', sliceKind: 'feature' }))).toEqual([steps[1]]);
  expect(await withinBudget(conn.db, { maxQueries: 1 }, (db) => stepTimes(plainConnection(db), { ...WINDOW, workflowKind: 'release' }))).toEqual([]);
});

test('the advisor flags cache bleed, an over-provisioned model, a false-economy model and the top bottlenecks, from the rollups alone', async () => {
  const { rankings, steps } = await read(history());

  const suggestions = adviseEfficiency(rankings, steps);

  expect(suggestions.map(({ kind, stepName, route, instead }) => ({ kind, stepName, route, instead }))).toEqual([
    { kind: 'cache_bleed', stepName: 'review', route: 'claude/sonnet', instead: null },
    { kind: 'over_provisioned', stepName: 'review', route: 'claude/opus@high', instead: 'claude/sonnet' },
    { kind: 'false_economy', stepName: 'build', route: 'codex/mini', instead: 'claude/opus@high' },
    { kind: 'bottleneck', stepName: 'build', route: null, instead: null },
    { kind: 'bottleneck', stepName: 'review', route: null, instead: null },
  ]);
  expect(suggestions.map((s) => s.savingUsd)).toEqual([undefined, 4.5, undefined, undefined, undefined]);
  expect(suggestions[1]?.detail).toContain('about $4.50 saved');
});

type Ranking = Parameters<typeof adviseEfficiency>[0][number];
type Time = Parameters<typeof adviseEfficiency>[1][number];

/** A judged ranking row on the `fix` step; `rate` is null when the route only ran retries. */
const ranking = (model: string, speed: 'standard' | 'fast' | null, avgCostUsd: number, rate: number | null): Ranking => ({
  workflowSlug: 'feature', workflowKind: 'delivery', stepType: 'agent', stepName: 'fix', runner: 'claude', model, effort: null, speed,
  firstAttemptCount: rate === null ? 0 : 20, firstAttemptCostUsd: rate === null ? 0 : avgCostUsd * 20, firstAttemptActiveMs: 0, firstAttemptTokens: 0, reworkTokens: 0,
  dispatches: 20, firstPassCount: rate === null ? 0 : Math.round(rate * 20), firstPassRate: rate, finalPassRate: rate, repairCount: 0, repairRate: rate === null ? null : 0,
  totalCostUsd: avgCostUsd * 20, reportedCostUsd: avgCostUsd * 20, estimatedCostUsd: 0, costSource: 'reported',
  avgCostUsd, effectiveCostUsd: rate === null ? null : avgCostUsd, reworkCostUsd: 0, reworkActiveMs: 0,
  totalActiveMs: 0, avgActiveMs: 0, inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null,
});
const time = (stepName: string, activeMs: number): Time =>
  ({ workflowSlug: 'feature', stepName, dispatches: 1, activeMs, waitMs: 0, heldMs: 0, costUsd: 0 });

test('the advisor never flags a free route, a retry-only fallback or a contradiction, tells speeds apart and ranks bottlenecks itself', () => {
  const brief = (rankings: Ranking[], steps: Time[] = []) =>
    adviseEfficiency(rankings, steps).map(({ kind, route, instead }) => ({ kind, route, instead }));

  // Two free subscription routes: neither is "cheaper" than the other.
  expect(brief([ranking('opus', null, 0, 1), ranking('sonnet', null, 0, 1)])).toEqual([]);
  // A cheap fallback that only ever ran retries has no first-pass rate: it is not a false economy.
  expect(brief([ranking('opus', null, 3, 1), ranking('mini', null, 1, null)])).toEqual([]);
  // At low pass rates B is cheaper a dispatch but dearer a success: only the false economy is named, never both ways.
  expect(brief([ranking('a', null, 1, 0.1), ranking('b', null, 0.55, 0.05)]))
    .toEqual([{ kind: 'false_economy', route: 'claude/b', instead: 'claude/a' }]);
  // The same model at two speeds is two routes.
  expect(brief([ranking('opus', 'standard', 3, 1), ranking('opus', 'fast', 1, 1)]))
    .toEqual([{ kind: 'over_provisioned', route: 'claude/opus:standard', instead: 'claude/opus:fast' }]);
  // Unsorted step times: slowest first, a step that took no time is never a bottleneck.
  expect(adviseEfficiency([], [time('idle', 0), time('plan', 1_000), time('build', 9_000)]).map((s) => s.stepName)).toEqual(['build', 'plan']);
});

test('a fable dispatch that reported tokens but no dollars is costed at fable rates, not the generic claude ones', () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r1', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at) VALUES ('d1', 'r1', 'build', 'agent', 1, 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, state, created_at, updated_at) VALUES ('s1', 'coder', 'claude', 'claude-fable-5-2', 'd1', 'open', 1, 1);
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at, input_tokens, output_tokens, cache_read_tokens)
      VALUES ('s1', 'd1', 1, 'task', 'done', 1, 1000000, 100000, 1000000);`);
  const store = new EfficiencyStore(plainConnection(conn.db));

  // $8 input + $4 output + $0.20 cache read per the Fable 5.2 price list.
  expect(store.dispatchTelemetry('d1', 'claude-fable-5-2').costUsd).toBeCloseTo(12.2, 6);
});

test('every turn is priced once from its own tokens, and unpriced models stay uncosted', () => {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-eff-turn-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const blobs = new BlobStore(join(dir, 'blobs'));
  const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null, quality: 'partial' } as const;
  const finish = (sessionId: string, model: string, inputTokens = 1_000_000): unknown => {
    const records = new SessionRecords(conn, blobs, { sessionId, agentName: 'Lead', runner: 'acp', model, effort: null, speed: null, dispatchId: null }, () => 5);
    const turn = records.startTurn('owner');
    records.finishTurn(turn, { state: 'done', stopReason: 'end_turn', usage: { ...usage, inputTokens } }, { promptStartedAt: 1, context: { used: 1, size: 2 } });
    return conn.prepare('SELECT dispatch_id AS dispatchId, cost_usd AS costUsd, cost_source AS costSource FROM turns WHERE id = ?').get(turn);
  };

  expect(finish('neon', 'gemini-4-neon')).toEqual({ dispatchId: null, costUsd: 3, costSource: 'estimated' });
  // Turns of one session are each priced alone: the same tokens cost the same, twice the tokens twice as much.
  const first = finish('claude', 'claude-opus-5-5') as { costUsd: number };
  const second = finish('claude', 'claude-opus-5-5') as { costUsd: number };
  expect(first).toMatchObject({ costSource: 'estimated' });
  expect(first.costUsd).toBeGreaterThan(0);
  expect(second).toEqual(first);
  expect(finish('claude', 'claude-opus-5-5', 2_000_000)).toMatchObject({ costUsd: first.costUsd * 2 });
  // A model Relay does not price stays uncosted rather than borrowing another's rates.
  expect(finish('custom', 'my-local-llm')).toEqual({ dispatchId: null, costUsd: 0, costSource: null });
});

test('a release dispatch rolls its turns up when it ends, reported and estimated cost together as mixed', () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r1', 'Release', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at) VALUES ('d1', 'r1', 'notes', 'agent', 1, 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, state, created_at, updated_at) VALUES ('s1', 'writer', 'acp', 'gemini-4-neon', 'd1', 'open', 1, 1);
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at, model_id, input_tokens, cost_usd, cost_source, active_ms, telemetry_quality)
      VALUES ('s1', 'd1', 1, 'task', 'done', 1, 'claude-opus-5-5', 10, 0.5, 'reported', 400, 'full'),
        ('s1', 'd1', 2, 'task', 'done', 1, 'gemini-4-neon', 1000000, 3, 'estimated', 600, 'partial');`);

  expect(conn.transaction(() => new ReleaseStore(conn).finishDispatch('rel', 'd1', 'succeeded', null, 5))).toBe(true);
  expect(conn.prepare(`SELECT outcome, input_tokens AS inputTokens, cost_usd AS costUsd, cost_source AS costSource,
      active_ms AS activeMs, telemetry_quality AS quality FROM step_dispatches WHERE id = 'd1'`).get())
    .toEqual({ outcome: 'succeeded', inputTokens: 1_000_010, costUsd: 3.5, costSource: 'mixed', activeMs: 1_000, quality: 'partial' });
});

const stepOf = (wf: ReturnType<typeof workflow>, type: WorkflowStep['step_type']): WorkflowStep => {
  const step = wf.steps.find((s) => s.step_type === type);
  if (!step) throw new Error(`No ${type} step in ${wf.slug}`);
  return step;
};

test('settling a model dispatch records real time, cache and cost on step_dispatches, slices and efficiency rankings', async () => {
  const conn = testProject();
  addSlice(conn, 's1');
  const dir = mkdtempSync(join(tmpdir(), 'relay-eff-rollup-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = testClock(10_000);
  const slot = { runner: 'claude', model: 'opus' } as const;
  const wf = workflow('research', {}, { investigate: { models: [slot] } });
  const live = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: clock.now, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees: new Worktrees(conn, { repoDir: dir, mainBranch: 'main', worktreeRoot: join(dir, 'wt') }, clock.now),
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [wf], catalog: [{ ...slot, available: true }] }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => mockRunner(11, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'session/new') return Promise.resolve({ sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] });
        if (method !== 'session/prompt') return Promise.resolve({});
        clock.add(1_500);
        return Promise.resolve({
          stopReason: 'end_turn',
          usage: { inputTokens: 1_000, outputTokens: 500, cachedReadTokens: 4_000, cachedWriteTokens: 200, thoughtTokens: 100 },
        });
      },
    }).child,
  });

  const runner = testRunner(conn, live.steps, clock);

  runner.start('s1', wf);
  expect(await runner.run('s1')).toEqual({ status: 'done' });

  // step_dispatches and slices both hold the rolled-up totals.
  const dispatch = conn.prepare(`SELECT run_id AS runId, input_tokens AS inputTokens, output_tokens AS outputTokens,
      cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, thought_tokens AS thoughtTokens,
      active_ms AS activeMs, wait_ms AS waitMs, cost_usd AS costUsd, cost_source AS costSource, telemetry_quality AS quality
    FROM step_dispatches LIMIT 1`).get();
  // The runner gave no dollars, so the turn was estimated at Opus list price as it ended, and the dispatch says so.
  expect(dispatch).toMatchObject({
    inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 4_000, cacheWriteTokens: 200, thoughtTokens: 100,
    activeMs: 1_500, waitMs: 0, costSource: 'estimated', quality: 'full',
  });
  expect(Number(dispatch?.costUsd)).toBeGreaterThan(0);

  // A second dispatch with pre-populated telemetry skips the duplicate turns lookup (2 indexed updates only) and notifies `slices`.
  const store = new RuntimeStore(conn);
  const step = stepOf(wf, 'agent');
  const second = conn.transaction(() => store.openDispatch(String(dispatch?.runId), step, clock.now()));
  const changedSlices: string[] = [];
  await withinBudget(conn.db, { maxQueries: 2 }, (db) => {
    const tracked = { ...plainConnection(db), changed: (table: string, id: string | number) => { if (table === 'slices') changedSlices.push(String(id)); } };
    expect(new RuntimeStore(tracked).finishDispatch(second.id, {
      outcome: 'succeeded', route: slot, verdict: null, error: null, summary: 'Done', findings: null,
      headCommit: null, worktreeId: null, inputTokens: 200, outputTokens: 100, cacheReadTokens: 800,
      cacheWriteTokens: 0, thoughtTokens: 50, costUsd: 0.25, activeMs: 500, waitMs: 300, heldMs: 0, telemetryQuality: 'full',
    }, clock.now())).toBe(true);
  });
  expect(changedSlices).toEqual(['s1']);
  // A cost given without a source is the runner's own.
  expect(conn.prepare('SELECT cost_source AS costSource FROM step_dispatches WHERE id = ?').get(second.id)).toEqual({ costSource: 'reported' });

  const slice = conn.prepare(`SELECT input_tokens AS inputTokens, output_tokens AS outputTokens,
      cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, thought_tokens AS thoughtTokens,
      active_ms AS activeMs, wait_ms AS waitMs, cost_usd AS costUsd
    FROM slices WHERE id = 's1'`).get();
  expect(slice).toMatchObject({
    inputTokens: 1_200, outputTokens: 600, cacheReadTokens: 4_800, cacheWriteTokens: 200, thoughtTokens: 150,
    activeMs: 2_000, waitMs: 300,
  });
  expect(Number(slice?.costUsd)).toBeCloseTo(Number(dispatch?.costUsd) + 0.25, 6);

  const { rankings, steps } = readEfficiency(conn, { since: 0, until: clock.now() + 1 });
  expect(rankings[0]).toMatchObject({
    workflowSlug: 'research', stepName: 'investigate', runner: 'claude', model: 'opus', dispatches: 2,
    inputTokens: 1_200, outputTokens: 600, cacheReadTokens: 4_800, cacheWriteTokens: 200, totalActiveMs: 2_000,
  });
  expect(rankings[0]!.totalCostUsd).toBeGreaterThan(0.25);
  expect(rankings[0]!.cacheHitRate).toBeCloseTo(4_800 / 6_200, 6);
  expect(steps[0]).toMatchObject({ workflowSlug: 'research', stepName: 'investigate', dispatches: 2, activeMs: 2_000, waitMs: 300 });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

test('docs workflow skips full check on docs-only changes in command check and merge retest, but runs full check on non-doc edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-docs-fast-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const repoDir = join(dir, 'repo');
  const worktreeRoot = join(dir, 'wt');
  git(dir, 'init', '-b', 'main', repoDir);
  git(repoDir, 'config', 'user.email', 'test@relay.local');
  git(repoDir, 'config', 'user.name', 'Test');
  writeFileSync(join(repoDir, 'README.md'), '# Init\n');
  git(repoDir, 'add', 'README.md');
  git(repoDir, 'commit', '-m', 'init');

  const conn = testProject();
  // A failing project check proves the heavy check was skipped when the fast path passes, and ran when it falls back.
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'exit 1')").run();
  const worktrees = new Worktrees(conn, { repoDir, mainBranch: 'main', worktreeRoot }, () => 100);
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 100, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees, tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: null, quota: null, agents: null, config: null }),
    spawn: () => { throw new Error('no runner needed'); },
  });

  const store = new RuntimeStore(conn);
  const docsWf = workflow('docs');
  const testStep = stepOf(docsWf, 'command');
  const mergeStep = stepOf(docsWf, 'merge');
  const ctx = (sliceId: string, runId: string, step: WorkflowStep) => ({
    sliceId, runId, dispatchId: DISPATCH, step, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: 1,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });

  // 1. Docs workflow + only doc extensions (.md, .mdx, .txt, .rst): command check AND merge retest both fast-pass.
  addSlice(conn, 's-docs');
  conn.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES ('s-docs', 'c1', 1, 'README.md updated', 'git diff')").run();
  const docsRunId = conn.transaction(() => store.openRun('s-docs', docsWf, 100));
  const docsDispatch = conn.transaction(() => store.openDispatch(docsRunId, testStep, 100));
  const docsWt = await worktrees.createBuild(docsRunId, 'relay/s-docs/1');
  writeFileSync(join(docsWt.path, 'README.md'), '# Updated\n');
  writeFileSync(join(docsWt.path, 'guide.mdx'), 'Guide\n');
  writeFileSync(join(docsWt.path, 'notes.txt'), 'Notes\n');
  writeFileSync(join(docsWt.path, 'ref.rst'), 'Ref\n');

  const docsCheck = await adapters.steps.command.run({ ...ctx('s-docs', docsRunId, testStep), dispatchId: docsDispatch.id });
  expect(docsCheck.outcome).toBe('succeeded');
  expect(conn.prepare("SELECT command, outcome, classification FROM check_runs WHERE slice_id = 's-docs'").all())
    .toEqual([{ command: 'docs-scoped-check', outcome: 'passed', classification: 'passed' }]);
  expect(conn.prepare("SELECT met FROM acceptance_checks WHERE slice_id = 's-docs'").get()).toEqual({ met: 1 });

  // Advance main with a non-doc code file so mergeQueue must rebase and retest proves it diffs against rebased main.
  writeFileSync(join(repoDir, 'main.ts'), 'export const landed = true;\n');
  git(repoDir, 'add', 'main.ts');
  git(repoDir, 'commit', '-m', 'main code');
  const mergeDispatch = conn.transaction(() => store.openDispatch(docsRunId, mergeStep, 100));
  const merged = await adapters.steps.merge.run({ ...ctx('s-docs', docsRunId, mergeStep), dispatchId: mergeDispatch.id });
  expect(merged.outcome).toBe('succeeded');
  expect(conn.prepare("SELECT count(*) AS n FROM check_runs WHERE slice_id = 's-docs' AND command = 'docs-scoped-check' AND outcome = 'passed'").get())
    .toEqual({ n: 2 });

  // 2. Docs workflow + a code file changed: falls back to full project check ('exit 1') and fails.
  addSlice(conn, 's-code');
  const codeRunId = conn.transaction(() => store.openRun('s-code', docsWf, 100));
  const codeDispatch = conn.transaction(() => store.openDispatch(codeRunId, testStep, 100));
  const codeWt = await worktrees.createBuild(codeRunId, 'relay/s-code/1');
  writeFileSync(join(codeWt.path, 'README.md'), '# Also code\n');
  writeFileSync(join(codeWt.path, 'app.ts'), 'export const x = 1;\n');

  const codeCheck = await adapters.steps.command.run({ ...ctx('s-code', codeRunId, testStep), dispatchId: codeDispatch.id });
  expect(codeCheck.outcome).toBe('failed');
  expect(conn.prepare("SELECT command, outcome FROM check_runs WHERE slice_id = 's-code'").all())
    .toEqual([{ command: 'exit 1', outcome: 'failed' }]);

  // 3. Non-docs workflow ('feature') + markdown-only change: still runs full project check ('exit 1').
  addSlice(conn, 's-feat');
  const featWf = workflow('feature');
  const featStep = stepOf(featWf, 'command');
  const featRunId = conn.transaction(() => store.openRun('s-feat', featWf, 100));
  const featDispatch = conn.transaction(() => store.openDispatch(featRunId, featStep, 100));
  const featWt = await worktrees.createBuild(featRunId, 'relay/s-feat/1');
  writeFileSync(join(featWt.path, 'README.md'), '# Feature doc edit\n');

  const featCheck = await adapters.steps.command.run({ ...ctx('s-feat', featRunId, featStep), dispatchId: featDispatch.id });
  expect(featCheck.outcome).toBe('failed');
  expect(conn.prepare("SELECT command, outcome FROM check_runs WHERE slice_id = 's-feat'").all())
    .toEqual([{ command: 'exit 1', outcome: 'failed' }]);
});
