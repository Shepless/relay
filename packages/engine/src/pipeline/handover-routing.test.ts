// Ongoing work follows the chat that owns it now: a handover moves `runs.lead_session_id` and `slices.queued_by_session_id`
// and copies the live cards, and every later write by the background runners lands in the successor.
import { playbookCardKey, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { mockRunner, toolTokenOf } from '../acp/fixture';
import { EventDispatcher } from '../events/dispatcher';
import { listeners } from '../events/listeners';
import { ensureRecordIndex, recentRecords } from '../files/record-index';
import { subscription } from '../routing/fixture';
import { composeTools } from '../tools/actions';
import { keepRecord } from '../tools/records';
import { ToolServer } from '../tools/server';
import { verdictTool } from '../tools/verdict';
import { AbTestRunner } from './abtest-runner';
import { pipelineFacts, waitUntil } from './assembled.fixture';
import { testProject, workflow } from './fixture';
import { PlaybookRunner } from './playbook-runner';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const [OLD, NEW, OTHER] = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b', '00000000-0000-4000-8000-00000000000c'];
const [OPUS, GPT] = [{ runner: 'claude', model: 'opus' }, { runner: 'codex', model: 'gpt-5' }] as const;
const SLICE = '00000000-0000-4000-8000-000000000001';

function addChat(conn: SqlConnection, id: string, updatedAt: number, primary = false): void {
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, ?, 'claude', ?, 'open', 1, ?)").run(id, primary ? 'Lead' : 'Chat', Number(primary), updatedAt);
}

