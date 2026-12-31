// A real engine restarted over the same `project.db` and `blobs/` after being killed at each point of a handover. A kill
// inside the commit leaves what a rollback leaves, so it is made by a statement that fails there.
import { seedPrimaryLead } from './fixture';
import type { SessionId } from '@relay-v3/contract';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { makeSessionDir, sessionRuntimeRoot, sweepSessionRuntime } from '../acp/runtime-dir';
import { tempRepo } from '../git/fixture';
import { assembleEngine, waitUntil } from '../pipeline/assembled.fixture';
import { keepMail } from '../pipeline/mail';
import { stageHandover } from './chat-items';
import { ChatReads } from './chat-reads';
import { commitHandover, conversationMark, reserveHandover, type Cutover } from './handover-cutover';
import { recoverHandovers } from './handover-recovery';
import { handoverEnvelope, snapshotRevision } from './handover-snapshot';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SOURCE = '00000000-0000-4000-8000-00000000000a' as SessionId;
const NEXT = '00000000-0000-4000-8000-00000000000b' as SessionId;
const REQUEST = '00000000-0000-4000-8000-0000000000f1';

/** An engine on a fresh project whose primary Lead chat has one exchange and a report it has not read. */
function project() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const prompts: string[] = [];
  /** A turn that never ends: the engine is killed under it. */
  const hang = { turns: false };
  const boot = () => {
    const engine = assembleEngine({
      root, repo,
      onTurn({ prompt }) {
        prompts.push(prompt);
        if (hang.turns) return new Promise<void>(() => undefined);
      },
    });
    // A killed engine's close fails on its closed database.
    cleanups.push(() => engine.close().catch(() => undefined));
    return engine;
  };
  const engine = boot();
  seedPrimaryLead(engine.conn, SOURCE, { model: 'opus', title: 'Lead' });
  engine.conn.db.exec(`INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('${SOURCE}', 1, 'owner', 'done', 1);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES ('${SOURCE}', 1, 'm', 1, 'user_message', '{"text":"Ship it"}', 1, 1)`);
  engine.conn.transaction(() => keepMail(engine.conn, {
    route: 'quick', eventKey: '1'.padStart(64, '0'), to: SOURCE, body: 'The build passed', at: 1,
  }));

  /** The restart, in the order `main.ts` recovers: then the host's snapshots are in and unread mail wakes its chat. */
  const restart = async (killed: ReturnType<typeof boot>) => {
    killed.crashClose();
    sweepSessionRuntime(sessionRuntimeRoot(root));
    const next = boot();
    recoverHandovers(next.conn, next.blobs);
    await next.coordinator.recover();
    next.scheduler.recover();
    return next;
  };
  return { root, engine, prompts, hang, restart };
}

type Engine = ReturnType<typeof project>['engine'];

const one = (engine: Engine, sql: string): unknown => engine.conn.db.prepare(sql).get();
const unread = (engine: Engine): unknown => one(engine, 'SELECT count(*) AS n FROM agent_mail WHERE read_at IS NULL');
const draftRevision = 0;

const guards = (engine: Engine) => ({ sessionId: SOURCE, draftRevision, busy: () => false, readBlob: (hash: string) => engine.blobs.read(hash), now: 100 });
const reserve = (engine: Engine) => reserveHandover(engine.conn, { ...guards(engine), requestId: REQUEST, previousRequestId: null });

/** The brief written and staged, long enough for `blobs/`, and never released: what the runner holds at its commit. */
function staged(engine: Engine): Cutover {
  const conversation = { focus: 'Ship it', decisions: 'x'.repeat(2500), deferredRejected: 'None known', preferences: 'Terse', openQuestions: 'None known' };
  const text = handoverEnvelope({ from: SOURCE, to: NEXT, capturedAt: 100, sourceOrdinal: 1, snapshot: {} as never, conversation });
  return {
    ...guards(engine), requestId: REQUEST, successorId: NEXT, mark: conversationMark(engine.conn, SOURCE),
    revision: snapshotRevision(engine.conn, SOURCE, 100), brief: stageHandover(engine.blobs, { from: SOURCE, capturedAt: 100, sourceMode: 'fork' }, text), sourceMode: 'fork',
  };
}

function killedInCommit(engine: Engine, event: string): void {
  const cutover = staged(engine);
  engine.conn.db.exec(`CREATE TEMP TRIGGER kill ${event} BEGIN SELECT raise(ABORT, 'killed'); END`);
  expect(() => commitHandover(engine.conn, cutover)).toThrow('killed');
}

