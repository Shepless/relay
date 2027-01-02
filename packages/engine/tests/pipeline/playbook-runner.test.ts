import { type Subscription, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, type SqlConnection } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { type ExternalMcp } from '../../src/acp/external-mcp';
import { mockRunner, toolTokenOf } from '../_helpers/acp';
import { WakeScheduler } from '../../src/acp/wakes';
import { EventDispatcher } from '../../src/events/dispatcher';
import { listeners } from '../../src/events/listeners';
import { subscription } from '../_helpers/routing';
import { composeTools } from '../../src/tools/actions';
import { keepRecord } from '../../src/tools/records';
import { ToolServer } from '../../src/tools/server';
import { verdictTool } from '../../src/tools/verdict';
import type { LeaseClient } from '../../src/views/session';
import { waitUntil } from '../_helpers/assembled';
import { PipelineCoordinator } from '../../src/pipeline/coordinator';
import { idleMergeQueue, scriptedAdapters, testProject, workflow } from '../_helpers/pipeline';
import { conversationListener } from '../../src/pipeline/mail';
import { PlaybookRunner } from '../../src/pipeline/playbook-runner';
import { reconcileAfterRestart } from '../../src/pipeline/runtime';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const LEAD = '00000000-0000-4000-8000-00000000000f';
const [OPUS, GPT] = [{ runner: 'claude', model: 'opus' }, { runner: 'codex', model: 'gpt-5' }] as const;
const catalog: { runner: 'claude' | 'codex'; model: string; available: boolean }[] = [OPUS, GPT].map((slot) => ({ ...slot, available: true }));

/** A model step of a playbook, on Opus unless it is a review (which runs on another family than the steps before it). */
const step = (step_name: string, step_type: 'agent' | 'review', extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  step_name, step_type, role: step_type === 'review' ? 'reviewer' : 'researcher', adapter: null, enabled: true, models: [step_type === 'review' ? GPT : OPUS],
  max_retries: 0, timeout_ms: 60_000, idle_timeout_ms: null, ...extra,
});
/** A human gate: parks the run until the owner answers. */
const gate = (step_name: string): WorkflowStep => ({ ...step(step_name, 'agent'), step_type: 'gate', role: null, adapter: 'owner-gate', models: [] });
const playbook = (steps: WorkflowStep[], patch: Partial<Workflow> = {}): Workflow => ({ ...workflow('research'), id: 'wf-pb', slug: 'pb', title: 'Probe', steps, ...patch });

/**
 * What a step's agent does in its turn: says `say`, keeps a report or design, saves and Visual-QA-checks its design `qa`
 * times over, gives a verdict, or never answers (`hang`).
 */
interface Turn {
  readonly error?: string; readonly say?: string; readonly report?: string; readonly design?: true; readonly qa?: number; readonly verdict?: string; readonly hang?: true; readonly wait?: Promise<void>;
}

/**
 * A playbook runner on a fresh project with Lead's chat, whose runners answer each step's prompt as `turns` says by step
 * (in order, one per dispatch), on `host`'s subscriptions and catalog (signed-in, unused Claude and Codex by default). Its `artifact` posts the record it keeps into the step's turn as Lead's tools do.
 */
