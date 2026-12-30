// Test-only: never imported by a program.
import type { EngineToServer, RpcHandlerMap, RpcInput, RpcName, RpcOutput } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineSession } from '../index';
import type { ChatTurns, Handovers } from './chat-handlers';

/** A session in the canonical id form, as migrated chats carry. */
export const LEAD_CHAT = '00000000-0000-4000-8000-000000000001';

interface TestEngine {
  readonly session: EngineSession;
  readonly conn: ReturnType<typeof openProjectDatabase>;
  readonly blobs: BlobStore;
  readonly dir: string;
  readonly sent: EngineToServer[];
  readonly closed: () => boolean;
  /** Drains the session (settling its exports and closing the database), then removes the project folder if it made it. */
  readonly remove: () => Promise<void>;
}

/**
 * An engine session on a fresh project folder, with every message it sends and whether it has closed. `goneBy`: the
 * message the IPC channel has closed by, which then throws like `process.send` does. `runner`: what runs its chats. `onCarryOn`: told of the owner's carry-ons. `existingDir`: an
 * existing project folder to open again, as a restarted engine does; its owner removes it. `handovers`: what hands its Lead chat over.
 */
export function testEngine(
  handlers: Partial<RpcHandlerMap> = {},
  goneBy?: EngineToServer['type'],
  runner?: (conn: ReturnType<typeof openProjectDatabase>, blobs: BlobStore) => ChatTurns,
  onCarryOn?: (subscriptionId?: string) => void,
  existingDir?: string,
  wakes?: { close(): void },
  handovers?: (conn: ReturnType<typeof openProjectDatabase>, blobs: BlobStore, recordsDir: string) => Handovers,
  githubRepo?: string | null,
  pipeline?: ConstructorParameters<typeof EngineSession>[0]['pipeline'],
): TestEngine {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'relay-engine-'));
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const sent: EngineToServer[] = [];
  let closed = false;
  const recordsDir = join(dir, 'records');
  const send = (message: EngineToServer): void => {
    if (message.type === goneBy) throw new Error('Channel closed');
    sent.push(message);
  };
  const session = new EngineSession({
    conn, blobs, repoDir: dir, recordsDir, send, handlers, ...(onCarryOn ? { onCarryOn } : {}), ...(runner ? { runner: runner(conn, blobs) } : {}), ...(wakes ? { wakes } : {}), ...(handovers ? { handovers: handovers(conn, blobs, recordsDir) } : {}), ...(githubRepo === undefined ? {} : { githubRepo }), ...(pipeline ? { pipeline } : {}),
    version: '3.0.0', onClosed: () => (closed = true), now: () => 42,
  });
  const remove = async (): Promise<void> => {
    await session.drain().catch(() => undefined); // a `goneBy` session's drain throws once its channel has closed
    if (conn.db.isOpen) conn.db.close();
    if (existingDir === undefined) rmSync(dir, { recursive: true, force: true });
  };
  return { session, conn, blobs, dir, sent, closed: () => closed, remove };
}

let nextCall = 1000;

/** Calls procedure `name` through the session as the server would, and gives back its answer or throws its error. */
export async function rpc<N extends RpcName>(engine: Pick<TestEngine, 'session' | 'sent'>, name: N, input: RpcInput<N>): Promise<RpcOutput<N>> {
  const callId = nextCall++;
  await engine.session.receive({ type: 'rpc.call', callId, call: { name, input } });
  const reply = engine.sent.find((message) => (message.type === 'rpc.answer' || message.type === 'rpc.error') && message.callId === callId);
  if (reply?.type === 'rpc.answer') return reply.answer.output as RpcOutput<N>;
  throw new Error(reply?.type === 'rpc.error' ? reply.error.message : `No reply to ${name}`);
}

/**
 * A chat as the v2 migration leaves it: the primary Lead chat with one exchange, the owner's message inline and the
 * agent's answer too large to keep inline, so it sits in `blobs/`.
 */
export function seedMigratedChat(conn: ReturnType<typeof openProjectDatabase>, blobs: BlobStore, answer: string): void {
  const blob = blobs.put(JSON.stringify({ text: answer }));
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, is_primary_lead, state, created_at, updated_at)
      VALUES ('${LEAD_CHAT}', 'Lead', 'claude', 'Plan the views', 1, 'idle', 10, 20);
    INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (1, '${LEAD_CHAT}', 1, 'user', 'completed', 10);
    INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, hidden, created_at, updated_at) VALUES
      (1, '${LEAD_CHAT}', 1, 'i1', 1, 'user_message', '{"text":"Plan the views"}', 0, 10, 10),
      (2, '${LEAD_CHAT}', 1, 'i2', 2, 'reasoning', '{"text":"thinking"}', 0, 11, 11),
      (3, '${LEAD_CHAT}', 1, 'i3', 3, 'assistant_message', NULL, 0, 12, 12);
    INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (3, '${blob.hash}', ${blob.sizeBytes});`);
}
