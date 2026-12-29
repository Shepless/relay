import type { AbTestCard, RpcInput, Workflow } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { mockRunner, toolTokenOf } from '../acp/fixture';
import { commit, sh, tempRepo, testWorktrees } from '../git/fixture';
import { subscription } from '../routing/fixture';
import { ToolServer } from '../tools/server';
import { verdictTool } from '../tools/verdict';
import { AbTestRunner } from './abtest-runner';
import { waitUntil } from './assembled.fixture';
import { testProject, workflow } from './fixture';
import { reconcileAfterRestart, RuntimeStore } from './runtime';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const LEAD = '00000000-0000-4000-8000-00000000000f';
const [S1, S2] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
const CONTROL_RUN = '00000000-0000-4000-8000-0000000000c1';
const OPUS = { runner: 'claude', model: 'opus' } as const;
const GPT = { runner: 'codex', model: 'gpt-6.2-astra' } as const;
const FEATURE: Workflow = workflow('feature');

/** What a replayed turn does: builds `built.txt`, gives a verdict, never answers (`hang`), or is reaped right as it ends (`reap`). */
type Turn = 'build' | 'build-game' | 'approve' | 'hang' | 'reap';

/**
 * A/B runners over a real repository where slices S1 and S2 landed `feature.txt` and `other.txt` from the initial commit
 * and main moved on after; S1's own run recorded a build (whose first check failed, so it was repaired once) and a review.
 * Each replayed turn, picked by the slice its prompt names, does what `turns` says, in order.
 */