function harness(workflows: Workflow[], turns: Record<string, Turn[]>, host: { subscriptions?: Subscription[]; catalog?: typeof catalog; externalMcp?: ExternalMcp; leases?: LeaseClient; noLead?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-playbook-'));
  const conn = testProject();
  if (!host.noLead) conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, 'Lead', 'claude', 1, 'open', 1, 1)").run(LEAD);
  const prompts: { step: string; text: string }[] = [];
  const mcpServers: { name: string }[][] = [];
  const cwds: string[] = [];
  const [created, removed] = [[] as string[], [] as string[]];
  const blobs = new BlobStore(join(dir, 'blobs'));
  const events = new DomainEventsStore(conn, blobs);
  const outcome = (runId: string, state = 'completed') => {
    const rows = conn.prepare(`SELECT e.event_id, e.kind, d.listener, d.destination, d.state FROM domain_events e
      LEFT JOIN event_deliveries d USING (event_id) WHERE e.subject = ?`).all(runId);
    expect(rows).toEqual([{ event_id: expect.any(String), kind: `playbook.${state}`, listener: 'lead', destination: 'primary', state: 'pending' }]);
    const summary = events.read(String(rows[0]!.event_id))!.payload.summary;
    if (typeof summary !== 'string') throw new Error('Expected a playbook summary');
    return summary;
  };
  const quiet = () => {
    expect(conn.prepare('SELECT kind FROM domain_events').all()).toEqual([]);
    expect(conn.prepare('SELECT id FROM agent_mail').all()).toEqual([]);
  };
  const queues = new Map(Object.entries(turns).map(([name, each]) => [name, [...each]]));
  const keep = (type: 'report' | 'design') => async (args: Readonly<Record<string, unknown>>, caller: { sessionId: string }) => {
    const title = String(args.title);
    const path = await keepRecord(conn, join(dir, 'records'), type, title, String(args.markdown ?? args.html));
    show(caller.sessionId, { type, title, path });
    return { path };
  };
  const show = (sessionId: string, artifact: { type: string; title: string; path: string }): void =>
    runners.forEach((each) => each.post(sessionId, { sessionUpdate: 'notice', noticeKind: 'turn_artifact', text: JSON.stringify(artifact) }));
  /** Visual QA as Lead's tools show it: one screenshot per size, kept under the same path on every check of the same page. */
  const visualQa = async (_args: Readonly<Record<string, unknown>>, caller: { sessionId: string }) => {
    for (const size of ['desktop', 'mobile']) show(caller.sessionId, { type: 'screenshot', title: `Mock ${size}`, path: `qa/mock-${size}.png` });
    return { ok: true };
  };
  const server = new ToolServer(composeTools(
    { verdict: verdictTool(conn, () => 5) }, { artifact: { write_report: keep('report'), save_design: keep('design'), visual_qa: visualQa } },
  ));
  const snapshots = () => ({
    workflows: { workflows, catalog: host.catalog ?? catalog }, quota: { subscriptions: host.subscriptions ?? [subscription('claude', 0), subscription('codex', 0)] }, agents: null, config: null,
  });
  const spawn = () => {
    let token = '';
    const runner = mockRunner(7, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'session/new') {
          mcpServers.push((params as { mcpServers: { name: string }[] }).mcpServers);
          cwds.push((params as { cwd: string }).cwd);
          token = toolTokenOf((params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0]?.env);
          return { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt') return {};
        const text = (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '';
        const name = /# Step\n\nDo step "([^"]+)"/.exec(text)?.[1] ?? 'review';
        prompts.push({ step: name, text });
        const turn = queues.get(name)?.shift() ?? {};
        await act(token, turn, (say) => runner.peer.notify('session/update', { sessionId: 't1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: say } } }));
        return { stopReason: 'end_turn' };
      },
    });
    return runner.child;
  };
  /** Does what a step's turn says through Relay's tools, then says its text. */
  const act = async (token: string, turn: Turn, say: (text: string) => void): Promise<void> => {
    if (turn.error) throw new Error(turn.error);
    if (turn.hang) return new Promise(() => {});
    if (turn.wait) await turn.wait;
    if (turn.report) await server.call(token, 'artifact', { action: 'write_report', title: turn.report, markdown: `# ${turn.report}` });
    if (turn.design) await server.call(token, 'artifact', { action: 'save_design', title: 'Mock', html: '<p>Mock</p>' });
    for (let round = 0; round < (turn.qa ?? 0); round++) {
      await server.call(token, 'artifact', { action: 'save_design', title: 'Mock', html: `<p>Mock ${round}</p>` });
      await server.call(token, 'artifact', { action: 'visual_qa', target: 'designs/mock.html' });
    }
    if (turn.verdict) await server.call(token, 'verdict', { verdict: turn.verdict, summary: 'Holds up.', findings: [{ text: 'Cite the profile', severity: 'small' }] });
    if (turn.say) say(turn.say);
  };
  const worktrees = {
    project: { repoDir: dir }, buildFor: (runId: string) => (created.includes(runId) ? { id: 'w1', path: dir } : undefined), changedFiles: () => Promise.resolve([]),
    // Making a copy takes a while, as `git worktree add` does: a second ask before it is made sees none yet.
    createBuild: async (runId: string) => { await Promise.resolve(); created.push(runId); return { id: 'w1', path: dir }; },
    removeForRun: (runId: string) => (removed.push(runId), Promise.resolve()),
  } as never;
  const runners: PlaybookRunner[] = [];
  /** A runner over the project, as an engine (re)started on it makes one. */
  const start = (): PlaybookRunner => {
    const runner = new PlaybookRunner({
      conn, blobs, worktrees, spawn, tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      snapshots, ...(host.externalMcp ? { externalMcp: host.externalMcp } : {}), ...(host.leases ? { leases: host.leases } : {}), recordsDir: join(dir, 'records'), now: () => 1_000,
    });
    runners.push(runner);
    return runner;
  };
  cleanups.push(async () => {
    await Promise.all(runners.map((each) => each.close()));
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { conn, dir, prompts, mcpServers, cwds, blobs, outcome, quiet, created, removed, start, snapshots };
}

const ended = (conn: SqlConnection, runId: string) => () => conn.prepare('SELECT 1 FROM runs WHERE id = ? AND ended_at IS NOT NULL').get(runId) !== undefined;
const runRow = (conn: SqlConnection, runId: string): unknown => conn.prepare('SELECT state, workflow_kind AS kind FROM runs WHERE id = ?').get(runId);
/** The run's one card in Lead's chat: how many there are, how often it was written, and what it shows. */
function cardOf(conn: SqlConnection, runId: string): { count: number; revision: number; card: { state: string; error: string | null; steps: { name: string; status: string; sessionId: string | null; lanes?: { lane: number; state: string; sessionId: string | null; runner?: string; model?: string }[]; artifacts: { type: string; path: string }[] }[] } } {
  const rows = conn.prepare("SELECT revision, payload_json AS payload FROM items WHERE session_id = ? AND kind = 'notice' AND item_key = ?").all(LEAD, `playbook:${runId}`) as { revision: number; payload: string }[];
  const payload = JSON.parse(rows[0]!.payload) as { noticeKind: string; text: string };
  expect(payload.noticeKind).toBe('playbook_run');
  return { count: rows.length, revision: rows[0]!.revision, card: JSON.parse(payload.text) };
}
const mailTo = (conn: SqlConnection): string[] =>
  (conn.prepare('SELECT body FROM agent_mail WHERE recipient_session_id = ? ORDER BY id').all(LEAD) as { body: string }[]).map((row) => row.body);
/** The section of a step's prompt that hands on what the steps before left. */
/** What each model step of the run was handed, in order: its kind and the step it came from, as `$.handoff` kept them. */
const handoffsOf = (conn: SqlConnection, runId: string) => conn.prepare(`SELECT step_name AS step, json_extract(config_json, '$.handoff.kind') AS kind,
    json_extract(config_json, '$.handoff.fromStep') AS "from" FROM step_dispatches WHERE run_id = ? AND step_type <> 'gate' ORDER BY rowid`).all(runId).map((row) => ({ ...row }));
const handoffIn = (prompt: string): string => /## Handed on by the steps before\n\n([\s\S]*?)\n\n# Step/.exec(prompt)?.[1] ?? '';

test('a playbook runs its enabled steps in order, each handed what the steps before left, keeps each typed output, rewrites its one card, and queues one result for both Lead and owner starts', async () => {
  const steps = [
    step('investigate', 'agent', { brief: 'Profile the build first.' }), step('skipped', 'agent', { enabled: false }),
    step('draft', 'agent'), step('critique', 'review', { output: 'verdict' }),
  ];
  const h = harness([playbook(steps)], {
    investigate: [{ report: 'Build profile', say: 'Webpack dominates.' }, { say: 'Again.' }],
    draft: [{ say: 'Cache the loaders.' }, { say: 'Drafted again.' }],
    review: [{ report: 'Review notes', verdict: 'approve_with_fixes' }, { verdict: 'approve' }],
  });
  const runner = h.start();

  const { runId } = runner.run({ slug: 'pb', objective: 'Why is the build slow?', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(ended(h.conn, runId));

  expect(h.prompts.map((each) => each.step)).toEqual(['investigate', 'draft', 'review']);
  const [first, second, third] = h.prompts.map((each) => each.text);
  expect(first).toMatch(/# Playbook: Probe\n\n## Objective\n\nWhy is the build slow\?\n\n# Step\n\nDo step "investigate" of this playbook\.\n\nThis step's brief:\nProfile the build first\.[\s\S]*`write_report`/);
  // the draft is handed the report the investigation kept and what it said; the review both steps' outputs
  expect(handoffIn(second!)).toMatch(/### investigate\nKept report "Build profile": reports\/build-profile\.md\nWebpack dominates\.$/);
  expect(handoffIn(third!)).toMatch(/### investigate\n[\s\S]*### draft\nKept report "Probe draft [0-9a-f]{8}": reports\/probe-draft-[0-9a-f]{8}\.md\nCache the loaders\.$/);
  expect(third).toContain('relay `verdict` tool');
  // a report step that kept none has its last words kept as its report
  const draft = cardOf(h.conn, runId).card.steps.find((each) => each.name === 'draft')!;
  expect(readFileSync(join(h.dir, 'records', draft.artifacts[0]!.path), 'utf8')).toMatch(/^# Probe draft [0-9a-f]{8}\n\nCache the loaders\.\n$/);
  expect(cardOf(h.conn, runId)).toMatchObject({
    count: 1, revision: 11,
    card: { state: 'completed', error: null, steps: [
      { name: 'investigate', status: 'succeeded', runner: expect.any(String), artifacts: [{ type: 'report', path: 'reports/build-profile.md' }] },
      { name: 'draft', status: 'succeeded' }, { name: 'critique', status: 'succeeded', artifacts: [{ type: 'report', path: 'reports/review-notes.md' }] },
    ] },
  });
  expect(h.conn.prepare("SELECT step_name AS step, verdict FROM step_dispatches WHERE run_id = ? AND step_type = 'review'").all(runId)).toEqual([{ step: 'critique', verdict: 'approve_with_fixes' }]);
  expect(handoffsOf(h.conn, runId)).toEqual([
    { step: 'investigate', kind: 'plan', from: null }, { step: 'draft', kind: 'step_output', from: 'investigate' }, { step: 'critique', kind: 'step_output', from: 'draft' },
  ]);
  // each step names the session its attempt ran in, so the card can open its transcript
  const stepSessions = h.conn.prepare('SELECT d.step_name AS name, s.id AS sessionId FROM step_dispatches AS d JOIN sessions AS s ON s.dispatch_id = d.id WHERE d.run_id = ? ORDER BY d.rowid').all(runId);
  expect(cardOf(h.conn, runId).card.steps.map(({ name, sessionId }) => ({ name, sessionId }))).toEqual(stepSessions.map((row) => ({ ...row })));
  expect([runRow(h.conn, runId), h.created]).toEqual([{ state: 'completed', kind: 'thinking' }, []]);
  expect(mailTo(h.conn)).toEqual([]);
  const summary = h.outcome(runId);
  expect(summary.match(/reports\/build-profile\.md/g)).toHaveLength(1);
  expect(summary.match(/reports\/review-notes\.md/g)).toHaveLength(1);
  expect(summary).toMatch(new RegExp(`^Playbook "Probe" \\(run ${runId}\\) completed\\.[\\s\\S]*### critique\\nVerdict: approve_with_fixes\\nHolds up\\.\\n- \\[small\\] Cite the profile$`));

  const owned = runner.run({ slug: 'pb', objective: 'And now?', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, owned.runId));
  expect(cardOf(h.conn, owned.runId).card.state).toBe('completed');
  expect(h.outcome(owned.runId)).toContain(owned.runId);
});

test('pipeline.stop of a playbook run ends its step interrupted, removes its copy, settles its card as stopped without notifying Lead', async () => {
  const h = harness([playbook([step('think', 'agent'), step('after', 'agent')], { usesWorktree: true })], { think: [{ hang: true }] });
  const playbooks = h.start();
  const { adapters } = scriptedAdapters();
  const coordinator = new PipelineCoordinator({
    conn: h.conn, steps: adapters, mergeQueue: idleMergeQueue(), worktrees: {} as never, release: {} as never,
    settled: () => Promise.resolve(), snapshots: h.snapshots as never, playbooks, now: () => 1_000,
  });
  const { runId } = await coordinator.handlers['pipeline.runWorkflow']({ slug: 'pb', objective: 'Think', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(() => h.prompts.length === 1);

  await coordinator.handlers['pipeline.stop']({ target: 'run', runId, actor: 'owner' });

  expect(h.conn.prepare('SELECT step_name AS step, outcome, last_error AS error FROM step_dispatches WHERE run_id = ?').all(runId))
    .toEqual([{ step: 'think', outcome: 'interrupted', error: 'Stopped by the owner' }]);
  expect(cardOf(h.conn, runId).card).toMatchObject({ state: 'stopped', error: 'Stopped by the owner', steps: [{ status: 'stopped' }, { status: 'pending' }] });
  expect([runRow(h.conn, runId), h.removed]).toEqual([{ state: 'stopped', kind: 'thinking' }, [runId]]);
  h.quiet();
  await expect(coordinator.handlers['pipeline.stop']({ target: 'run', runId, actor: 'owner' })).rejects.toThrow('is no open playbook run');
});

test('after a crash, a playbook run is not taken for Lead\'s worker and resumes at its first step not yet succeeded', async () => {
  const h = harness([playbook([step('first', 'agent', { output: 'none' }), step('second', 'agent', { output: 'none' })])], {
    first: [{ say: 'One.' }], second: [{ hang: true }, { say: 'Two.' }],
  });
  const crashed = h.start();
  const { runId } = crashed.run({ slug: 'pb', objective: 'Twice', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(() => h.prompts.length === 2);

  // the engine dies with `second` running: restart reconciliation ends it interrupted, mailing no worker interruption to Lead
  reconcileAfterRestart(h.conn, 2_000);
  expect([mailTo(h.conn), JSON.parse((h.conn.prepare('SELECT pipeline_json AS plan FROM runs WHERE id = ?').get(runId) as { plan: string }).plan).slug])
    .toEqual([[], 'pb']);

  h.start().resume();
  await waitUntil(ended(h.conn, runId));
  expect(h.prompts.map((each) => each.step)).toEqual(['first', 'second', 'second']);
  expect(handoffIn(h.prompts[2]!.text)).toContain('### first\nOne.');
  expect(h.conn.prepare('SELECT step_name AS step, attempt, outcome FROM step_dispatches WHERE run_id = ? ORDER BY rowid').all(runId)).toEqual([
    { step: 'first', attempt: 1, outcome: 'succeeded' }, { step: 'second', attempt: 1, outcome: 'interrupted' }, { step: 'second', attempt: 2, outcome: 'succeeded' },
  ]);
  expect([cardOf(h.conn, runId).count, cardOf(h.conn, runId).card.state]).toEqual([1, 'completed']);
  expect(h.outcome(runId)).toContain(runId);
});

const dispatchesOf = (conn: SqlConnection, runId: string) =>
  conn.prepare('SELECT step_name AS step, outcome, summary FROM step_dispatches WHERE run_id = ? ORDER BY rowid').all(runId);
const openDispatches = (conn: SqlConnection, runId: string): number =>
  (conn.prepare('SELECT count(*) AS n FROM step_dispatches WHERE run_id = ? AND ended_at IS NULL').get(runId) as { n: number }).n;
const parked = (conn: SqlConnection, runId: string) => () => (runRow(conn, runId) as { state: string }).state === 'awaiting_gate';

test('a playbook parks at its human gate with nothing open and no Lead notification, survives a restart untouched, and on approval hands the owner\'s note to the step after it', async () => {
  const h = harness([playbook([step('investigate', 'agent', { output: 'none' }), gate('human_gate'), step('design', 'agent', { output: 'none' })], { usesWorktree: true })], {
    investigate: [{ say: 'Two options.' }], design: [{ say: 'Designed.' }],
  });
  const first = h.start();
  const { runId } = first.run({ slug: 'pb', objective: 'Pick', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(parked(h.conn, runId));
  await first.close();

  expect(openDispatches(h.conn, runId)).toBe(0);
  expect(cardOf(h.conn, runId).card).toMatchObject({ state: 'awaiting_gate', steps: [{ status: 'succeeded' }, { status: 'waiting' }, { status: 'pending' }] });
  expect(h.removed).toEqual([]);
  h.quiet();

  const second = h.start();
  second.resume();
  await Promise.resolve();
  expect([h.prompts.map((each) => each.step), runRow(h.conn, runId)]).toEqual([['investigate'], { state: 'awaiting_gate', kind: 'thinking' }]);
  h.quiet();

  await second.resolveGate(runId, true, '  Use option B  ');
  await waitUntil(ended(h.conn, runId));

  expect(h.prompts.map((each) => each.step)).toEqual(['investigate', 'design']);
  expect(handoffsOf(h.conn, runId)).toEqual([{ step: 'investigate', kind: 'plan', from: null }, { step: 'design', kind: 'gate_note', from: 'human_gate' }]);
  expect(handoffIn(h.prompts[1]!.text)).toContain('### human_gate\nApproved by the owner.\n\nOwner guidance:\nUse option B');
  expect(dispatchesOf(h.conn, runId).map((each) => (each as { step: string }).step)).toEqual(['investigate', 'human_gate', 'design']);
  expect(cardOf(h.conn, runId).card).toMatchObject({ state: 'completed', steps: [{ status: 'succeeded' }, { status: 'succeeded', gateNote: 'Use option B' }, { status: 'succeeded' }] });
  expect(h.removed).toEqual([runId]);
});

test('a gate settles once: a second or concurrent answer, a note over its bound and an answer to a run not parked are refused, and approving a final gate completes the run', async () => {
  const h = harness([playbook([step('think', 'agent', { output: 'none' }), gate('sign_off')])], { think: [{ say: 'Done.' }] });
  const runner = h.start();
  const { runId } = runner.run({ slug: 'pb', objective: 'Sign', sessionId: LEAD as never, initiatedBy: 'owner' });
  await expect(runner.resolveGate(runId, true)).rejects.toThrow('is not waiting at a gate');
  await waitUntil(parked(h.conn, runId));

  await expect(runner.resolveGate(runId, true, 'x'.repeat(4001))).rejects.toThrow('note must be at most 4000 characters');
  const answers = await Promise.allSettled([runner.resolveGate(runId, true), runner.resolveGate(runId, false)]);
  expect(answers.map((each) => each.status)).toEqual(['fulfilled', 'rejected']);
  await waitUntil(ended(h.conn, runId));

  expect(runRow(h.conn, runId)).toEqual({ state: 'completed', kind: 'thinking' });
  expect(dispatchesOf(h.conn, runId)).toEqual([
    { step: 'think', outcome: 'succeeded', summary: 'Done.' }, { step: 'sign_off', outcome: 'succeeded', summary: 'Approved by the owner.' },
  ]);
  await expect(runner.resolveGate(runId, true)).rejects.toThrow('is no open playbook run');
});

test('revise redoes the step before the gate handed its earlier output and the owner\'s feedback (all of it after several revisions, across a restart), then parks at the gate again', async () => {
  const h = harness([playbook([step('investigate', 'agent', { output: 'none' }), gate('human_gate'), step('design', 'agent', { output: 'none' })])], {
    investigate: [{ say: 'First take.' }, { say: 'Second take.' }, { say: 'Third take.' }], design: [{ say: 'Designed.' }],
  });
  const first = h.start();
  const { runId } = first.run({ slug: 'pb', objective: 'Pick', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(parked(h.conn, runId));

  await first.resolveGate(runId, false, '  Add the costs  ', true);
  // sent back atomically: unparked, the step on the card started over (its old session and records cleared) and the gate reset, the first output and the note kept as revised dispatches
  expect(runRow(h.conn, runId)).toEqual({ state: 'active', kind: 'thinking' });
  expect(cardOf(h.conn, runId).card).toMatchObject({ state: 'running', steps: [{ status: 'running', sessionId: null, artifacts: [] }, { status: 'pending', startedAt: null }, { status: 'pending' }] });
  await waitUntil(parked(h.conn, runId));
  await first.close();

  expect(dispatchesOf(h.conn, runId)).toEqual([
    { step: 'investigate', outcome: 'revised', summary: 'First take.' },
    { step: 'human_gate', outcome: 'revised', summary: 'The owner sent the step before this gate back with this feedback:\nAdd the costs' },
    { step: 'investigate', outcome: 'succeeded', summary: 'Second take.' },
  ]);
  expect(h.prompts[1]!.text).toMatch(/## Earlier attempts the owner sent back\n\n### investigate\nFirst take\.\n\n### human_gate\nThe owner sent the step before this gate back with this feedback:\nAdd the costs\n\n# Step/);
  expect(openDispatches(h.conn, runId)).toBe(0);
  expect(cardOf(h.conn, runId).card).toMatchObject({ state: 'awaiting_gate', steps: [{ status: 'succeeded' }, { status: 'waiting' }, { status: 'pending' }] });

  // after a restart the run is still parked, and a second revision is handed both earlier rounds
  const second = h.start();
  second.resume();
  await Promise.resolve();
  expect([h.prompts.length, runRow(h.conn, runId)]).toEqual([2, { state: 'awaiting_gate', kind: 'thinking' }]);
  await second.resolveGate(runId, false, 'Shorter', true);
  await waitUntil(parked(h.conn, runId));
  const third = h.prompts[2]!.text;
  expect(third).toMatch(/### investigate\nFirst take\.[\s\S]*Add the costs\n\n### investigate\nSecond take\.\n\n### human_gate\n[^\n]*\nShorter\n\n# Step/);

  await second.resolveGate(runId, true);
  await waitUntil(ended(h.conn, runId));
  // the steps after the gate are handed only the latest output, not the revisions
  expect(h.prompts[3]!.text).toContain('### investigate\nThird take.');
  expect(h.prompts[3]!.text).not.toMatch(/Earlier attempts|First take|Second take/);
  expect(runRow(h.conn, runId)).toEqual({ state: 'completed', kind: 'thinking' });
  // the first step's redos are handed the owner's note, not the plan, though nothing came before them
  expect(handoffsOf(h.conn, runId)).toEqual([
    { step: 'investigate', kind: 'plan', from: null }, { step: 'investigate', kind: 'gate_note', from: null },
    { step: 'investigate', kind: 'gate_note', from: null }, { step: 'design', kind: 'gate_note', from: 'human_gate' },
  ]);
});

const PAIR = '00000000-0000-4000-8000-0000000000dd';
/** A chat with its own workspace folder under the project's. */
function pairedChat(h: ReturnType<typeof harness>): string {
  const folder = join(h.dir, 'workspace');
  mkdirSync(folder);
  h.conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, 'Chat', 'claude', 0, 'open', 1, 1)").run(PAIR);
  h.conn.prepare('INSERT INTO worktree_sessions (session_id, created_at) VALUES (?, 1)').run(PAIR);
  h.conn.prepare("INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at) VALUES (?, 'build', ?, 'pair/x', 'abc', 'ready', 1)").run(`pair-${PAIR}`, folder);
  return folder;
}

/** Delivers outcomes as the engine does, listing each chat woken and with what. */
function wakesOf(h: ReturnType<typeof harness>): { sessionId: string; prompt: string }[] {
  const dispatcher = new EventDispatcher(h.conn, h.blobs, new Map(listeners(h.conn, h.blobs)).set('conversation', conversationListener(h.conn)));
  const woken: { sessionId: string; prompt: string }[] = [];
  const wakes = new WakeScheduler(h.conn, {
    busy: () => false,
    deliver: (sessionId, prompt, mailIds) => {
      woken.push({ sessionId, prompt });
      h.conn.prepare('UPDATE agent_mail SET read_at = 1 WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(mailIds));
      return Promise.resolve('delivered');
    },
  }, h.blobs);
  cleanups.push(async () => { await dispatcher.drain(); wakes.close(); });
  dispatcher.start();
  return woken;
}

test('a run works in the folder of the chat that started it, and its completion or failure wakes that chat instead of Lead', async () => {
  const h = harness([playbook([step('think', 'agent', { output: 'none' })])], { think: [{ say: 'Found it.' }, { error: 'Boom' }, { say: 'For Lead.' }] });
  const folder = pairedChat(h);
  const woken = wakesOf(h);
  const runner = h.start();
  const run = async (sessionId: string): Promise<void> => {
    const { runId } = runner.run({ slug: 'pb', objective: 'Look', sessionId: sessionId as never, initiatedBy: 'lead' });
    await waitUntil(ended(h.conn, runId));
  };

  await run(PAIR);
  await waitUntil(() => woken.length === 1);
  await run(PAIR);
  await waitUntil(() => woken.length === 2);
  await run(LEAD);
  await waitUntil(() => woken.length === 3);

  expect(h.cwds).toEqual([folder, folder, h.dir]);
  expect(woken.map((each) => each.sessionId)).toEqual([PAIR, PAIR, LEAD]);
  expect(woken[0]!.prompt).toMatch(/\[report from Relay\] Playbook "Probe" \(run [^)]+\) completed\.[\s\S]*Found it\./);
  expect(woken[1]!.prompt).toMatch(/\[report from Relay\] Playbook "Probe" \(run [^)]+\) failed/);
});

const loseWorkspace = {
  discarded: (h: ReturnType<typeof harness>) => { h.conn.prepare('UPDATE worktree_sessions SET discarded_at = 2').run(); },
  'removed from disk': (_h: ReturnType<typeof harness>, folder: string) => { rmSync(folder, { recursive: true }); },
};
// A discarded chat is read-only, so Lead hears the reason; one that only lost its folder still hears it itself.
test.each([['discarded', LEAD], ['removed from disk', PAIR]] as const)('a run whose chat workspace is %s fails with the reason and never runs in the repository', async (how, hears) => {
  const h = harness([playbook([step('think', 'agent')])], {});
  loseWorkspace[how](h, pairedChat(h));
  const woken = wakesOf(h);

  const { runId } = h.start().run({ slug: 'pb', objective: 'Look', sessionId: PAIR as never, initiatedBy: 'lead' });
  await waitUntil(ended(h.conn, runId));
  await waitUntil(() => woken.length === 1);

  expect(runRow(h.conn, runId)).toMatchObject({ state: 'failed' });
  expect([h.cwds, h.prompts]).toEqual([[], []]);
  expect(woken).toEqual([{ sessionId: hears, prompt: expect.stringContaining('workspace this workflow was started in was discarded or removed') }]);
  expect(h.conn.prepare('SELECT DISTINCT recipient_session_id AS chat FROM agent_mail').all()).toEqual([{ chat: hears }]);
});

test('a run whose chat was handed off to review wakes Lead with its findings, never the read-only chat', async () => {
  const h = harness([playbook([step('think', 'agent', { output: 'none' })])], { think: [{ say: 'Found it.' }] });
  pairedChat(h);
  h.conn.prepare('UPDATE worktree_sessions SET handed_off_at = 2').run();
  const woken = wakesOf(h);

  const { runId } = h.start().run({ slug: 'pb', objective: 'Look', sessionId: PAIR as never, initiatedBy: 'lead' });
  await waitUntil(ended(h.conn, runId));
  await waitUntil(() => woken.length === 1);

  expect(woken).toEqual([{ sessionId: LEAD, prompt: expect.stringContaining('Found it.') }]);
  expect(h.conn.prepare('SELECT DISTINCT recipient_session_id AS chat FROM agent_mail').all()).toEqual([{ chat: LEAD }]);
});