test.each<[string, (engine: Engine) => void]>([
  ['before the brief is staged', () => undefined],
  ['after the brief is staged', (engine) => void staged(engine)],
  ['while the old chat is demoted', (engine) => killedInCommit(engine, 'BEFORE UPDATE OF is_primary_lead ON sessions')],
  ['while the addresses move', (engine) => killedInCommit(engine, 'BEFORE UPDATE ON agent_mail')],
])('a kill %s leaves the old chat as it was, with no orphan file, and its mail reaches it', async (_when, reach) => {
  const p = project();
  p.engine.conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, 1, 'question:ship', 2, 'question', '{"title":"Ship?","state":"open","questionKind":"approval"}', 1, 1)`).run(SOURCE);
  reserve(p.engine);
  p.engine.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, parent_session_id, title, state, created_at, updated_at)
    VALUES ('fork', 'Handover brief', 'claude', '${SOURCE}', 'Handover brief', 'open', 1, 1)`);
  const forkDir = makeSessionDir(sessionRuntimeRoot(p.root), 'relay-handover-');
  const halfWritten = join(p.root, 'blobs', 'half.tmp');
  reach(p.engine);
  // A write cut off midway, beside whatever was staged.
  p.engine.blobs.put('unreferenced');
  writeFileSync(halfWritten, 'half');

  const engine = await p.restart(p.engine);
  await waitUntil(() => (unread(engine) as { n: number }).n === 0);

  expect(one(engine, "SELECT session_id, payload_json ->> 'state' AS state FROM items WHERE kind = 'question'"))
    .toEqual({ session_id: SOURCE, state: 'open' });
  expect(one(engine, `SELECT agent_name, is_primary_lead AS lead, ended_at AS ended, archived_at AS archived FROM sessions WHERE id = '${SOURCE}'`))
    .toEqual({ agent_name: 'Lead', lead: 1, ended: null, archived: null });
  expect(one(engine, 'SELECT phase, reason FROM lead_handover')).toEqual({ phase: 'failed', reason: 'interrupted' });
  expect(one(engine, `SELECT count(*) AS n FROM sessions WHERE id = '${NEXT}' OR (id = 'fork' AND ended_at IS NULL)`)).toEqual({ n: 0 });
  expect(engine.blobs.list()).toEqual([]);
  expect([existsSync(forkDir), existsSync(halfWritten), readdirSync(sessionRuntimeRoot(p.root))]).toEqual([false, false, []]);
  expect(p.prompts).toHaveLength(1);
  expect(p.prompts[0]).toContain('The build passed');
  expect(p.prompts[0]).not.toContain('<handover-brief>');
});

test('a kill after the commit, before anyone is told, starts the successor with its brief and mail; a lost answer is not run twice', async () => {
  const p = project();
  reserve(p.engine);
  expect(commitHandover(p.engine.conn, staged(p.engine))).toBe('committed');

  const engine = await p.restart(p.engine);
  await waitUntil(() => (unread(engine) as { n: number }).n === 0);

  expect(p.prompts).toHaveLength(1);
  expect(p.prompts[0]).toContain('"focus":"Ship it"');
  expect(p.prompts[0]).toContain('The build passed');
  const reads = new ChatReads(engine.conn, (hash) => engine.blobs.read(hash));
  expect(reads.item(SOURCE).chat.handover).toMatchObject({ phase: 'committed', requestId: REQUEST, successorId: NEXT });
  expect(reads.item(NEXT).chat).toMatchObject({ isPrimaryLead: true, handover: { phase: 'idle', incoming: { from: SOURCE, sourceMode: 'fork' } } });
  expect(() => reserve(engine)).toThrow(expect.objectContaining({ reason: 'changed' }) as Error);
  expect(engine.blobs.list()).toHaveLength(1);
});

test('a kill during the successor\'s first prompt leaves the report unread, told again with the brief', async () => {
  const p = project();
  reserve(p.engine);
  commitHandover(p.engine.conn, staged(p.engine));
  p.hang.turns = true;
  p.engine.scheduler.notify(NEXT);
  await waitUntil(() => p.prompts.length === 1);
  expect(unread(p.engine)).toEqual({ n: 1 });
  p.hang.turns = false;

  const engine = await p.restart(p.engine);
  await waitUntil(() => (unread(engine) as { n: number }).n === 0);

  expect(p.prompts).toHaveLength(2);
  expect(p.prompts[1]).toContain('<handover-brief>');
  expect(p.prompts[1]).toContain('The build passed');
});

test('a kill after the turn that carried a report ended does not deliver it again', async () => {
  const p = project();
  reserve(p.engine);
  commitHandover(p.engine.conn, staged(p.engine));
  p.engine.scheduler.notify(NEXT);
  await waitUntil(() => (unread(p.engine) as { n: number }).n === 0);
  await waitUntil(() => !p.engine.chat.busy(NEXT) && !p.engine.scheduler.isDelivering(NEXT));

  const engine = await p.restart(p.engine);
  await new Promise(setImmediate);

  expect(engine.chat.busy(NEXT)).toBe(false);
  expect(p.prompts).toHaveLength(1);
});
