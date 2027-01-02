import { GUIDE_INDEX } from '../../src/guardrails/guides';
import { BlobStore, EngineeringStandardsStore, ItemPayloads, type SqlConnection } from '@relay-v3/storage';
import type { SessionId, SliceId, Workflow } from '@relay-v3/contract';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { ChatRunner, ToolServer, WakeScheduler } from '../../src/index';
import { EventDispatcher } from '../../src/events/dispatcher';
import { listeners } from '../../src/events/listeners';
import { ReminderEngine } from '../../src/pipeline/reminders';
import { keepMail } from '../../src/pipeline/mail';
import { PipelineCoordinator } from '../../src/pipeline/coordinator';
import { idleMergeQueue, scriptedAdapters, sliceRow, testProject, workflow } from '../_helpers/pipeline';
import { subscription } from '../_helpers/routing';
import { promptAssembler } from '../../src/files/prompt';
import { ChatQueue } from '../../src/views/chat-queue';
import { inboxSource } from '../../src/views/inbox';
import { ChatWrites, wakeDelivery } from '../../src/views/chat-writes';
import { rpc, seedPrimaryLead, testEngine } from '../_helpers/views';
import { dispatchProject, mockRunner } from '../_helpers/acp';
import { SessionRecords } from '../../src/acp/records';
import type { AcpSessionOptions } from '../../src/acp/session';

const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

function reportMail(conn: SqlConnection, to: string, body: string, n: number, blobs?: BlobStore): number {
  return conn.transaction(() => keepMail(conn, {
    route: 'quick', eventKey: n.toString(16).padStart(64, '0'), to, body, at: 1,
  }, blobs))!;
}

