import { ItemPayloads } from '@relay-v3/storage';
import { afterEach, expect, test } from 'vitest';
import { mockRunner } from '../acp/fixture';
import { HandoverRunner } from '../acp/handover-runner';
import { waitUntil } from '../pipeline/assembled.fixture';
import { subscription } from '../routing/fixture';
import { LEAD_CHAT, seedMigratedChat, testEngine } from '../views/fixture';
import { assembleLeadTools } from './lead-tools';
import { HostBridge } from './preview';
import { ToolServer } from './server';

const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const [OTHER, OLDER] = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c2'];
const [FIRST, SECOND] = ['00000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000f2'];
const BRIEF = JSON.stringify({ focus: 'Ship it', decisions: 'SQLite', deferredRejected: 'None known', preferences: 'Terse', openQuestions: 'None known' });

/** The Lead tools on a real engine session and `HandoverRunner`; only the brief writer's model is scripted. */
function setup() {
  let runner: HandoverRunner | undefined;
  const engine = testEngine({}, undefined, undefined, undefined, undefined, undefined, (conn, blobs, recordsDir) => (runner = new HandoverRunner({
    conn, blobs, recordsDir,
    fork: {
      cwd: recordsDir, subscriptions: () => [subscription('claude', 0)],
      spawn: () => {
        const agent = mockRunner(0, {
          notification: () => undefined,
          request: (method) => {
            if (method === 'initialize') return Promise.resolve({ agentCapabilities: { loadSession: true } });
            if (method === 'session/new') return Promise.resolve({ sessionId: 'brief', configOptions: [{ id: 'model', category: 'model' }] });
            if (method !== 'session/prompt') return Promise.resolve({});
            agent.peer.notify('session/update', { sessionId: 'brief', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: BRIEF } } });
            return Promise.resolve({ stopReason: 'end_turn' });
          },
        });
        return agent.child;
      },
    },
    chat: { busy: () => false, dispose: () => Promise.resolve() },
    wakes: { isDelivering: () => false, notify: () => undefined },
    tools: { fence: () => () => undefined, revokeSession: () => undefined },
  })));
  made.push(engine);
  const { conn, blobs, dir, session } = engine;
  seedMigratedChat(conn, blobs, '');
  new ItemPayloads(conn, blobs).write(3, JSON.stringify({ text: `The zebra plan. ${'x'.repeat(5000)}` }));
  conn.db.exec(`UPDATE sessions SET model_id = 'opus';
    INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES
      ('${OTHER}', 'Researcher', 'claude', 'idle', 1, 1), ('${OLDER}', 'Lead history', 'claude', 'closed', 1, 1)`);
  const lead = assembleLeadTools({
    conn, blobs, repoDir: dir, recordsDir: `${dir}/records`, post: () => true, snapshots: () => ({ workflows: null, quota: null, config: null }),
    bridge: new HostBridge(() => undefined), projectId: 'p1', worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
    procedures: { answer: (name, input) => session.answer(name, input) },
    reminders: {} as never, architecture: {} as never, handovers: runner as HandoverRunner,
  });
  const tools = new ToolServer(lead.handlers);
  const call = async (sessionId: string, tool: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const outcome = await tools.call(tools.grant({ role: 'lead', sessionId, dispatchId: null }), tool, args);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.value;
  };
  /** A turn of `source` in flight on the Lead chat; answers its end. */
  const turn = (id: number, source: string): (() => void) => {
    conn.prepare("INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (?, ?, ?, ?, 'running', 30)").run(id, LEAD_CHAT, id, source);
    return () => void conn.prepare("UPDATE turns SET state = 'done' WHERE id = ?").run(id);
  };
  return { conn, call, turn, idle: () => (runner as HandoverRunner).idle(LEAD_CHAT) };
}

interface Status { readonly handover: { phase: string; requestId: string | null; successorId: string | null; health?: { freshAfter?: number } }; readonly draftRevision: number }

test('Lead hands its own chat over once its reply ends, and the successor reads the brief and only its predecessor', async () => {
  const { conn, call, turn, idle } = setup();
  const status = async () => (await call(LEAD_CHAT, 'chat', { action: 'handover_status', chatId: LEAD_CHAT })) as Status;
  const start = (requestId: string, previousRequestId: string | null) =>
    call(LEAD_CHAT, 'chat', { action: 'handover_start', chatId: LEAD_CHAT, requestId, previousRequestId, draftRevision: 0 });

  await call(LEAD_CHAT, 'chat', { action: 'handover_suggestion', chatId: LEAD_CHAT, choice: 'not_now' });
  expect((await status()).handover.health?.freshAfter).toBe(42 + 24 * 60 * 60 * 1000);

  const wakeDone = turn(2, 'system');
  await expect(start(FIRST, null)).rejects.toThrow('a turn the owner asked for');
  wakeDone();
  const done = turn(3, 'owner');
  await start(FIRST, null);
  expect(await status()).toMatchObject({ draftRevision: 0, handover: { phase: 'preparing', requestId: FIRST } });
  await call(LEAD_CHAT, 'chat', { action: 'handover_cancel', chatId: LEAD_CHAT, requestId: FIRST });
  expect((await status()).handover.phase).toBe('cancelled');
  await start(SECOND, FIRST);
  done();
  idle();
  await waitUntil(() => conn.db.prepare("SELECT 1 FROM lead_handover WHERE phase = 'committed'").get() !== undefined);
  const successor = (await status()).handover.successorId as string;

  expect(await call(successor, 'chat', { action: 'handover_read', chatId: successor }))
    .toMatchObject({ from: LEAD_CHAT, sourceMode: 'transcript', text: expect.stringContaining('Ship it') as unknown });
  // The predecessor's long answer is held in blobs/: both the page and the search read it.
  expect(JSON.stringify(await call(successor, 'chat_history', { previousSessionId: LEAD_CHAT }))).toContain('The zebra plan.');
  expect(await call(successor, 'chat_history', { previousSessionId: LEAD_CHAT, query: 'zebra' })).toMatchObject({ total: 1 });

  // Not an older hop, an unrelated chat, one this project does not hold, nor from any chat but the successor.
  conn.prepare("INSERT INTO lead_handover (source, request, phase, started_at, finished_at, target, brief_id, source_mode) VALUES (?, 'r', 'committed', 1, 2, ?, 1, 'fork')").run(OLDER, LEAD_CHAT);
  for (const [caller, previousSessionId] of [[successor, OLDER], [successor, OTHER], [successor, FIRST], [LEAD_CHAT, successor], [OTHER, LEAD_CHAT]] as const) {
    await expect(call(caller, 'chat_history', { previousSessionId, query: 'zebra' })).rejects.toThrow('the chat this one took over from');
  }
});