/** What the handover's cutover does to `OLD`'s work, then another chat opens, newer than the successor. */
function handOver(conn: SqlConnection): void {
  conn.transaction(() => {
    conn.prepare("INSERT INTO lead_handover (source, request, phase, started_at) VALUES (?, 'r', 'preparing', 2)").run(OLD);
    conn.prepare("UPDATE sessions SET agent_name = 'Lead history', is_primary_lead = 0, state = 'closed', ended_at = 3, archived_at = 3 WHERE id = ?").run(OLD);
    addChat(conn, NEW, 2, true);
    conn.prepare('UPDATE runs SET lead_session_id = ? WHERE lead_session_id = ?').run(NEW, OLD);
    conn.prepare('UPDATE slices SET queued_by_session_id = ? WHERE queued_by_session_id = ?').run(NEW, OLD);
    conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      SELECT ?, item_key, ordinal, kind, payload_json, created_at, updated_at FROM items WHERE session_id = ? AND kind = 'notice'`).run(NEW, OLD);
  });
  addChat(conn, OTHER, 99);
}

/** The chats holding card `key`, each with the state it shows. */
const cards = (conn: SqlConnection, key: string): Record<string, string> => Object.fromEntries(
  (conn.prepare("SELECT session_id AS chat, payload_json AS payload FROM items WHERE item_key = ?").all(key) as { chat: string; payload: string }[])
    .map(({ chat, payload }) => [chat, (JSON.parse((JSON.parse(payload) as { text: string }).text) as { state: string }).state]),
);
const mailedChats = (conn: SqlConnection): string[] => (conn.prepare('SELECT recipient_session_id AS chat FROM agent_mail ORDER BY id').all() as { chat: string }[]).map((row) => row.chat);
const ended = (conn: SqlConnection, runId: string) => () => conn.prepare('SELECT 1 FROM runs WHERE id = ? AND ended_at IS NOT NULL').get(runId) !== undefined;
const parked = (conn: SqlConnection, runId: string) => () => conn.prepare("SELECT 1 FROM runs WHERE id = ? AND state = 'awaiting_gate'").get(runId) !== undefined;

/** A runner that awaits `turn` with its Relay tool token on every prompt. */
const scripted = (turn: (token: string, prompt: string) => Promise<unknown>) => () => {
  let token = '';
  return mockRunner(7, {
    notification: () => undefined,
    request: async (method, params) => {
      if (method === 'session/new') {
        token = toolTokenOf((params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0]?.env);
        return { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] };
      }
      if (method !== 'session/prompt') return {};
      await turn(token, (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
      return { stopReason: 'end_turn' };
    },
  }).child;
};

const snapshots = (flow: Workflow) => () => ({
  workflows: { workflows: [flow], catalog: [OPUS, GPT].map((slot) => ({ ...slot, available: true })) },
  quota: { subscriptions: [subscription('claude', 0), subscription('codex', 0)] }, agents: null, config: null,
});

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-handover-'));
  const conn = testProject();
  addChat(conn, OLD, 1, true);
  cleanups.push(() => { conn.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const blobs = new BlobStore(join(dir, 'blobs'));
  const deliver = async () => {
    expect(mailedChats(conn)).toEqual([]);
    const dispatcher = new EventDispatcher(conn, blobs, listeners(conn, blobs));
    vi.useFakeTimers();
    try {
      dispatcher.start();
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      await dispatcher.drain();
      vi.useRealTimers();
    }
    return mailedChats(conn);
  };
  return { dir, conn, blobs, deliver };
}

const step = (step_name: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  step_name, step_type: 'agent', role: 'researcher', adapter: null, enabled: true, models: [OPUS], max_retries: 0, timeout_ms: 60_000, idle_timeout_ms: null, output: 'none', ...extra,
});
const gate = step('approve', { step_type: 'gate', role: null, adapter: 'owner-gate', models: [] });

/** A playbook runner whose step `name` calls `onStep(name)` in its turn; `artifact` keeps records as Lead's tools do. */
function playbooks(steps: WorkflowStep[], onStep: (name: string, keep: (action: string, args: object) => Promise<unknown>) => Promise<unknown> | void) {
  const { dir, conn, blobs, deliver } = project();
  const recordsDir = join(dir, 'records');
  const keep = (type: 'report' | 'design') => async (args: Readonly<Record<string, unknown>>) =>
    ({ path: await keepRecord(conn, recordsDir, type, String(args.title), String(args.markdown ?? args.html)) });
  const server = new ToolServer(composeTools({}, { artifact: { write_report: keep('report'), save_design: keep('design') } }));
  const flow: Workflow = { ...workflow('research'), id: 'wf-pb', slug: 'pb', title: 'Probe', steps };
  const runner = new PlaybookRunner({
    conn, blobs, recordsDir, snapshots: snapshots(flow), tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    worktrees: { project: { repoDir: dir }, removeForRun: () => Promise.resolve() } as never,
    spawn: scripted(async (token, prompt) => onStep(/Do step "([^"]+)"/.exec(prompt)![1]!, (action, args) => server.call(token, 'artifact', { action, ...args }))),
  });
  cleanups.push(() => runner.close());
  return { conn, recordsDir, runner, deliver };
}

test('a running playbook, its gate, a revision and its outcome all follow a handover, on one card in the successor', async () => {
  let handed = false;
  const h = playbooks([step('draft'), gate, step('finish')], (name) => {
    if (name === 'draft' && !handed) { handed = true; handOver(h.conn); }
  });
  const { runId } = h.runner.run({ slug: 'pb', objective: 'Go', sessionId: OLD as never, initiatedBy: 'lead' });
  await waitUntil(parked(h.conn, runId));
  await h.runner.resolveGate(runId, false, 'Again', true);
  await waitUntil(parked(h.conn, runId));
  await h.runner.resolveGate(runId, true);
  await waitUntil(ended(h.conn, runId));

  // the old chat's card stays as it was at the handover
  expect(cards(h.conn, playbookCardKey(runId))).toEqual({ [OLD]: 'running', [NEW]: 'completed' });
  expect(await h.deliver()).toEqual([NEW]);
});

test('owner-run and triggered playbooks gated at a handover settle in the successor, reporting only the completed run and keeping their trigger', async () => {
  const h = playbooks([gate], () => undefined);
  h.conn.db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, created_at, updated_at)
    VALUES ('t1', 'pb', 'Go', 'release_shipped', 1, 1)`);
  const owned = h.runner.run({ slug: 'pb', objective: 'Go', sessionId: OLD as never, initiatedBy: 'owner' }).runId;
  const triggered = h.runner.runTriggered({ slug: 'pb', objective: 'Go', triggerId: 't1' as never, onInserted: () => undefined }).runId;
  await waitUntil(() => parked(h.conn, owned)() && parked(h.conn, triggered)());
  handOver(h.conn);
  await h.runner.resolveGate(owned, true);
  await h.runner.resolveGate(triggered, false);
  await waitUntil(ended(h.conn, owned));

  expect([cards(h.conn, playbookCardKey(owned))[NEW], cards(h.conn, playbookCardKey(triggered))[NEW]]).toEqual(['completed', 'stopped']);
  expect(Object.keys(cards(h.conn, playbookCardKey(owned)))).toEqual([OLD, NEW]);
  expect(await h.deliver()).toEqual([NEW]);
  expect(h.conn.prepare('SELECT body FROM agent_mail').get()?.body).toContain(owned);
  expect(h.conn.prepare('SELECT trigger_id AS trigger, lead_session_id AS chat FROM runs WHERE id = ?').get(triggered)).toEqual({ trigger: 't1', chat: NEW });
});

test('playbook reports and designs are indexed as they are saved, and a failed write leaves the index to be repaired', async () => {
  const seen: unknown[] = [];
  const paths = (): string[] => (h.conn.prepare('SELECT path FROM saved_record ORDER BY path').all() as { path: string }[]).map((row) => row.path);
  const dirty = (): unknown => (h.conn.prepare('SELECT dirty FROM record_index_state').get() as { dirty: number }).dirty;
  const h = playbooks([step('save')], async (_name, keep) => {
    await ensureRecordIndex(h.conn, h.recordsDir);
    await keep('write_report', { title: 'Notes', markdown: '# Notes' });
    await keep('save_design', { title: 'Mock', html: '<p>Mock</p>' });
    seen.push(paths(), dirty());
    // the next report cannot be written: its folder is now a file
    rmSync(join(h.recordsDir, 'reports'), { recursive: true });
    writeFileSync(join(h.recordsDir, 'reports'), '');
    await keep('write_report', { title: 'Lost', markdown: '# Lost' });
    seen.push(dirty());
  });
  const { runId } = h.runner.run({ slug: 'pb', objective: 'Go', sessionId: OLD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, runId));

  expect(seen).toEqual([['designs/mock.html', 'reports/notes.md'], 0, 1]);
  expect((await recentRecords(h.conn, h.recordsDir, 'design', 3)).map((record) => record.path)).toEqual(['designs/mock.html']);
  expect([paths(), dirty()]).toEqual([['designs/mock.html'], 0]);
});