function harness(turns: Record<string, Turn[]>, flow: Workflow = FEATURE) {
  const { root, repo, cleanup } = tempRepo();
  const conn = testProject(join(root, 'project.db'));
  const base = sh(repo, 'rev-parse', 'HEAD');
  const [landed1, landed2] = [commit(repo, { 'feature.txt': 'done\n' }, 'S1'), commit(repo, { 'other.txt': 'done\n' }, 'S2')];
  const mainTip = commit(repo, { 'later.txt': 'later\n' }, 'later');
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, 'Lead', 'claude', 1, 'open', 1, 1)").run(LEAD);
  const slice = conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, slice_kind, workflow_slug, landed_from, landed_to, created_at, updated_at)
    VALUES (?, 'm1', ?, ?, 'completed', 'feature', 'feature', ?, ?, 1, ?)`);
  slice.run(S1, 'Slice S1', 1, base, landed1, 20);
  slice.run(S2, 'Slice S2', 2, landed1, landed2, 10);
  conn.db.exec(`UPDATE milestones SET code = 'M1';
    INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test -f built.txt');
    INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES ('${S1}', 'works', 1, 'Works', 'tests');
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES ('${CONTROL_RUN}', '${S1}', 'S1', '{}', 'completed', 1, 1, 9);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, runner_kind, model_id, verdict, findings_json, cost_usd, cost_source, active_ms, created_at, updated_at, ended_at) VALUES
      ('d1', '${CONTROL_RUN}', 'build', 'agent', 1, 'ended', 'succeeded', 'claude', 'opus', NULL, NULL, 0.5, 'reported', 60000, 1, 1, 2),
      ('d2', '${CONTROL_RUN}', 'test', 'command', 1, 'ended', 'failed', NULL, NULL, NULL, NULL, 0, NULL, 0, 2, 2, 3),
      ('d3', '${CONTROL_RUN}', 'repair', 'repair', 1, 'ended', 'succeeded', 'claude', 'opus', NULL, NULL, 0.25, 'reported', 20000, 3, 3, 4),
      ('d4', '${CONTROL_RUN}', 'review', 'review', 1, 'ended', 'failed', 'claude', 'sonnet', 'changes_needed', '["a","b"]', 0.2, 'estimated', 30000, 5, 5, 6);`);
  const prompts: { slice: string; text: string; head: string; cwd: string }[] = [];
  const queues = new Map(Object.entries(turns).map(([name, each]) => [name, [...each]]));
  const server = new ToolServer({ verdict: verdictTool(conn, () => 5) });
  /** What a scripted turn does in the session's worktree. */
  const act = async (turn: Turn | undefined, token: string, cwd: string): Promise<void> => {
    if (turn === 'build') writeFileSync(join(cwd, 'built.txt'), 'built\n');
    if (turn === 'build-game') {
      mkdirSync(join(cwd, 'game'));
      writeFileSync(join(cwd, 'game/built.txt'), 'built\n');
    }
    if (turn === 'approve') await server.call(token, 'verdict', { verdict: 'approve', summary: 'Fine.', findings: [{ text: 'Name it', severity: 'small' }] });
  };
  const spawn = () => {
    let [token, cwd, reapOnKill] = ['', '', false];
    const runner = mockRunner(7, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'session/new') {
          const opened = params as { cwd: string; mcpServers: { env: { name: string; value: string }[] }[] };
          [token, cwd] = [toolTokenOf(opened.mcpServers[0]?.env), opened.cwd];
          return { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt') return {};
        const text = (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '';
        const name = /# Slice: Slice (S\d)/.exec(text)?.[1] ?? '?';
        prompts.push({ slice: name, text, head: sh(cwd, 'rev-parse', 'HEAD'), cwd });
        const turn = queues.get(name)?.shift();
        if (turn === 'hang') return new Promise(() => {});
        reapOnKill ||= turn === 'reap';
        await act(turn, token, cwd);
        return { stopReason: 'end_turn', usage: { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 } };
      },
    });
    const kill = runner.child.kill;
    runner.child.kill = (sig) => {
      if (reapOnKill) {
        reapOnKill = false;
        const open = conn.prepare('SELECT id FROM step_dispatches WHERE ended_at IS NULL').get() as { id: string } | undefined;
        if (open) {
          new RuntimeStore(conn).endDispatches([open.id], 'timed_out', 'Step timed out', 1_000);
          runners.at(-1)?.abort(open.id, 'Step timed out');
        }
      }
      return kill(sig);
    };
    return runner.child;
  };
  const hostCalls: { name: string; input: unknown }[] = [];
  const bridge = {
    host: (name: string, input: unknown) => {
      hostCalls.push({ name, input });
      return Promise.resolve(name === 'global.workflows.list' ? { workflows: [{ workflow: flow, scope: 'global', overridden: false }] } : { ok: true });
    },
  } as never;
  const snapshots = () => ({
    workflows: { workflows: [flow], catalog: [OPUS, GPT].map((slot) => ({ ...slot, available: true })) },
    quota: { subscriptions: [subscription('claude', 0), subscription('codex', 0)] }, agents: null, config: null,
  });
  const mailed: string[] = [];
  const runners: AbTestRunner[] = [];
  /** A runner over the project, as an engine (re)started on it makes one. */
  const start = (): AbTestRunner => {
    const runner = new AbTestRunner({
      conn, blobs: new BlobStore(join(root, 'blobs')), worktrees: testWorktrees(conn, root, repo), spawn, tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      snapshots, bridge, projectId: 'p1', onMail: (sessionId) => mailed.push(sessionId), now: () => 1_000,
    });
    runners.push(runner);
    return runner;
  };
  cleanups.push(async () => {
    await Promise.all(runners.map((each) => each.close()));
    conn.db.close();
    cleanup();
  });
  const begin = async (runner: AbTestRunner, input: Omit<Extract<RpcInput<'pipeline.abTest'>, { op: 'start' }>, 'op' | 'sessionId'>): Promise<string> =>
    ((await runner.handle({ op: 'start', sessionId: LEAD as never, ...input })) as { runId: string }).runId;
  return { conn, repo, base, landed1, mainTip, prompts, hostCalls, mailed, start, begin };
}

type Harness = ReturnType<typeof harness>;
const ended = (h: Harness, runId: string) => () => h.conn.prepare('SELECT 1 FROM runs WHERE id = ? AND ended_at IS NOT NULL').get(runId) !== undefined;
/** The run's one card in Lead's chat, as `status` also answers it. */
async function cardOf(h: Harness, runner: AbTestRunner, runId: string): Promise<AbTestCard> {
  const rows = h.conn.prepare("SELECT payload_json AS payload FROM items WHERE session_id = ? AND kind = 'notice' AND item_key = ?").all(LEAD, `abtest:${runId}`) as { payload: string }[];
  const payload = JSON.parse(rows[0]!.payload) as { noticeKind: string; text: string };
  const card = JSON.parse(payload.text) as AbTestCard;
  expect([rows.length, payload.noticeKind, (await runner.handle({ op: 'status', runId: runId as never }))]).toEqual([1, 'abtest_run', { op: 'status', card }]);
  return card;
}
const dispatches = (h: Harness, runId: string): unknown =>
  h.conn.prepare('SELECT step_name AS step, attempt, outcome, workflow_kind AS kind FROM step_dispatches WHERE run_id = ? ORDER BY rowid').all(runId);
const liveWorktrees = (h: Harness, runId: string): number =>
  (h.conn.prepare('SELECT count(*) AS n FROM worktrees WHERE run_id = ? AND removed_at IS NULL').get(runId) as { n: number }).n;

test('a build replay checks out landed_from detached, builds and checks once without touching main or the slice, removes its worktree, scores it against the Control, and applies globally', async () => {
  const h = harness({ S1: ['build'] });
  const runner = h.start();
  const runId = await h.begin(runner, { workflowSlug: 'feature', stepName: 'build', challenger: GPT, sliceIds: [S1 as never], initiatedBy: 'lead' });
  await waitUntil(ended(h, runId));

  expect(h.prompts.map(({ slice, head }) => ({ slice, head }))).toEqual([{ slice: 'S1', head: h.base }]);
  expect({
    main: sh(h.repo, 'rev-parse', 'main'), branches: sh(h.repo, 'branch', '--format=%(refname)'), worktree: [liveWorktrees(h, runId), existsSync(h.prompts[0]!.cwd)],
    slice: h.conn.prepare(`SELECT (SELECT met FROM acceptance_checks WHERE slice_id = ?1) AS met, (SELECT count(*) FROM check_runs) AS checks`).get(S1),
    dispatches: dispatches(h, runId), mailed: h.mailed,
  }).toEqual({
    main: h.mainTip, branches: 'refs/heads/main', worktree: [0, false], slice: { met: 0, checks: 0 },
    dispatches: [{ step: `${S1}:build`, attempt: 1, outcome: 'succeeded', kind: null }], mailed: [LEAD],
  });
  const card = await cardOf(h, runner, runId);
  expect(card).toMatchObject({
    state: 'completed', stepName: 'build', challenger: GPT, decision: null,
    trials: [{
      sliceId: S1, code: 'M1/01', landedFrom: h.base, landedTo: h.landed1, status: 'completed',
      control: { route: OPUS, passed: false, durationMs: 60_000, costUsd: 0.5, costSource: 'reported', repairCount: 1 },
      challenger: { route: GPT, passed: true, repairCount: 0, error: null, sessionId: expect.any(String) },
    }],
    summary: { completedTrials: 1, controlPassed: 0, challengerPassed: 1, controlAvgMs: 60_000, controlTotalCostUsd: 0.5, controlCostSource: 'reported', controlAvgRepairs: 1 },
  });

  expect(await runner.handle({ op: 'apply', runId: runId as never, target: 'global' })).toEqual({ op: 'apply', applied: 'global', workflowSlug: 'feature', stepName: 'build' });
  const saved = h.hostCalls.find((call) => call.name === 'global.workflows.change')?.input as { projectId?: string; workflow: Workflow };
  expect([h.hostCalls.map((call) => call.input).filter((input) => (input as { projectId?: string }).projectId !== undefined), saved.workflow.steps.find((step) => step.step_name === 'build')?.models])
    .toEqual([[], [GPT, OPUS]]);
  expect((await cardOf(h, runner, runId)).decision).toEqual({ target: 'global', at: 1_000 });
});

test('a review replay checks out landed_to without install, reviews landed_from..landed_to against the Control verdict, and applies to this project once', async () => {
  const h = harness({ S1: ['approve'] });
  // the Control review's saved estimate stands, though its tokens would price differently today
  h.conn.db.exec("UPDATE step_dispatches SET input_tokens = 1000000 WHERE id = 'd4'");
  const runner = h.start();
  // no slices named: the latest with a recorded Control review comes first
  const runId = await h.begin(runner, { workflowSlug: 'feature', stepName: 'review', challenger: GPT, count: 1, initiatedBy: 'owner' });
  await expect(runner.handle({ op: 'apply', runId: runId as never, target: 'keep' })).rejects.toThrow('Wait for the A/B test to finish');
  await waitUntil(ended(h, runId));

  const [prompt] = h.prompts;
  expect([prompt?.head, prompt?.text.includes(`Base commit: ${h.base}`), prompt?.text.includes('Changed files:\n- feature.txt\n'), h.mailed]).toEqual([h.landed1, true, true, []]);
  expect((await cardOf(h, runner, runId)).trials).toMatchObject([{
    sliceId: S1, status: 'completed',
    control: { route: { runner: 'claude', model: 'sonnet' }, passed: true, verdict: 'changes_needed', findingsCount: 2, durationMs: 30_000, costUsd: 0.2, costSource: 'estimated' },
    challenger: { route: GPT, passed: true, verdict: 'approve', findingsCount: 1, summary: 'Fine.' },
  }]);
  const replay = h.conn.prepare('SELECT cost_usd AS costUsd, cost_source AS costSource FROM step_dispatches WHERE run_id = ?').get(runId) as { costUsd: number; costSource: string };
  expect(replay.costUsd).toBeGreaterThan(0);
  expect((await cardOf(h, runner, runId)).trials[0]?.challenger).toMatchObject(replay);

  await runner.handle({ op: 'apply', runId: runId as never, target: 'project' });
  const saved = h.hostCalls.find((call) => call.name === 'global.workflows.change')?.input as { projectId?: string; workflow: Workflow };
  expect([saved.projectId, saved.workflow.steps.find((step) => step.step_name === 'review')?.models]).toEqual(['p1', [GPT, OPUS]]);
  await expect(runner.handle({ op: 'apply', runId: runId as never, target: 'global' })).rejects.toThrow('already settled as project');
});

test('a crash mid-trial keeps finished trials, mails Lead no worker interruption, cleans the stale worktree and resumes the unfinished trial', async () => {
  const h = harness({ S1: ['build'], S2: ['hang', 'build'] });
  const crashed = h.start();
  const runId = await h.begin(crashed, { workflowSlug: 'feature', stepName: 'build', challenger: GPT, sliceIds: [S1 as never, S2 as never], initiatedBy: 'lead' });
  await waitUntil(() => h.prompts.length === 2);
  const finished = (await cardOf(h, crashed, runId)).trials[0];

  // the engine dies with S2 replaying: restart reconciliation ends its dispatch interrupted, and it is no coordinated worker
  reconcileAfterRestart(h.conn, 2_000);
  expect(liveWorktrees(h, runId)).toBe(1);

  const restarted = h.start();
  restarted.resume();
  await waitUntil(ended(h, runId));
  const card = await cardOf(h, restarted, runId);
  expect({
    stale: existsSync(h.prompts[1]!.cwd), live: liveWorktrees(h, runId), heads: h.prompts.map(({ slice, head }) => [slice, head]),
    dispatches: dispatches(h, runId), first: card.trials[0], states: card.trials.map((trial) => trial.status), mailed: h.mailed,
  }).toEqual({
    stale: false, live: 0, heads: [['S1', h.base], ['S2', h.landed1], ['S2', h.landed1]],
    dispatches: [
      { step: `${S1}:build`, attempt: 1, outcome: 'succeeded', kind: null }, { step: `${S2}:build`, attempt: 1, outcome: 'interrupted', kind: null },
      { step: `${S2}:build`, attempt: 2, outcome: 'succeeded', kind: null },
    ],
    first: finished, states: ['completed', 'completed'], mailed: [LEAD],
  });

  await restarted.handle({ op: 'apply', runId: runId as never, target: 'keep' });
  expect([h.hostCalls, (await cardOf(h, restarted, runId)).decision]).toEqual([[], { target: 'keep', at: 1_000 }]);
});

test('a watchdog reap racing with turn completion scores the unchecked timed-out build as failed with the timeout error', async () => {
  const h = harness({ S1: ['reap'] });
  const runner = h.start();
  const runId = await h.begin(runner, { workflowSlug: 'feature', stepName: 'build', challenger: GPT, sliceIds: [S1 as never], initiatedBy: 'owner' });
  await waitUntil(ended(h, runId));

  expect(dispatches(h, runId)).toEqual([{ step: `${S1}:build`, attempt: 1, outcome: 'timed_out', kind: null }]);
  expect(await cardOf(h, runner, runId)).toMatchObject({
    state: 'completed',
    trials: [{
      sliceId: S1, status: 'completed',
      challenger: { route: GPT, passed: false, error: 'Step timed out' },
    }],
    summary: { completedTrials: 1, challengerPassed: 0 },
  });
});

test('a build replay runs only the checks its changed files call for, as the Control\'s diff-scoped check did', async () => {
  const h = harness({ S1: ['build-game'] });
  // `web` has no folder and would fail if it ran: only a build confined to `game` may skip it.
  h.conn.db.exec("DELETE FROM project_checks; INSERT INTO project_checks (position, cwd, command) VALUES (0, 'game', 'test -f built.txt'), (1, 'web', 'exit 1');");
  const runner = h.start();
  const runId = await h.begin(runner, { workflowSlug: 'feature', stepName: 'build', challenger: GPT, sliceIds: [S1 as never], initiatedBy: 'lead' });
  await waitUntil(ended(h, runId));

  expect(await cardOf(h, runner, runId)).toMatchObject({ trials: [{ challenger: { route: GPT, passed: true, error: null } }] });
});

test('a build replay holds the project check to the workflow\'s command step limits, not the build step\'s', async () => {
  const h = harness({ S1: ['build'] }, workflow('feature', {}, { test: { timeout_ms: 200 }, build: { timeout_ms: 600_000, idle_timeout_ms: 600_000 } }));
  h.conn.db.exec("DELETE FROM project_checks; INSERT INTO project_checks (position, command) VALUES (0, 'sleep 30')");
  const runner = h.start();
  const runId = await h.begin(runner, { workflowSlug: 'feature', stepName: 'build', challenger: GPT, sliceIds: [S1 as never], initiatedBy: 'lead' });
  await waitUntil(ended(h, runId), 20_000);

  expect(await cardOf(h, runner, runId)).toMatchObject({ trials: [{ challenger: { route: GPT, passed: false } }] });
});

test('a build replay with no command step is held to the merge step\'s limits', async () => {
  const h = harness({ S1: ['build'] }, workflow('feature', {}, { test: { enabled: false }, merge: { timeout_ms: 200 }, build: { timeout_ms: 600_000, idle_timeout_ms: 600_000 } }));
  h.conn.db.exec("DELETE FROM project_checks; INSERT INTO project_checks (position, command) VALUES (0, 'sleep 30')");
  const runner = h.start();
  const runId = await h.begin(runner, { workflowSlug: 'feature', stepName: 'build', challenger: GPT, sliceIds: [S1 as never], initiatedBy: 'lead' });
  await waitUntil(ended(h, runId), 20_000);

  expect(await cardOf(h, runner, runId)).toMatchObject({ trials: [{ challenger: { route: GPT, passed: false } }] });
});

test.each([
  { title: 'a merge that failed its project checks fails it', kind: 'tests_failed', passed: false },
  { title: 'a merge that failed for another reason is skipped for the next', kind: 'merge_conflict', passed: true },
])('the Control\'s first check may run inside Merge: $title', async ({ kind, passed }) => {
  const h = harness({ S1: ['build'] });
  h.conn.db.exec(`UPDATE step_dispatches SET step_name = 'merge', step_type = 'merge', failure_kind = '${kind}' WHERE id = 'd2';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, created_at, updated_at, ended_at)
      VALUES ('d5', '${CONTROL_RUN}', 'merge', 'merge', 2, 'ended', 'succeeded', 7, 7, 8);`);
  const runner = h.start();
  const runId = await h.begin(runner, { workflowSlug: 'feature', stepName: 'build', challenger: GPT, sliceIds: [S1 as never], initiatedBy: 'lead' });
  await waitUntil(ended(h, runId));

  expect(await cardOf(h, runner, runId)).toMatchObject({ trials: [{ control: { route: OPUS, passed } }] });
});

test('a card update that throws as a trial session opens still stops its runner', async () => {
  const h = harness({});
  h.conn.db.exec(`CREATE TRIGGER card_fails BEFORE UPDATE OF pipeline_json ON runs
    WHEN json_extract(NEW.pipeline_json, '$.card.trials[0].status') = 'running' AND json_extract(NEW.pipeline_json, '$.card.trials[0].challenger.sessionId') IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'card failed'); END`);
  const runner = h.start();
  const runId = await h.begin(runner, { workflowSlug: 'feature', stepName: 'build', challenger: GPT, sliceIds: [S1 as never], initiatedBy: 'owner' });
  await waitUntil(ended(h, runId));

  expect(h.conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect((await cardOf(h, runner, runId)).trials).toMatchObject([{ status: 'completed', challenger: { passed: false, error: 'card failed' } }]);
});