/** A scheduler on the `lead` session whose deferred wakes run only when `settle` is awaited. */
function harness(fail = false, gate?: Promise<void>): { conn: SqlConnection; scheduler: WakeScheduler; prompts: string[]; state: { busy: boolean; ack: boolean }; mail(body: string, bodyHash?: string): void; settle(): Promise<void> } {
  const conn = dispatchProject();
  let sequence = 0;
  const blobs = { read: (hash: string) => `whole body of ${hash.slice(0, 4)}` };
  const queue: (() => void)[] = [];
  const prompts: string[] = [];
  // `ack` off stands for a turn that never finishes cleanly, so nothing marks its mail read.
  const state = { busy: false, ack: true };
  const scheduler = new WakeScheduler(conn, {
    busy: () => state.busy,
    deliver: (_session, prompt, mailIds) => {
      prompts.push(prompt);
      // Stands in for the turn: finishing cleanly marks the mail it carried read.
      const ended = (): Promise<'delivered'> => {
        if (fail) return Promise.reject(new Error('runner unavailable'));
        if (state.ack && conn.db.isOpen) conn.prepare('UPDATE agent_mail SET read_at = 9 WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(mailIds));
        return Promise.resolve('delivered');
      };
      return gate ? gate.then(ended) : ended();
    },
  }, blobs, (run) => queue.push(run), () => 9);
  return {
    conn, scheduler, prompts, state,
    mail(body, bodyHash) {
      const id = reportMail(conn, 'lead', body, ++sequence);
      if (bodyHash) conn.prepare('UPDATE agent_mail SET body_hash = ? WHERE id = ?').run(bodyHash, id);
    },
    async settle() {
      while (queue.length > 0) {
        queue.shift()?.();
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
}

const unread = (conn: SqlConnection): unknown => conn.prepare('SELECT count(*) AS n FROM agent_mail WHERE read_at IS NULL').get();

test('mail to a busy Lead waits, then all of it is delivered in one turn once the Lead is idle', async () => {
  const { conn, scheduler, prompts, state, mail, settle } = harness();
  state.busy = true;
  mail('Slice A merged');
  mail('Slice B failed');
  mail('Slice C lead-in…', 'c0ffee'.padEnd(64, '0')); // a large body, kept in a blob
  await settle();
  expect(prompts).toEqual([]);

  state.busy = false;
  scheduler.notify('lead');
  await settle();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatch(/3 new messages[\s\S]*Slice A merged[\s\S]*Slice B failed[\s\S]*whole body of c0ff/);
  expect(unread(conn)).toEqual({ n: 0 });
});

test('a failed wake is not retried at once, and after 3 in a row the session is parked with its mail kept unread', async () => {
  const { conn, prompts, mail, settle } = harness(true);
  mail('Slice A merged');
  await settle();
  expect(prompts).toHaveLength(1);

  mail('Slice B merged');
  await settle();
  mail('Slice C merged');
  await settle();
  expect(prompts).toHaveLength(3);
  expect(conn.prepare("SELECT wake_failures AS failures FROM sessions WHERE id = 'lead'").get()).toEqual({ failures: 3 });

  const dir = mkdtempSync(join(tmpdir(), 'parked-'));
  const blobs = new BlobStore(dir);
  const dispatcher = new EventDispatcher(conn as ReturnType<typeof testProject>, blobs, listeners(conn, blobs));
  vi.useFakeTimers({ now: 1, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const reminders = new ReminderEngine({ conn, blobs });
  try {
    reminders.set('lead', { note: 'Check the release', afterSeconds: 1 });
    vi.setSystemTime(1001);
    expect(reminders.tick()).toBe(1);
    const pending = conn.prepare("SELECT id, body FROM agent_mail WHERE kind = 'reminder'").get();
    const inbox = () => inboxSource(conn, Date.now).load().items.filter(item => item.kind === 'chat');
    const due = inbox();
    expect(due).toMatchObject([{ sessionId: 'lead', subtitle: 'Check the release' }]);
    dispatcher.start();
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(prompts).toHaveLength(3);
    expect(inbox()).toEqual(due);
    const writes = new ChatWrites(conn, new ChatQueue(conn, blobs, Date.now), Date.now);
    writes.markInbox({ op: 'markRead', kind: 'chat', entityId: 'lead', occurrence: due[0]!.occurrence });
    expect(inbox()).toEqual([]);
    expect(unread(conn)).toEqual({ n: 4 });
    expect(conn.prepare(`SELECT id, body FROM agent_mail JOIN event_deliveries ON event_key = 'lead:' || event_id
      WHERE state = 'delivered' AND read_at IS NULL AND wake_turn_id IS NULL`).get()).toEqual(pending);
  } finally {
    reminders.close();
    await dispatcher.drain();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A promise settled by hand, so a delivery can be held in flight while the test closes things under it. */
function deferred(): { promise: Promise<void>; release(): void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

/** Runs `work` and returns the promise rejections nobody handled while it ran and the deferred wakes it started settled. */
async function unhandledDuring(work: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const on = (reason: unknown): number => seen.push(reason);
  process.on('unhandledRejection', on);
  try {
    await work();
    await new Promise(setImmediate);
  } finally {
    process.off('unhandledRejection', on);
  }
  return seen;
}

test('a wake queued before the scheduler is closed is dropped: no prompt, and the closed database is never touched', async () => {
  const { conn, scheduler, prompts, mail, settle: run } = harness();
  mail('Slice A merged');
  scheduler.close();
  conn.db.close();
  expect(await unhandledDuring(run)).toEqual([]);
  expect(prompts).toEqual([]);
});

test.each([false, true])('a delivery still in flight (failing: %s) settles quietly once the scheduler and database are closed, and nothing is woken after', async (fail) => {
  const held = deferred();
  const { conn, scheduler, prompts, mail, settle: run } = harness(fail, held.promise);
  mail('Slice A merged');
  await run();
  expect(prompts).toHaveLength(1);

  scheduler.close();
  conn.db.close();
  expect(await unhandledDuring(async () => held.release())).toEqual([]);
  scheduler.notify('lead');
  await run();
  expect(prompts).toHaveLength(1);
});

test.each([false, true])('a delivery (failing: %s) that settles after the scheduler is closed leaves its mail unread and counts no failure', async (fail) => {
  const held = deferred();
  const { conn, scheduler, state, mail, settle: run } = harness(fail, held.promise);
  mail('Slice A merged');
  await run();

  scheduler.close();
  state.ack = false; // a closing engine interrupts the turn
  held.release();
  await run();
  expect(unread(conn)).toEqual({ n: 1 });
  expect(conn.prepare("SELECT wake_failures AS failures FROM sessions WHERE id = 'lead'").get()).toEqual({ failures: 0 });
});

test('a database closed under an in-flight delivery, with the scheduler never closed, settles without an ERR_INVALID_STATE rejection', async () => {
  const held = deferred();
  const { conn, mail, settle: run } = harness(false, held.promise);
  mail('Slice A merged');
  await run();

  conn.db.close();
  expect(await unhandledDuring(async () => held.release())).toEqual([]);
});

async function settle(ready?: () => boolean, rounds = 200): Promise<void> {
  if (!ready) {
    for (let round = 0; round < rounds; round += 1) await new Promise(setImmediate);
    return;
  }
  await vi.waitFor(() => {
    if (!ready()) throw new Error('Runner did not settle');
  }, { timeout: 5_000, interval: 5 });
}

/** A runner in memory whose every prompt is recorded; while `held`, a turn ends only once `release` is called. */
function heldRunner(options: { steering?: boolean; holdInit?: boolean } = {}) {
  const prompts: string[] = [];
  const calls: string[] = [];
  const state = { held: false, stopReason: 'end_turn', holdInit: options.holdInit ?? false, release: (): void => undefined, releaseInit: (): void => undefined };
  const configOptions = [{ id: 'model', category: 'model' }];
  const spawn: AcpSessionOptions['spawn'] = () => mockRunner(9, {
    notification: (method) => {
      calls.push(method);
      if (method === 'session/cancel') state.release();
    },
    request: (method, params) => {
      calls.push(method);
      if (method === 'initialize') {
        const init = { agentCapabilities: { loadSession: true, ...(options.steering ? { _meta: { steering: { supported: true } } } : {}) } };
        return state.holdInit ? new Promise((resolve) => (state.releaseInit = () => resolve(init))) : Promise.resolve(init);
      }
      if (method === 'session/new') return Promise.resolve({ sessionId: 'thread-1', configOptions });
      if (method === 'session/load') return Promise.resolve({ configOptions });
      if (method === '_session/steering') return Promise.resolve({ outcome: 'injected' });
      if (method !== 'session/prompt') return Promise.resolve({});
      prompts.push((params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
      const ended = { stopReason: state.stopReason };
      return state.held ? new Promise((resolve) => (state.release = () => resolve(ended))) : Promise.resolve(ended);
    },
  }).child;
  return { prompts, calls, state, spawn };
}

/**
 * The primary Lead chat as `main.ts` wires it: its runner tells the scheduler when it goes idle, the scheduler queues the
 * notes as Relay's own message and runs it, and a fresh Lead thread's first prompt is assembled with the standards and docs.
 */
async function wiredLead(spawn: AcpSessionOptions['spawn'], model: string | null = 'opus') {
  let scheduler: WakeScheduler | null = null;
  let chatQueue!: ChatQueue;
  let chatRunner!: ChatRunner;
  let blobStore!: BlobStore;
  const dir = mkdtempSync(join(tmpdir(), 'relay-wakes-'));
  const engine = testEngine({}, undefined, (conn, blobs) => {
    blobStore = blobs;
    chatQueue = new ChatQueue(conn, blobs, () => 42);
    chatRunner = new ChatRunner({
      conn, blobs, spawn, cwd: '/project', now: () => 42, subscriptions: () => null,
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      assemble: promptAssembler(conn, { recordsDir: join(dir, 'records'), readHost: async () => ({ rev: 1, rows: [{ do: 'Be plain.', dont: 'Use jargon.' }] }) }),
      onIdle: (sessionId) => scheduler?.notify(sessionId),
    });
    scheduler = new WakeScheduler(conn, { busy: (sessionId) => chatRunner.busy(sessionId), deliver: wakeDelivery(conn, chatQueue, chatRunner) }, blobs);
    return chatRunner;
  }, undefined, dir);
  made.push({ remove: async () => { await engine.remove(); rmSync(dir, { recursive: true, force: true }); } });
  mkdirSync(join(dir, 'records', 'docs'), { recursive: true });
  writeFileSync(join(dir, 'records', 'docs', 'house.md'), '---\ntitle: House\nsummary: House guide.\nalwaysInclude: true\n---\n\nHouse notes.\n');
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  if (model) await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: model });
  let sequence = 0;
  const report = (body: string): void => {
    reportMail(engine.conn, sessionId, body, ++sequence, blobStore);
  };
  const unread = (): unknown => engine.conn.prepare('SELECT count(*) AS n FROM agent_mail WHERE read_at IS NULL').get();
  return { engine, blobs: blobStore, lead: sessionId, queue: chatQueue, runner: chatRunner, report, unread, notify: () => scheduler?.notify(sessionId) };
}

test('a worker\'s report wakes an idle Lead once, waits for a busy Lead\'s turn to end, and never wakes a chat the owner stopped until they write', async () => {
  const live = heldRunner();
  const { engine, lead, report, unread, notify } = await wiredLead(live.spawn);

  new EngineeringStandardsStore(engine.conn, 'project').save(0, [{ do: 'Share logic.', dont: 'Duplicate.' }]);
  // Idle: woken at once, by one turn, its fresh thread given the standards and docs, the notes kept as Relay's own message.
  report('Task t1 "Build" completed.');
  await settle(() => live.prompts.length === 1);
  await settle();
  expect(live.prompts).toHaveLength(1);
  expect(live.prompts[0]).toContain(GUIDE_INDEX);
  expect(live.prompts[0]).toMatch(/# Engineering standards[\s\S]*Be plain\.[\s\S]*Share logic\.[\s\S]*House notes\.[\s\S]*1 new message[\s\S]*Task t1 "Build" completed\./);
  expect(engine.conn.prepare('SELECT pack_name AS pack FROM knowledge_deliveries WHERE session_id = ?').all(lead)).toEqual([{ pack: 'docs/house.md' }]);
  // Relay's own message and turn: never one Retry or Edit may replace.
  expect(engine.conn.prepare(`SELECT json_extract(i.payload_json, '$.source') AS said, t.source AS turn FROM items AS i JOIN turns AS t ON t.id = i.turn_id
    WHERE i.kind = 'user_message'`).all()).toEqual([{ said: 'system', turn: 'system' }]);
  expect(unread()).toEqual({ n: 0 });

  // Busy: the report waits for the owner's turn to end, then wakes Lead.
  live.state.held = true;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Plan the views' });
  await settle(() => live.prompts.length === 2);
  report('Task t2 "Test" failed.');
  await settle();
  expect(live.prompts).toHaveLength(2);
  live.state.held = false;
  live.state.release();
  await settle(() => live.prompts.length === 3);
  expect(live.prompts[2]).not.toContain(GUIDE_INDEX);
  expect(live.prompts[2]).toContain('Task t2 "Test" failed.');

  // Stopped by the owner: the report stays unread until they write; their turn runs first, then the wake.
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  report('Task t3 "Ship" completed.');
  await settle();
  expect([live.prompts.length, unread()]).toEqual([3, { n: 1 }]);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Carry on' });
  await settle(() => live.prompts.length === 5);
  expect(live.prompts.slice(3)).toEqual(['Carry on', expect.stringContaining('Task t3 "Ship" completed.')]);
  expect(unread()).toEqual({ n: 0 });

  // Drained: a wake queued now never reaches the closed database.
  await engine.session.drain();
  notify();
  await settle();
  expect(live.prompts).toHaveLength(5);
});

test('a worker\'s report wakes Lead without skipping the owner\'s open question or approval card, and the chat still waits on them', async () => {
  const live = heldRunner();
  const { engine, blobs, lead, report, unread } = await wiredLead(live.spawn);
  const card = (key: string, payload: object): number => Number((engine.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?), 'question', ?, 1, 1) RETURNING id`).get(lead, key, lead, JSON.stringify(payload)) as { id: number }).id);
  card('question:a', { title: 'Which views first?', state: 'open' });
  card('question:b', { title: 'Remove slice 4?', state: 'open', approval: { tool: 'slice', action: 'remove', args: { sliceId: 's4' }, approveLabel: 'Remove' } });
  engine.conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(lead);

  report('Task t1 "Build" completed.');
  await settle(() => live.prompts.length === 1);
  await settle();
  expect(live.prompts[0]).toContain('Task t1 "Build" completed.');
  expect(unread()).toEqual({ n: 0 });
  expect(engine.conn.prepare("SELECT json_extract(payload_json, '$.state') AS state FROM items WHERE kind = 'question' ORDER BY item_key").all())
    .toEqual([{ state: 'open' }, { state: 'open' }]);
  expect(engine.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(lead)).toEqual({ state: 'needs_user' });

  // A >4 KB approval card stored in `blobs/` (`payload_json = NULL`) also keeps the chat in `needs_user`, then returns to `idle` once settled.
  engine.conn.prepare("UPDATE items SET payload_json = json_set(payload_json, '$.state', 'answered') WHERE session_id = ? AND kind = 'question'").run(lead);
  const blobId = card('question:c', { title: 'Run long command?', state: 'open' });
  const payloads = new ItemPayloads(engine.conn, blobs, () => 42);
  const largeCard = { title: 'Run long command?', state: 'open', approval: { tool: 'command_run', args: { command: `echo ${'x'.repeat(5000)}` }, approveLabel: 'Run' } };
  payloads.write(blobId, JSON.stringify(largeCard));
  expect(engine.conn.prepare('SELECT count(*) AS held FROM item_blobs WHERE item_id = ?').get(blobId)).toEqual({ held: 1 });
  engine.conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(lead);

  report('Task t2 "Verify" completed.');
  await settle(() => live.prompts.length === 2);
  await settle();
  expect(engine.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(lead)).toEqual({ state: 'needs_user' });

  payloads.write(blobId, JSON.stringify({ ...largeCard, state: 'answered', answer: 'Run' }));
  report('Task t3 "Clean" completed.');
  await settle(() => live.prompts.length === 3);
  await settle();
  expect(engine.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(lead)).toEqual({ state: 'idle' });
});

test('a wired wake whose turn fails keeps its mail unread and is counted toward parking the chat', async () => {
  const live = heldRunner();
  const { engine, lead, report, unread } = await wiredLead(live.spawn, null); // no model: its turn cannot run

  report('Task t1 "Build" completed.');
  await settle(() => engine.conn.prepare("SELECT 1 FROM turns WHERE state = 'failed'").get() !== undefined);
  await settle();
  expect(live.prompts).toEqual([]);
  expect(unread()).toEqual({ n: 1 });
  expect(engine.conn.prepare('SELECT wake_failures AS failures FROM sessions WHERE id = ?').get(lead)).toEqual({ failures: 1 });
});

test('a wake marks its mail read once its own turn ends, not after the whole queue behind it, and one the owner interrupts stays unread without counting as a failure', async () => {
  const live = heldRunner();
  const { engine, lead, report, unread } = await wiredLead(live.spawn);
  const failures = () => engine.conn.prepare('SELECT wake_failures AS n FROM sessions WHERE id = ?').get(lead);

  live.state.held = true;
  report('Task t1 "Build" completed.');
  await settle(() => live.prompts.length === 1);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Next' }); // waits behind the wake's turn
  live.state.release();
  await settle(() => live.prompts.length === 2); // the owner's turn is now in flight, held
  expect(unread()).toEqual({ n: 0 });

  // A wake the owner's steer cuts short: its mail stays unread for the next wake and no failure is counted.
  live.state.release();
  await settle(() => (engine.conn.prepare("SELECT count(*) AS n FROM turns WHERE state = 'running'").get() as { n: number }).n === 0);
  report('Task t2 "Verify" completed.');
  await settle(() => live.prompts.length === 3);
  await rpc(engine, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Stop that' });
  await settle(() => live.prompts.length === 4);
  expect(unread()).toEqual({ n: 1 });
  expect(failures()).toEqual({ n: 0 });

  live.state.held = false;
  live.state.release();
  await settle(() => (unread() as { n: number }).n === 0); // the next turn end wakes Lead again with it
  expect(live.prompts.at(-1)).toContain('Task t2 "Verify" completed.');
  expect(failures()).toEqual({ n: 0 });
});

test('a queued system wake never folds with an owner turn, stays out of the owner queue, and leaves question settlement working', async () => {
  const live = heldRunner();
  const { engine, lead, queue } = await wiredLead(live.spawn);

  // Hold an initial turn so a system wake and an owner answer sit in the queue together.
  live.state.held = true;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Start' });
  await settle(() => live.prompts.length === 1);
  engine.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, 'question:ship', (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?), 'question', ?, 1, 1)`)
    .run(lead, lead, JSON.stringify({ title: 'Ship now?', state: 'open' }));

  const stored = queue.store({ text: 'Worker finished.' }, false, 'system');
  const { turnId: systemTurnId } = engine.conn.transaction(() => queue.append(lead, stored, false, 'system'));
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { 'Ship now?': 'Yes' } });

  // Owner queue hides the system wake turn and the card's answer, and refuses edit/remove/steerNow on either; the answer settles on its card at once.
  const listed = await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead });
  expect(listed.queued).toEqual([]);
  const ownerTurnId = (engine.conn.prepare("SELECT id FROM turns WHERE session_id = ? AND source = 'answer'").get(lead) as { id: number }).id;
  for (const turnId of [systemTurnId, ownerTurnId]) {
    expect(() => queue.edit(lead, turnId, { text: 'edited' })).toThrow('already been sent');
    expect(() => queue.remove(lead, turnId)).toThrow('already been sent');
    expect(() => queue.steerNow(lead, turnId)).toThrow('already been sent');
  }
  expect(engine.conn.prepare("SELECT json_extract(payload_json, '$.state') AS state FROM items WHERE item_key = 'question:ship'").get()).toEqual({ state: 'answered' });

  // Releasing runs the system wake and owner answer as two separate turns; the owner turn still settles the question.
  live.state.held = false;
  live.state.release();
  await settle(() => live.prompts.length === 3);
  await settle();
  expect(live.prompts[1]).toBe('Worker finished.');
  expect(live.prompts[2]).toContain('Ship now?\nAnswer: Yes');
  expect(engine.conn.prepare("SELECT json_extract(payload_json, '$.state') AS state, json_extract(payload_json, '$.answer') AS answer FROM items WHERE item_key = 'question:ship'").get())
    .toEqual({ state: 'answered', answer: 'Yes' });
  // The answer's turn is hidden from the owner, so it is none they can retry.
  await expect(rpc(engine, 'chat.retry', { sessionId: lead, turnId: ownerTurnId })).rejects.toThrow('Only the latest message can be retried or edited');
});

test('untaken wake turns are removed when delivery stops, and leftover queued system turns are purged on recover', async () => {
  const live = heldRunner();
  const { engine, lead, queue, runner } = await wiredLead(live.spawn);

  // Chat stopped before wake turn is taken: wakeDelivery drops the untaken system turn and rejects.
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  await expect(wakeDelivery(engine.conn, queue, runner)(lead, 'Late report')).rejects.toThrow(/ended queued/);
  expect(engine.conn.prepare("SELECT count(*) AS n FROM turns WHERE session_id = ? AND source = 'system'").get(lead)).toEqual({ n: 0 });

  // Leftover queued system turns are purged on recover(), while queued owner turns survive.
  const sysStored = queue.store({ text: 'Orphan wake' }, false, 'system');
  const ownerStored = queue.store({ text: 'Owner waiting' });
  engine.conn.transaction(() => {
    queue.append(lead, sysStored, false, 'system');
    queue.append(lead, ownerStored, false, 'owner');
  });
  queue.recover();
  expect(engine.conn.prepare("SELECT source, state FROM turns WHERE session_id = ? AND state = 'queued'").all(lead))
    .toEqual([{ source: 'owner', state: 'queued' }]);
});

test('an owner steer never folds into a starting or streaming system wake turn, interrupting the wake so the steer runs cleanly as its own turn', async () => {
  const live = heldRunner({ steering: true, holdInit: true });
  const { engine, lead, queue, runner } = await wiredLead(live.spawn);

  // Starting (`!turn.prompted`): steering interrupts the wake before its prompt is sent, so the owner steer runs as its own turn and settles open questions.
  const card = engine.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'question', ?, 1, 1)`);
  card.run(lead, 'question:confirm', 1, JSON.stringify({ title: 'Proceed?', state: 'open' }));
  card.run(lead, 'question:deploy', 2, JSON.stringify({ title: 'Deploy?', state: 'open', questionKind: 'approval' }));
  engine.conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(lead);
  const wake1 = engine.conn.transaction(() => queue.append(lead, queue.store({ text: 'First wake.' }, false, 'system'), false, 'system')).turnId;
  const wake1Run = runner.sent(lead);
  await settle(() => live.calls.includes('initialize'));

  const steer1 = rpc(engine, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Stop and do X instead' });
  await settle(() => (engine.conn.prepare('SELECT state FROM turns WHERE id = ?').get(wake1) as { state: string }).state === 'stopped');
  live.state.holdInit = false;
  live.state.releaseInit();
  await Promise.all([wake1Run, steer1]);
  await settle(() => live.prompts.length === 1);
  await settle();

  expect(live.prompts).toHaveLength(1);
  // The steer is the whole turn (what follows the hand-over a new runner is given): the interrupted wake's mail is not folded into it.
  expect(live.prompts[0]?.split('\n\n---\n\n').at(-1)).toBe('Stop and do X instead');
  expect(live.calls).not.toContain('_session/steering');
  // The owner's steer answers the conversational card in text, so it is skipped; the approval card stays open for its click, and the chat keeps waiting on it.
  expect(engine.conn.prepare("SELECT item_key AS key, json_extract(payload_json, '$.state') AS state FROM items WHERE kind = 'question' ORDER BY ordinal").all())
    .toEqual([{ key: 'question:confirm', state: 'skipped' }, { key: 'question:deploy', state: 'open' }]);
  expect(engine.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(lead)).toEqual({ state: 'needs_user' });

  // Streaming on a steerable runner (`turn.prompted === true`): steering still cancels the wake instead of calling `_session/steering`.
  live.state.held = true;
  const wake2 = engine.conn.transaction(() => queue.append(lead, queue.store({ text: 'Second wake.' }, false, 'system'), false, 'system')).turnId;
  const wake2Run = runner.sent(lead);
  await settle(() => live.prompts.length === 2);

  const steer2 = rpc(engine, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Handle this now' });
  await settle(() => live.prompts.length === 3);
  live.state.held = false;
  live.state.release();
  await Promise.all([wake2Run, steer2]);
  await settle();

  expect(live.calls).not.toContain('_session/steering');
  expect(live.calls).toContain('session/cancel');
  expect(live.prompts.slice(1)).toEqual(['Second wake.', 'Handle this now']);
  expect(engine.conn.prepare('SELECT id, source, state, stop_reason AS reason FROM turns WHERE id IN (?, ?) ORDER BY id').all(wake1, wake2))
    .toEqual([
      { id: wake1, source: 'system', state: 'stopped', reason: 'steered' },
      { id: wake2, source: 'system', state: 'stopped', reason: 'steered' },
    ]);
});

test('a large blob-backed mail body is resolved from BlobStore and delivered in full on wake', async () => {
  const live = heldRunner();
  const { report, unread } = await wiredLead(live.spawn);
  const largeBody = `Report start\n${'x'.repeat(4000)}\nReport end`;
  report(largeBody);
  await settle(() => live.prompts.length === 1);
  await settle();

  expect(live.prompts).toHaveLength(1);
  expect(live.prompts[0]).toContain(largeBody);
  expect(unread()).toEqual({ n: 0 });
});

test('WakeScheduler drops report mail from already-ended runs without waking Lead, while keeping live reports and non-reports', async () => {
  const { conn, scheduler, prompts, settle: drain } = harness();
  const classify = conn.prepare("UPDATE agent_mail SET event_key = 'lead:' || printf('%064x', id) WHERE kind = 'report' AND event_key IS NULL");
  conn.prepare("INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES ('r-closed', 'lead', 'Done run', '{}', 'completed', 1, 2, 2)").run();
  conn.prepare("INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, created_at, updated_at, ended_at) VALUES ('d-closed', 'r-closed', 't1', 'agent', 'build', 1, 'ended', 1, 2, 2)").run();
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, parent_session_id, title, state, created_at, updated_at, ended_at) VALUES ('w-closed', 'Coder', 'claude', 'd-closed', 'lead', 'Task', 'closed', 1, 2, 2)").run();

  // Stale reports (resolved via agent_mail.run_id or sender's dispatch -> run) are marked read with no wake.
  conn.prepare("INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, created_at) VALUES ('r-closed', 'w-closed', 'lead', 'report', 'Late report by run_id', 3)").run();
  conn.prepare("INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, created_at) VALUES (NULL, 'w-closed', 'lead', 'report', 'Late report by dispatch', 4)").run();
  classify.run();
  scheduler.notify('lead');
  await drain();
  expect(prompts).toEqual([]);
  expect(unread(conn)).toEqual({ n: 0 });

  // Mix of a stale closed-run report, a live open-run report, and a non-report message: only the latter two wake Lead.
  conn.prepare("INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, created_at) VALUES ('r-closed', 'w-closed', 'lead', 'report', 'Stale report', 5)").run();
  conn.prepare("INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, created_at) VALUES ('r1', NULL, 'lead', 'report', 'Live report', 6)").run();
  conn.prepare("INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, created_at) VALUES ('r-closed', 'w-closed', 'lead', 'reminder', 'Follow-up note', 7)").run();
  classify.run();
  scheduler.notify('lead');
  await drain();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Live report');
  expect(prompts[0]).toContain('Follow-up note');
  expect(prompts[0]).not.toContain('Stale report');
  expect(unread(conn)).toEqual({ n: 0 });
});

test('a committed completion wakes the primary once and leaves legacy reports as history', async () => {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-wakes-'));
  const blobs = new BlobStore(dir);
  const dispatcher = new EventDispatcher(conn, blobs, listeners(conn, blobs));
  seedPrimaryLead(conn, 'lead', { state: 'open' });
  conn.db.exec(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, created_at, updated_at) VALUES ('s1', 'm1', 'Parser', 1, 'docs', 'in-place', 1, 1);`);
  const inPlace: Workflow = { ...workflow('docs'), id: 'wf-in-place', slug: 'in-place', usesWorktree: false };
  const woken: string[] = [];
  const scheduler = new WakeScheduler(conn, {
    busy: () => false,
    deliver: (_session, prompt, mailIds) => {
      woken.push(prompt);
      conn.prepare('UPDATE agent_mail SET read_at = 9 WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(mailIds));
      return Promise.resolve('delivered');
    },
  }, { read: () => '' });
  const pipeline = new PipelineCoordinator({
    conn, blobs, steps: scriptedAdapters().adapters, mergeQueue: idleMergeQueue(),
    worktrees: { project: { mainBranch: 'main' }, recover: async () => undefined, removeForRun: async () => undefined, buildFor: () => null, mergedBuildOf: () => null, stopMilestoneSetups: () => undefined } as never,
    release: { notes: () => Promise.resolve({ notes: '', version: '1.0.0' }), check: () => Promise.resolve(), publish: { publish: () => Promise.resolve({ version: '1.0.0', commitId: null }) } },
    settled: () => Promise.resolve(),
    snapshots: () => ({
      workflows: { workflows: [inPlace], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
      quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null,
    }),
  });
  made.push({ remove: async () => {
    await pipeline.close();
    await dispatcher.drain();
    scheduler.close();
    rmSync(dir, { recursive: true, force: true });
  } });
  conn.db.exec("INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) VALUES ('lead', 'report', 'Legacy', 1)");
  scheduler.recover();

  await pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: 's1' as SliceId, leadSessionId: 'lead' as SessionId });
  await settle(() => sliceRow(conn, 's1').state === 'completed');
  expect(woken).toEqual([]);
  expect(conn.prepare("SELECT state FROM event_deliveries WHERE listener = 'lead'").all()).toEqual([{ state: 'pending' }]);
  dispatcher.start();
  await settle(() => woken.length === 1);
  expect(conn.prepare("SELECT ended_at IS NOT NULL AS closed FROM runs WHERE slice_id = 's1'").get()).toEqual({ closed: 1 });
  expect(woken).toEqual([expect.stringContaining('[report from Relay] Slice "Parser" completed')]);
  expect(woken[0]).not.toContain('Legacy');
  expect(conn.prepare("SELECT state FROM event_deliveries WHERE listener = 'lead'").all()).toEqual([{ state: 'delivered' }]);
  expect(conn.prepare('SELECT body FROM agent_mail WHERE read_at IS NULL').all()).toEqual([{ body: 'Legacy' }]);
  expect(unread(conn)).toEqual({ n: 1 });
});

const claims = (conn: SqlConnection): unknown => conn.prepare('SELECT DISTINCT wake_turn_id AS turn, read_at IS NULL AS unread FROM agent_mail').all();

test('a wake claims its exact mail for its turn: read only as that turn finishes, 50 at a time', async () => {
  const live = heldRunner();
  const { engine, lead, unread } = await wiredLead(live.spawn);
  for (let n = 1; n <= 51; n += 1) reportMail(engine.conn, lead, `Note ${n}.`, n);

  live.state.held = true;
  await settle(() => live.prompts.length === 1);
  const turn = (engine.conn.prepare("SELECT id FROM turns WHERE source = 'system' AND state = 'running'").get() as { id: number }).id;
  expect(engine.conn.prepare('SELECT count(*) AS n FROM agent_mail WHERE wake_turn_id = ?').get(turn)).toEqual({ n: 50 });
  expect(unread()).toEqual({ n: 51 });

  live.state.held = false;
  live.state.release();
  await settle(() => (unread() as { n: number }).n === 0);
  expect(live.prompts).toHaveLength(2);
  expect(live.prompts[1]).toContain('1 new message:');
});

test('wake claims survive two queued wakes folding into one turn, and a stopped wake releases them unread', async () => {
  const live = heldRunner();
  const { engine, lead, queue, runner, unread } = await wiredLead(live.spawn);
  let sequence = 0;
  const wake = (body: string): number => {
    const mail = [reportMail(engine.conn, lead, body, ++sequence)];
    return engine.conn.transaction(() => queue.append(lead, queue.store({ text: body }, false, 'system'), false, 'system', mail)).turnId;
  };

  live.state.held = true;
  const first = wake('One.');
  wake('Two.');
  const run = runner.sent(lead);
  await settle(() => live.prompts.length === 1);
  expect(claims(engine.conn)).toEqual([{ turn: first, unread: 1 }]);

  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  await run;
  await settle();
  expect(claims(engine.conn)).toEqual([{ turn: null, unread: 1 }]);
  expect(unread()).toEqual({ n: 2 });
});

test('a wake its runner cancels stays unread and counts no failure', async () => {
  const live = heldRunner();
  const { engine, lead, queue, runner } = await wiredLead(live.spawn);
  const id = reportMail(engine.conn, lead, 'Done.', 1);
  live.state.stopReason = 'cancelled';
  await expect(wakeDelivery(engine.conn, queue, runner)(lead, 'Done.', [id])).resolves.toBe('interrupted');
  expect(claims(engine.conn)).toEqual([{ turn: null, unread: 1 }]);
});

test('restart releases an interrupted claim and skips legacy reports, archived chats and reports addressed to another chat', async () => {
  const { conn, scheduler, prompts, settle: run } = harness();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, archived_at, created_at, updated_at) VALUES
    ('old', 'Lead history', 'claude', 'open', 1, 1, 1), ('other', 'Helper', 'claude', 'idle', NULL, 1, 1);
    INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (90, 'lead', 90, 'system', 'queued', 1);
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, event_key) VALUES
      ('lead', 'report', 'Old', 1, NULL), ('lead', 'report', 'Held', 1, 'slice-held:s1:1'),
      ('old', 'reminder', 'Left', 1, NULL), ('lead', 'reminder', 'Due', 1, NULL),
      ('other', 'reminder', 'Scoped', 1, NULL);`);
  conn.db.exec(`INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, event_key, wake_turn_id) VALUES
    ('other', 'report', 'Wrong chat', 1, 'lead:' || printf('%064x', 1), NULL),
    ('lead', 'report', 'Kept', 1, 'lead:' || printf('%064x', 2), 90)`);
  scheduler.recover();
  scheduler.recover();
  await run();
  expect(prompts.toSorted()).toEqual(['Due', 'Scoped'].map(note => `You have 1 new message:\n\n[reminder from Relay] ${note}`));
  conn.prepare('DELETE FROM turns WHERE id = 90').run();
  scheduler.notify('lead');
  await run();
  expect(prompts.at(-1)).toContain('Kept');
  expect(conn.prepare('SELECT body FROM agent_mail WHERE read_at IS NULL ORDER BY id').all().map(row => row.body))
    .toEqual(['Old', 'Held', 'Left', 'Wrong chat']);
});

test('a sharp context fall between turns counts one automatic compaction, unless a switch explains it', () => {
  const conn = dispatchProject();
  let at = 10;
  const records = new SessionRecords(conn, {} as BlobStore, { sessionId: 'lead', agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null }, () => (at += 10));
  const turn = (used: number): unknown => {
    records.finishTurn(records.startTurn('owner'), { state: 'done', stopReason: 'end_turn', usage: null }, { promptStartedAt: at, context: { used, size: 200_000 } });
    return (conn.prepare("SELECT auto_compactions AS n FROM sessions WHERE id = 'lead'").get() as { n: number }).n;
  };

  expect([turn(150_000), turn(120_000), turn(60_000), turn(30_000)]).toEqual([0, 0, 1, 1]); // a fall from a small context is none

  turn(160_000);
  conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES ('lead', 'model_switch:1', 1, 'model_switch', '{}', ?1, ?1)`).run((at += 1));
  expect(turn(40_000)).toBe(1); // a manual compaction or move is already recorded
});