/** An A/B runner reviewing landed slice `SLICE`; `onTurn` runs in the replay's turn and `onSave` as `apply` saves the workflow. */
function abTests(onTurn: (conn: SqlConnection) => void, onSave: (conn: SqlConnection) => Promise<void>, replayError?: Error) {
  const { dir, conn, blobs, deliver } = project();
  const flow = workflow('feature');
  conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, slice_kind, landed_from, landed_to, created_at, updated_at)
    VALUES (?, 'm1', 'Slice', 1, 'completed', 'feature', 'a', 'b', 1, 1)`).run(SLICE);
  const server = new ToolServer({ verdict: verdictTool(conn, () => 5) });
  const runner = new AbTestRunner({
    conn, blobs, snapshots: snapshots(flow), tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    worktrees: { createReplay: () => replayError ? Promise.reject(replayError) : Promise.resolve({ id: 'w1', path: dir }), remove: () => Promise.resolve(), removeForRun: () => Promise.resolve() } as never,
    spawn: scripted(async (token) => {
      onTurn(conn);
      await server.call(token, 'verdict', { verdict: 'approve', summary: 'Fine.', findings: [] });
    }),
    bridge: { host: async (name: string) => {
      if (name === 'global.workflows.list') return { workflows: [{ workflow: flow }] };
      await onSave(conn);
      return { ok: true };
    } } as never,
    projectId: 'p1',
  });
  cleanups.push(() => runner.close());
  const start = async (): Promise<string> =>
    ((await runner.handle({ op: 'start', sessionId: OLD as never, workflowSlug: 'feature', stepName: 'review', challenger: GPT, sliceIds: [SLICE as never], initiatedBy: 'lead' })) as { runId: string }).runId;
  return { conn, runner, deliver, start };
}

test('an A/B trial handed over mid-replay ends and mails in the successor', async () => {
  const h = abTests(handOver, () => Promise.resolve());
  const runId = await h.start();
  await waitUntil(ended(h.conn, runId));

  expect(cards(h.conn, `abtest:${runId}`)).toEqual({ [OLD]: 'running', [NEW]: 'completed' });
  expect(await h.deliver()).toEqual([NEW]);
  const body = h.conn.prepare('SELECT body FROM agent_mail').get()?.body;
  expect(body).toContain(runId);
  expect(body).toContain('Challenger: 1 passed');
});

test('a handover while an A/B decision is being applied records it in the successor, the apply lock still held', async () => {
  let second: Promise<unknown> | undefined;
  let runId = '';
  const h = abTests(() => undefined, async (conn) => {
    handOver(conn);
    second = expect(h.runner.handle({ op: 'apply', runId: runId as never, target: 'keep' })).rejects.toThrow('being settled now');
  });
  runId = await h.start();
  await waitUntil(ended(h.conn, runId));
  await h.runner.handle({ op: 'apply', runId: runId as never, target: 'global' });
  await second;

  const decided = (chat: string): unknown => h.conn.prepare("SELECT json_extract(json_extract(payload_json, '$.text'), '$.decision.target') AS target FROM items WHERE session_id = ? AND item_key = ?").get(chat, `abtest:${runId}`);
  expect([decided(OLD), decided(NEW)]).toEqual([{ target: null }, { target: 'global' }]);
  expect(await h.deliver()).toEqual([NEW]);
});

test('an unreplayable A/B run reports one failure to the primary after handover', async () => {
  const h = abTests(() => undefined, () => Promise.resolve(), new Error('Missing commit'));
  const finished = new Promise<void>(resolve => {
    const stop = h.conn.onChange(({ table }) => {
      if (table === 'domain_events') { stop(); resolve(); }
    });
  });
  const runId = await h.start();
  await finished;
  expect(pipelineFacts(h.conn)).toEqual([{ kind: 'abtest.failed', subject: runId, scope: null }]);
  handOver(h.conn);
  expect(await h.deliver()).toEqual([NEW]);
  expect(h.conn.prepare('SELECT body FROM agent_mail').get()?.body).toContain(`(run ${runId}) failed: No trial could be replayed`);
});

test('owner cancellation of a Lead-started A/B run stops the card without a scorecard', async () => {
  const h = abTests(() => undefined, () => Promise.resolve());
  const runId = await h.start();
  await h.runner.stop(runId, 'owner');
  expect(cards(h.conn, `abtest:${runId}`)).toEqual({ [OLD]: 'stopped' });
  expect(pipelineFacts(h.conn)).toEqual([]);
  expect(mailedChats(h.conn)).toEqual([]);
});
