import { parseSurfaceDetails, type ResolvedMcpServer, type Subscription, type TriggerId, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, type SqlConnection } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { externalMcp, type ExternalMcp } from '../../src/acp/external-mcp';
import { mockRunner, toolTokenOf } from '../_helpers/acp';
import { WakeScheduler } from '../../src/acp/wakes';
import { EventDispatcher } from '../../src/events/dispatcher';
import { listeners } from '../../src/events/listeners';
import { subscription } from '../_helpers/routing';
import { composeTools } from '../../src/tools/actions';
import { keepRecord } from '../../src/tools/records';
import { ToolServer } from '../../src/tools/server';
import { verdictTool } from '../../src/tools/verdict';
import { inboxSource } from '../../src/views/inbox';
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

test('a playbook step starts with every external MCP server enabled for playbooks: those scoped to Lead and playbooks beside those for all agents', async () => {
  const resolve = (ids: readonly string[]): Promise<ResolvedMcpServer[]> =>
    Promise.resolve(ids.map((id) => ({ transport: 'stdio', id, slug: id, command: `${id}-mcp`, args: [], env: [] })));
  const enabled = [{ id: 'lead-only', slug: 'lead-only', scope: 'lead_and_playbooks' as const }, { id: 'everyone', slug: 'everyone', scope: 'all_agents' as const }];
  const h = harness([playbook([step('investigate', 'agent')])], { investigate: [{ say: 'Done.' }] }, { externalMcp: externalMcp({ enabled: () => enabled, resolve }) });
  const { runId } = h.start().run({ slug: 'pb', objective: 'Look', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(ended(h.conn, runId));
  expect(h.mcpServers.map((servers) => servers.map(({ name }) => name))).toEqual([['relay-worker', 'lead-only', 'everyone']]);
});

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

test('each step is handed at most 24 KB of what the steps before left: the newest prose whole, the oldest cut, every heading kept', async () => {
  const names = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 'last'];
  const h = harness([playbook(names.map((name) => step(name, 'agent', { output: 'none' })))],
    Object.fromEntries(names.map((name, i) => [name, [{ say: String.fromCharCode(97 + i).repeat(6_000) }]])));
  const { runId } = h.start().run({ slug: 'pb', objective: 'Big', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, runId));

  const handoff = handoffIn(h.prompts.at(-1)!.text);
  expect(Buffer.byteLength(handoff)).toBeLessThanOrEqual(24 * 1024);
  // each step's output is kept to 4000 bytes; the newest are handed on whole, the oldest only as far as there is room, in step order
  expect(handoff.endsWith(`### s7\n${'g'.repeat(3_997)}…`)).toBe(true);
  expect(handoff).toContain(`### s6\n${'f'.repeat(3_997)}…\n\n### s7`);
  expect(handoff).toMatch(/### s1\n(a+…\n\n)?### s2/);
  expect([...handoff.matchAll(/^### (s\d)$/gm)].map((each) => each[1])).toEqual(names.slice(0, 7));
  expect(Buffer.byteLength(handoff)).toBeGreaterThan(24 * 1024 - 100);
});

test('a long playbook keeps every record path and both gate notes in its handoff, however much the steps said', async () => {
  const prose = ['ideas', 'critique', 'more', 'write', 'extra'];
  const h = harness([playbook([step('research', 'agent'), gate('gate_one'), ...prose.slice(0, 3).map((name) => step(name, 'agent', { output: 'none' })),
    gate('gate_two'), ...prose.slice(3).map((name) => step(name, 'agent', { output: 'none' })), step('last', 'agent', { output: 'none' })])], {
    research: [{ say: 'r'.repeat(6_000), report: 'Research' }], last: [{ say: 'Done.' }],
    ...Object.fromEntries(prose.map((name) => [name, [{ say: name[0]!.repeat(6_000) }]])),
  });
  const runner = h.start();
  const { runId } = runner.run({ slug: 'pb', objective: 'Ideas', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(parked(h.conn, runId));
  await runner.resolveGate(runId, true, `First: ${'1'.repeat(3_000)}`);
  await waitUntil(parked(h.conn, runId));
  await runner.resolveGate(runId, true, `Second: ${'2'.repeat(3_000)}`);
  await waitUntil(ended(h.conn, runId));

  expect(h.outcome(runId)).toContain('reports/research.md');
  // the steps before `last` left over 30 KB: more than fits
  const handoff = handoffIn(h.prompts.at(-1)!.text);
  expect(Buffer.byteLength(handoff)).toBeLessThanOrEqual(24 * 1024);
  expect(handoff).toMatch(/### research\nKept report "Research": reports\/research\.md\n/);
  expect(handoff).toContain(`Owner guidance:\nFirst: ${'1'.repeat(3_000)}`);
  expect(handoff).toContain(`Owner guidance:\nSecond: ${'2'.repeat(3_000)}`);
  expect([...handoff.matchAll(/^### (\w+)$/gm)].map((each) => each[1])).toEqual(['research', 'gate_one', ...prose.slice(0, 3), 'gate_two', ...prose.slice(3)]);
});

test.each([
  { output: 'design' as const, turn: { report: 'Design notes', say: 'Here is the idea.' }, why: 'The step saved no design (artifact save_design)' },
  { output: 'report' as const, turn: {}, why: 'The step kept no report and said nothing to keep as one' },
  { output: 'verdict' as const, turn: { say: 'Looks fine.' }, why: 'The reviewer gave no verdict. Its last words: Looks fine.' },
])('a step that leaves no $output fails the run, with why on its card, and its copy is removed', async ({ output, turn, why }) => {
  const h = harness([playbook([step('work', 'agent', { output: 'none' }), step('check', output === 'verdict' ? 'review' : 'agent', { output })], { usesWorktree: true })], {
    work: [{ say: 'Done.' }], [output === 'verdict' ? 'review' : 'check']: [turn],
  });
  const { runId } = h.start().run({ slug: 'pb', objective: 'Try', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, runId));

  const card = cardOf(h.conn, runId).card;
  expect(parseSurfaceDetails(card.error!)).toMatchObject({ sentence: 'Probe stopped on Check', details: expect.stringContaining(why) });
  expect(card).toMatchObject({ state: 'failed', steps: [{ status: 'succeeded' }, { status: 'failed' }] });
  expect([runRow(h.conn, runId), h.created, h.removed]).toEqual([{ state: 'failed', kind: 'thinking' }, [runId], [runId]]);
  const summary = h.outcome(runId, 'failed');
  expect(summary).toContain('Probe stopped on Check');
  if (output === 'design') expect(summary.match(/reports\/design-notes\.md/g)).toHaveLength(1);
});

test('a design step that saves and Visual-QA-checks its mock-up again and again keeps each record once, screenshots included', async () => {
  const h = harness([playbook([step('design', 'agent', { output: 'design' })])], { design: [{ qa: 3, say: 'Clean at both sizes.' }] });
  const { runId } = h.start().run({ slug: 'pb', objective: 'Mock it', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, runId));

  const kept = [
    { type: 'design', title: 'Mock', path: 'designs/mock.html' },
    { type: 'screenshot', title: 'Mock desktop', path: 'qa/mock-desktop.png' },
    { type: 'screenshot', title: 'Mock mobile', path: 'qa/mock-mobile.png' },
  ];
  expect(cardOf(h.conn, runId).card).toMatchObject({ state: 'completed', steps: [{ status: 'succeeded', artifacts: kept }] });
  expect(h.conn.prepare('SELECT summary FROM step_dispatches WHERE run_id = ?').get(runId)).toEqual({
    summary: `${kept.map(({ type, title, path }) => `Kept ${type} "${title}": ${path}`).join('\n')}\nClean at both sizes.`,
  });
});

test('only a thinking workflow of agent, review, command and gate steps runs as a playbook, from an open chat', () => {
  const gated = playbook([step('think', 'agent'), { ...step('land', 'agent'), step_type: 'merge', role: null, adapter: 'merge-queue', models: [] }]);
  const h = harness([{ ...workflow('feature'), id: 'wf-feature' }, { ...gated, slug: 'gated' }, playbook([step('think', 'agent')])], {});
  const runner = h.start();
  const run = (slug: string, sessionId = LEAD) => () => runner.run({ slug, objective: 'Go', sessionId: sessionId as never, initiatedBy: 'owner' });
  expect(run('feature')).toThrow('Workflow "feature" is a delivery workflow: only a thinking workflow runs as a playbook');
  expect(run('gated')).toThrow('Workflow "gated" has a merge step (land): a playbook runs only agent, review, command and gate steps');
  expect(run('nope')).toThrow('This project has no workflow "nope"');
  expect(run('pb', '00000000-0000-4000-8000-0000000000aa')).toThrow('No open chat');
  expect(h.conn.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 });
});

test('a one-off model runs every enabled model step of that run alone, unconfigured ones included, normalizing effort default, and never writes the saved workflow', async () => {
  const saved = playbook([step('think', 'agent', { output: 'none' }), step('blank', 'agent', { output: 'none', models: [] }), step('off', 'agent', { enabled: false })]);
  const h = harness([saved], { think: [{ say: 'One.' }], blank: [{ say: 'Two.' }] });
  const runner = h.start();
  const routes = (runId: string): unknown => h.conn.prepare('SELECT step_name AS step, runner_kind AS runner, model_id AS model, effort FROM step_dispatches WHERE run_id = ? ORDER BY created_at, step_name').all(runId);

  const { runId } = runner.run({ slug: 'pb', objective: 'Go', sessionId: LEAD as never, initiatedBy: 'lead', model: { ...GPT, effort: 'default' } });
  await waitUntil(ended(h.conn, runId));
  const plan = JSON.parse((h.conn.prepare('SELECT pipeline_json AS plan FROM runs WHERE id = ?').get(runId) as { plan: string }).plan) as Workflow;
  expect(plan.steps.map((each) => each.models)).toEqual([[GPT], [GPT], [OPUS]]);
  expect(routes(runId)).toEqual([{ step: 'blank', ...GPT, effort: null }, { step: 'think', ...GPT, effort: null }]);
  expect([runRow(h.conn, runId), saved.steps.map((each) => each.models)]).toEqual([{ state: 'completed', kind: 'thinking' }, [[OPUS], [], [OPUS]]]);
});

test('a saved route is untouched by an earlier one-off model', async () => {
  const saved = playbook([step('think', 'agent', { output: 'none' })]);
  const h = harness([saved], { think: [{ say: 'One.' }, { say: 'Two.' }] });
  const runner = h.start();
  const route = (runId: string): unknown => h.conn.prepare('SELECT runner_kind AS runner, model_id AS model, effort FROM step_dispatches WHERE run_id = ?').get(runId);
  const first = runner.run({ slug: 'pb', objective: 'Go', sessionId: LEAD as never, initiatedBy: 'lead', model: { ...GPT, effort: 'high' } }).runId;
  await waitUntil(ended(h.conn, first));
  const second = runner.run({ slug: 'pb', objective: 'Go', sessionId: LEAD as never, initiatedBy: 'lead' }).runId;
  await waitUntil(ended(h.conn, second));

  expect([route(first), route(second)]).toEqual([{ ...GPT, effort: 'high' }, { ...OPUS, effort: null }]);
});

test.each([
  { why: 'Unknown subscription "bogus"', model: { runner: 'bogus', model: 'gpt-5' }, host: {} },
  { why: 'codex/nope cannot run now (unconfigured)', model: { runner: 'codex', model: 'nope' }, host: {} },
  { why: 'codex/gpt-5 cannot run now (signed_out)', model: GPT, host: { subscriptions: [subscription('claude', 0), { ...subscription('codex', 0), auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] } }] } },
  { why: 'codex/gpt-5 cannot run now (unavailable)', model: GPT, host: { catalog: [{ ...OPUS, available: true }, { ...GPT, available: false }] } },
  { why: 'codex/gpt-5 cannot run now (over_quota)', model: GPT, host: { subscriptions: [subscription('claude', 0), subscription('codex', 100)] } },
  {
    why: 'codex offers effort low, high, not max', model: { ...GPT, effort: 'max' },
    host: { subscriptions: [subscription('claude', 0), { ...subscription('codex', 0), options: [{ id: 'effort', category: 'thought_level', label: 'Effort', current: null, values: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] }] }] },
  },
])('a one-off model that cannot run starts nothing: $why', ({ why, model, host }) => {
  const h = harness([playbook([step('think', 'agent')])], {}, host as never);
  expect(() => h.start().run({ slug: 'pb', objective: 'Go', sessionId: LEAD as never, initiatedBy: 'lead', model: model as never })).toThrow(why);
  expect(h.conn.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 });
});

test('a triggered run is stamped with its trigger as it is added, and posts its card in the primary chat even when another chat is newer', async () => {
  const NEWER = '00000000-0000-4000-8000-0000000000bb';
  const TRIGGER = '00000000-0000-4000-8000-0000000000cc' as TriggerId;
  const h = harness([playbook([step('first', 'agent', { output: 'none' })])], { first: [{ say: 'One.' }] });
  h.conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, 'Chat', 'claude', 0, 'open', 1, 5)").run(NEWER);
  h.conn.prepare("INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, created_at, updated_at) VALUES (?, 'pb', 'Fired', 'release_shipped', 1, 1)").run(TRIGGER);

  const stampedInside: unknown[] = [];
  const { runId } = h.start().runTriggered({
    slug: 'pb', objective: 'Fired', triggerId: TRIGGER,
    onInserted: (id) => stampedInside.push(h.conn.prepare('SELECT trigger_id AS triggerId FROM runs WHERE id = ?').get(id)),
  });
  await waitUntil(ended(h.conn, runId));

  expect(h.outcome(runId)).toContain('One.');
  expect(stampedInside).toEqual([{ triggerId: TRIGGER }]);
  expect(h.conn.prepare('SELECT lead_session_id AS id, trigger_id AS triggerId FROM runs WHERE id = ?').get(runId)).toEqual({ id: LEAD, triggerId: TRIGGER });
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

test('deleting a non-primary chat while a step is in flight still completes the run without a foreign-key error', async () => {
  const OTHER = '00000000-0000-4000-8000-0000000000aa';
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = harness([playbook([step('first', 'agent', { output: 'none' }), step('second', 'agent', { output: 'none' })])], {
    first: [{ wait: gate, say: 'One.' }], second: [{ say: 'Two.' }],
  });
  h.conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, 'Chat', 'claude', 0, 'open', 1, 1)").run(OTHER);

  const { runId } = h.start().run({ slug: 'pb', objective: 'Vanish', sessionId: OTHER as never, initiatedBy: 'lead' });
  await waitUntil(() => h.prompts.length === 1);
  h.conn.prepare('DELETE FROM sessions WHERE id = ?').run(OTHER);
  release();
  await waitUntil(ended(h.conn, runId));

  expect(runRow(h.conn, runId)).toEqual({ state: 'completed', kind: 'thinking' });
  expect(h.outcome(runId)).toContain('Two.');
});

test('stopping an undriven usesWorktree playbook removes its copy, and crash resume reconciles a step finished before its card updated', async () => {
  const h = harness([playbook([step('first', 'agent', { output: 'none' }), step('second', 'agent', { output: 'none' })], { usesWorktree: true })], {
    first: [{ hang: true }, { hang: true }], second: [{ say: 'Two.' }],
  });

  // 1. Undriven stop (e.g. after a crash before resume()) removes the run's worktree.
  const crashed = h.start();
  const stopped = crashed.run({ slug: 'pb', objective: 'Stop me', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(() => h.prompts.length === 1);
  await h.start().stop(stopped.runId, 'owner');
  expect([runRow(h.conn, stopped.runId), h.removed]).toEqual([{ state: 'stopped', kind: 'thinking' }, [stopped.runId]]);

  // 2. Crash after finishDispatch() succeeded but before mark('first', 'succeeded') ran: resume() marks `first` succeeded instead of leaving it running -> failed.
  const resumed = crashed.run({ slug: 'pb', objective: 'Reconcile', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(() => h.prompts.length === 2);
  h.conn.prepare("UPDATE step_dispatches SET outcome = 'succeeded', summary = 'One.', ended_at = 2000 WHERE run_id = ? AND step_name = 'first'").run(resumed.runId);
  h.start().resume();
  await waitUntil(ended(h.conn, resumed.runId));

  expect(cardOf(h.conn, resumed.runId).card).toMatchObject({
    state: 'completed', error: null,
    steps: [{ name: 'first', status: 'succeeded' }, { name: 'second', status: 'succeeded' }],
  });
});

test('a card shows an adapter step (command) as leaving no output, not a report', () => {
  const check: WorkflowStep = { ...step('check', 'agent'), step_type: 'command', role: null, adapter: 'project-check', models: [] };
  const h = harness([playbook([step('think', 'agent'), check, step('judge', 'review')])], {});
  const { runId } = h.start().run({ slug: 'pb', objective: 'Look', sessionId: LEAD as never, initiatedBy: 'owner' });
  expect(cardOf(h.conn, runId).card.steps.map((each) => [each.name, (each as { output?: string }).output])).toEqual([['think', 'report'], ['check', 'none'], ['judge', 'verdict']]);
});

test('draining a usesWorktree playbook mid-step keeps its copy, which only the resumed run\'s completion removes', async () => {
  const h = harness([playbook([step('first', 'agent', { output: 'none' })], { usesWorktree: true })], { first: [{ hang: true }, { say: 'One.' }] });
  const drained = h.start();
  const { runId } = drained.run({ slug: 'pb', objective: 'Keep', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(() => h.prompts.length === 1);

  await drained.close();
  expect([runRow(h.conn, runId), h.removed]).toEqual([{ state: 'active', kind: 'thinking' }, []]);

  h.start().resume();
  await waitUntil(ended(h.conn, runId));
  expect([runRow(h.conn, runId), h.removed]).toEqual([{ state: 'completed', kind: 'thinking' }, [runId]]);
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

test('an answer meant for another gate or revision is refused and leaves the run parked, while one for the gate it waits at settles it', async () => {
  const h = harness([playbook([step('think', 'agent', { output: 'none' }), gate('gate_1'), gate('gate_2')])], { think: [{ say: 'One.' }, { say: 'Two.' }] });
  const runner = h.start();
  const { runId } = runner.run({ slug: 'pb', objective: 'Sign', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(parked(h.conn, runId));
  const at = (gateStep: string, revision: number) => runner.resolveGate(runId, true, undefined, false, 'owner', { gateStep, revision });

  await expect(at('gate_2', 0)).rejects.toThrow('no longer waiting at gate_2 (revision 0)');
  await expect(at('gate_1', 1)).rejects.toThrow('no longer waiting at gate_1 (revision 1)');
  expect(runRow(h.conn, runId)).toEqual({ state: 'awaiting_gate', kind: 'thinking' });

  await at('gate_1', 0);
  await waitUntil(() => cardOf(h.conn, runId).card.steps[2]?.status === 'waiting');
  await expect(at('gate_1', 0)).rejects.toThrow('no longer waiting at gate_1 (revision 0)'); // the card for gate_1 cannot settle gate_2

  await runner.resolveGate(runId, false, 'Redo', true, 'owner', { gateStep: 'gate_2', revision: 0 });
  await waitUntil(() => cardOf(h.conn, runId).card.steps[1]?.status === 'waiting'); // the step is redone, then gate_1 is reached again
  await expect(at('gate_2', 0)).rejects.toThrow('no longer waiting at gate_2 (revision 0)'); // nor revision 0 settle revision 1
  await expect(at('gate_1', 1)).resolves.toBeUndefined();
});

test('revise sends the step before the gate back: refused with an approval, a blank note or no step before the gate, and a refusal leaves the run parked', async () => {
  const h = harness([playbook([step('think', 'agent', { output: 'none' }), gate('sign_off')]), playbook([gate('first_gate')], { id: 'wf-bare', slug: 'bare' })], { think: [{ say: 'Done.' }] });
  const runner = h.start();
  const { runId } = runner.run({ slug: 'pb', objective: 'Sign', sessionId: LEAD as never, initiatedBy: 'owner' });
  const bare = runner.run({ slug: 'bare', objective: 'Nothing before', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(() => parked(h.conn, runId)() && parked(h.conn, bare.runId)());

  await expect(runner.resolveGate(runId, true, 'Redo', true)).rejects.toThrow('cannot also approve');
  await expect(runner.resolveGate(runId, false, '  ', true)).rejects.toThrow('revise needs a note');
  await expect(runner.resolveGate(runId, false, undefined, true)).rejects.toThrow('revise needs a note');
  await expect(runner.resolveGate(bare.runId, false, 'Redo', true)).rejects.toThrow('has no step before it to send back');
  expect([runRow(h.conn, runId), runRow(h.conn, bare.runId), dispatchesOf(h.conn, runId), h.prompts.length]).toEqual([
    { state: 'awaiting_gate', kind: 'thinking' }, { state: 'awaiting_gate', kind: 'thinking' }, [{ step: 'think', outcome: 'succeeded', summary: 'Done.' }], 1,
  ]);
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

test('revising past an already approved gate sends that gate back too: its approval no longer counts as done, and the redo parks at it first', async () => {
  const h = harness([playbook([step('investigate', 'agent', { output: 'none' }), gate('first_gate'), gate('second_gate')])], {
    investigate: [{ say: 'First take.' }, { say: 'Second take.' }],
  });
  const runner = h.start();
  const { runId } = runner.run({ slug: 'pb', objective: 'Pick', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(parked(h.conn, runId));
  await runner.resolveGate(runId, true, 'Looks fine');
  await waitUntil(() => cardOf(h.conn, runId).card.steps[2]!.status === 'waiting');

  await runner.resolveGate(runId, false, 'Add the costs', true);
  await waitUntil(parked(h.conn, runId));

  expect(dispatchesOf(h.conn, runId)).toEqual([
    { step: 'investigate', outcome: 'revised', summary: 'First take.' },
    { step: 'first_gate', outcome: 'revised', summary: 'Approved by the owner.\n\nOwner guidance:\nLooks fine' },
    { step: 'second_gate', outcome: 'revised', summary: 'The owner sent the step before this gate back with this feedback:\nAdd the costs' },
    { step: 'investigate', outcome: 'succeeded', summary: 'Second take.' },
  ]);
  expect(cardOf(h.conn, runId).card).toMatchObject({ state: 'awaiting_gate', steps: [{ status: 'succeeded' }, { status: 'waiting' }, { status: 'pending' }] });
  expect(cardOf(h.conn, runId).card.steps[1]).not.toHaveProperty('gateNote');
});

test('a run parked at its gate stops cleanly on a refusal or a stop: the gate step stops, its copy goes, and Lead stays quiet', async () => {
  const h = harness([playbook([gate('human_gate'), step('after', 'agent')], { usesWorktree: true })], {});
  const runner = h.start();
  const refused = runner.run({ slug: 'pb', objective: 'No', sessionId: LEAD as never, initiatedBy: 'lead' });
  const stopped = runner.run({ slug: 'pb', objective: 'Stop', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(() => parked(h.conn, refused.runId)() && parked(h.conn, stopped.runId)());

  await runner.resolveGate(refused.runId, false, 'Not needed');
  await runner.stop(stopped.runId, 'owner');

  expect(cardOf(h.conn, refused.runId).card).toMatchObject({ state: 'stopped', error: 'Stopped at human_gate: Not needed', steps: [{ status: 'stopped' }, { status: 'pending' }] });
  expect(cardOf(h.conn, stopped.runId).card).toMatchObject({ state: 'stopped', error: 'Stopped by the owner', steps: [{ status: 'stopped' }, { status: 'pending' }] });
  expect([h.removed, h.prompts]).toEqual([[refused.runId, stopped.runId], []]);
  h.quiet();
});

test('a gate approved the moment the run parks, before its driver has unwound, still drives the run on to the end', async () => {
  const h = harness([playbook([gate('human_gate'), step('after', 'agent', { output: 'none' })])], { after: [{ say: 'After.' }] });
  const runner = h.start();
  const answered: Promise<void>[] = [];
  const unsubscribe = h.conn.onChange(({ table, entityId }) => {
    if (table !== 'runs' || !parked(h.conn, String(entityId))()) return;
    unsubscribe();
    answered.push(runner.resolveGate(String(entityId), true));
  });
  const { runId } = runner.run({ slug: 'pb', objective: 'Now', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(() => answered.length === 1);
  await answered[0];
  await waitUntil(ended(h.conn, runId));

  expect([runRow(h.conn, runId), h.prompts.map((each) => each.step)]).toEqual([{ state: 'completed', kind: 'thinking' }, ['after']]);
});

test('a triggered run with no open Lead chat still parks at its gate and queues its failure for Primary Lead', async () => {
  const h = harness([playbook([step('draft', 'agent'), gate('human_gate'), step('check', 'agent', { output: 'report' })])], {
    draft: [{ report: 'Progress', design: true }], check: [{}],
  }, { noLead: true });
  const TRIGGER = '00000000-0000-4000-8000-0000000000cc' as TriggerId;
  h.conn.prepare("INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, created_at, updated_at) VALUES (?, 'pb', 'Fired', 'release_shipped', 1, 1)").run(TRIGGER);
  const runner = h.start();

  const { runId } = runner.runTriggered({ slug: 'pb', objective: 'Fired', triggerId: TRIGGER, onInserted: () => undefined });
  await waitUntil(parked(h.conn, runId));
  await runner.resolveGate(runId, true);
  await waitUntil(ended(h.conn, runId));

  expect(runRow(h.conn, runId)).toEqual({ state: 'failed', kind: 'thinking' });
  const summary = h.outcome(runId, 'failed');
  expect(summary).toContain('Probe stopped on Check');
  expect(summary).toContain('reports/progress.md');
  expect(summary).toContain('designs/mock.html');
});

test('a card update that throws as a step session opens still stops its runner', async () => {
  const h = harness([playbook([step('think', 'agent')])], {});
  h.conn.db.exec(`CREATE TRIGGER card_fails BEFORE UPDATE ON items WHEN NEW.payload_json LIKE '%sessionId\\":\\"%' AND NEW.payload_json LIKE '%status\\":\\"running%'
    BEGIN SELECT RAISE(ABORT, 'card failed'); END`);
  const { runId } = h.start().run({ slug: 'pb', objective: 'Think', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, runId));

  expect(h.conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(parseSurfaceDetails(cardOf(h.conn, runId).card.error!)).toMatchObject({ sentence: 'Probe stopped on Think', details: expect.stringContaining('card failed') });
});

// ---- side-by-side models on one step ----

/** The models a side-by-side step lists, and the three-wide design step that hands its round to a Red Team step. */
const THIRD = { runner: 'claude', model: 'sonnet' } as const;
const wide = (width: 2 | 3, extra: Partial<WorkflowStep> = {}): WorkflowStep => step('design', 'agent', { models: [OPUS, GPT, THIRD].slice(0, width), parallelModels: width, ...extra });
const wideHost = { catalog: [OPUS, GPT, THIRD].map((slot) => ({ ...slot, available: true })) };
const lanesOf = (conn: SqlConnection, runId: string) => conn.prepare(
  `SELECT json_extract(config_json, '$.lane') AS lane, runner_kind AS runner, model_id AS model, outcome FROM step_dispatches WHERE run_id = ? AND step_name = 'design' ORDER BY rowid`).all(runId);

test('a three-model design step runs its models at once and hands a model-labeled section for each, with its own report link, to the next step; sent back, the redo tells whose earlier answer is whose', async () => {
  const h = harness([playbook([wide(3), gate('human_gate'), step('redteam', 'agent', { output: 'none' })])], {
    design: [{ say: 'Old A.' }, { say: 'Old B.' }, { say: 'Old C.' }, { report: 'Plan A', say: 'A.' }, { report: 'Plan B', say: 'B.' }, { report: 'Plan C', say: 'C.' }], redteam: [{ say: 'Ok.' }],
  }, wideHost);
  const playbooks = h.start();
  const { runId } = playbooks.run({ slug: 'pb', objective: 'Design', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(parked(h.conn, runId));
  await playbooks.resolveGate(runId, false, 'Go deeper', true);
  await waitUntil(parked(h.conn, runId));
  expect(h.prompts[3]!.text).toMatch(/### design \(claude\/opus\)\nKept report [^\n]+\nOld A\.\n\n### design \(codex\/gpt-5\)\nKept report [^\n]+\nOld B\.\n\n### design \(claude\/sonnet\)\nKept report [^\n]+\nOld C\.\n\n### human_gate\n/);
  await playbooks.resolveGate(runId, true);
  await waitUntil(ended(h.conn, runId));

  expect(lanesOf(h.conn, runId).slice(3)).toEqual([0, 1, 2].map((lane) => ({ lane, runner: [OPUS, GPT, THIRD][lane]!.runner, model: [OPUS, GPT, THIRD][lane]!.model, outcome: 'succeeded' })));
  const handoff = handoffIn(h.prompts.find((each) => each.step === 'redteam')!.text);
  const headings = handoff.split('\n').filter((line) => line.startsWith('### '));
  expect(headings).toEqual(['### design (claude/opus)', '### design (codex/gpt-5)', '### design (claude/sonnet)', '### human_gate']);
  expect(handoff.match(/Kept report "Plan [ABC]": \S+\.md/g)).toHaveLength(3);
  expect(new Set(h.conn.prepare("SELECT DISTINCT json_extract(config_json, '$.round') AS round FROM step_dispatches WHERE step_name = 'design'").all()).size).toBe(2);
  expect(cardOf(h.conn, runId).card.steps[0]).toMatchObject({ status: 'succeeded' });
  // The card lists every lane of the step's latest round with its own session, as the chat card reads them.
  const lanes = cardOf(h.conn, runId).card.steps[0]!.lanes!;
  expect(lanes.map(({ lane, state, runner, model }) => ({ lane, state, runner, model }))).toEqual([0, 1, 2].map((lane) => ({ lane, state: 'succeeded', runner: [OPUS, GPT, THIRD][lane]!.runner, model: [OPUS, GPT, THIRD][lane]!.model })));
  expect(lanes.every((each) => typeof each.sessionId === 'string')).toBe(true);
  expect(cardOf(h.conn, runId).card.steps[2]!.lanes).toBeUndefined();
});

test('parallel failures keep each model’s output in details and only the step title in Inbox', async () => {
  const h = harness([playbook([wide(2, { step_name: 'design_review' })])], {
    design_review: [{ error: 'Provider A\n\nTechnical details:\n/private/a' }, { error: 'Provider B\n/private/b' }],
  }, wideHost);
  const { runId } = h.start().run({ slug: 'pb', objective: 'Design', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, runId));
  const { sentence, details } = parseSurfaceDetails(cardOf(h.conn, runId).card.error!);
  expect(sentence).toBe('Probe stopped on Design review');
  expect(details).toContain('Opus (Claude)');
  expect(details).toContain('GPT-5 (Codex)');
  expect(details).toContain('/private/a');
  expect(details).toContain('/private/b');
  const item = inboxSource(h.conn, () => 1000).load().items.find(each => each.runId === runId);
  expect(item?.subtitle).toBe('Failed: Probe stopped on Design review');
});

test('one model timing out lets the step carry on with the others and names it; when every model fails, one single-model retry runs, up to the step cap', async () => {
  const partial = harness([playbook([wide(2), step('redteam', 'agent', { output: 'none' })])], {
    design: [{ say: 'Fine.' }, { hang: true }], redteam: [{ say: 'Ok.' }],
  }, wideHost);
  const playbooks = partial.start();
  const first = playbooks.run({ slug: 'pb', objective: 'Design', sessionId: LEAD as never, initiatedBy: 'lead' }).runId;
  // Only the hung lane is left unanswered once the other has succeeded.
  await waitUntil(() => partial.conn.prepare("SELECT 1 FROM step_dispatches WHERE run_id = ? AND outcome = 'succeeded'").get(first) !== undefined);
  const stuck = (partial.conn.prepare("SELECT id FROM step_dispatches WHERE run_id = ? AND outcome IS NULL").get(first) as { id: string }).id;
  playbooks.abort(stuck, 'The step ran out of time');
  await waitUntil(ended(partial.conn, first));
  expect(handoffIn(partial.prompts.at(-1)!.text)).toMatch(/### design \(claude\/opus\)[^]*\nFine\.\n\n### design \(codex\/gpt-5\)\nDid not answer: \S/);
  expect(runRow(partial.conn, first)).toMatchObject({ state: 'completed' });

  const dead = harness([playbook([wide(2, { max_retries: 2 })])], { design: [{ hang: true }, { hang: true }, { say: 'Alone.' }] }, wideHost);
  const deadRunner = dead.start();
  const second = deadRunner.run({ slug: 'pb', objective: 'Design', sessionId: LEAD as never, initiatedBy: 'lead' }).runId;
  await waitUntil(() => dead.prompts.length === 2);
  for (const { id } of dead.conn.prepare('SELECT id FROM step_dispatches WHERE run_id = ? AND outcome IS NULL').all(second) as { id: string }[]) deadRunner.abort(id, 'Out of time');
  await waitUntil(ended(dead.conn, second));
  expect(dead.conn.prepare("SELECT json_extract(config_json, '$.round') IS NOT NULL AS wide, outcome FROM step_dispatches WHERE run_id = ? ORDER BY rowid").all(second))
    .toEqual([{ wide: 1, outcome: 'failed' }, { wide: 1, outcome: 'failed' }, { wide: 0, outcome: 'succeeded' }]);
});

test('a stop while the models wait for a slot interrupts the whole round; a clean shutdown mid-round does too, and the resume re-runs it, making the shared copy once', async () => {
  let openGate = (): void => undefined;
  const gateOpen = { promise: new Promise<void>((resolve) => (openGate = resolve)), resolve: () => openGate() };
  const h = harness([playbook([wide(3)], { usesWorktree: true })], {
    design: [{ say: 'A.', wait: gateOpen.promise }, { say: 'B.', wait: gateOpen.promise }, { hang: true }, { say: 'A2.' }, { say: 'B2.' }, { say: 'C2.' }],
  }, wideHost);
  const drained = h.start();
  const { runId } = drained.run({ slug: 'pb', objective: 'Design', sessionId: LEAD as never, initiatedBy: 'lead' });
  await waitUntil(() => h.prompts.length === 3);
  expect(h.created).toEqual([runId]);

  gateOpen.resolve();
  await waitUntil(() => (h.conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE outcome = 'succeeded'").get() as { n: number }).n === 2);
  await drained.close();
  // two lanes had already answered; the drain still interrupts all three so no half-round counts as the step
  expect(lanesOf(h.conn, runId).map((each) => (each as { outcome: string }).outcome)).toEqual(['interrupted', 'interrupted', 'interrupted']);

  h.start().resume();
  await waitUntil(ended(h.conn, runId));
  expect(h.created).toEqual([runId]);
  expect(lanesOf(h.conn, runId).map((each) => (each as { outcome: string }).outcome)).toEqual(['interrupted', 'interrupted', 'interrupted', 'succeeded', 'succeeded', 'succeeded']);

  // The host has no free slot: each model's lease request waits until the run gives up on it.
  let asked = 0;
  const full: LeaseClient = {
    requestLease: (_kind, _runId, signal) => (asked++, new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true }))),
    renewLease: () => Promise.resolve('granted'), releaseLease: () => undefined,
  };
  const stopped = harness([playbook([wide(3)])], { design: [] }, { ...wideHost, leases: full });
  const stoppable = stopped.start();
  const second = stoppable.run({ slug: 'pb', objective: 'Design', sessionId: LEAD as never, initiatedBy: 'lead' }).runId;
  await waitUntil(() => asked === 3);
  await stoppable.stop(second, 'owner');
  expect(lanesOf(stopped.conn, second).map((each) => (each as { outcome: string }).outcome)).toEqual(['interrupted', 'interrupted', 'interrupted']);
  expect(stopped.prompts).toEqual([]);
});

test.each(['invalid_api_key', 'login required'])('a model rejecting authentication records the recovery cause for %s', async error => {
  const h = harness([playbook([step('work', 'agent')])], { work: [{ error }] });
  const { runId } = h.start().run({ slug: 'pb', objective: 'Try', sessionId: LEAD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, runId));
  expect(cardOf(h.conn, runId).card).toMatchObject({ state: 'failed', cause: 'auth' });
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