test('a chat other than Lead is woken by a report only under a whole conversation delivery key', async () => {
  const { conn, scheduler, prompts, settle } = harness();
  conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('side', 'Chat', 'claude', 'idle', 1, 1)");
  const add = conn.prepare("INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, event_key) VALUES ('side', 'report', ?, 1, ?)");
  add.run('Cut key', 'conversation:abc');
  add.run('Lead key', `lead:${'a'.repeat(64)}`);
  add.run('Playbook done', `conversation:${'b'.repeat(64)}`);
  scheduler.notify('side');
  await settle();
  expect(prompts).toEqual([expect.stringMatching(/1 new message:[\s\S]*Playbook done/)]);
});

test.each(['discarded_at', 'handed_off_at', 'locked_for_lead_at'])('mail already addressed to a pairing chat does not wake it once %s is set', async (locked) => {
  const { conn, scheduler, prompts, settle } = harness();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('pair', 'Chat', 'claude', 'idle', 1, 1);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('pair', 1)`);
  const add = conn.prepare("INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, event_key) VALUES ('pair', 'report', ?, 1, ?)");
  add.run('Before', `conversation:${'a'.repeat(64)}`);
  scheduler.notify('pair');
  await settle();
  expect(prompts).toHaveLength(1);

  add.run('After', `conversation:${'b'.repeat(64)}`);
  conn.prepare(`UPDATE worktree_sessions SET ${locked} = 2`).run();
  scheduler.notify('pair');
  await settle();
  expect(prompts).toHaveLength(1);
  expect(unread(conn)).toEqual({ n: 1 });

  // Only the lock for Lead ever lifts: the mail kept meanwhile is then delivered.
  if (locked !== 'locked_for_lead_at') return;
  conn.prepare('UPDATE worktree_sessions SET locked_for_lead_at = NULL').run();
  scheduler.notify('pair');
  await settle();
  expect(prompts).toEqual([expect.stringContaining('Before'), expect.stringContaining('After')]);
  expect(unread(conn)).toEqual({ n: 0 });
});
