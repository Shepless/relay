import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { backfillBlobSearch, BlobStore, ItemPayloads, searchChatItems } from '../index';
import { count, migratedProjectDb, seedProject } from '../project/fixture';
import { plainConnection } from '../roadmap/fixture';
import { indexInlineMessages } from './search';

/** A message too large to keep inline (the default limit is 4096 bytes), so it is held in blobs/. */
const blobMessage = (text: string): string => JSON.stringify({ text: `${text} ${'padding '.repeat(600)}` });

let dir = '';
let blobs: BlobStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-search-'));
  blobs = new BlobStore(join(dir, 'blobs'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Prose padding every seeded message ends with, so each is about 500 bytes and a one-letter search matches them all. */
const PROSE = ` lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore
  magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.
  Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint
  occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.`;

/** `n` inline messages of about 500 bytes in chat `session` from item id `firstId`, every 100th about the deploy, the rest
 * chatter. */
function seedChat(db: DatabaseSync, session: string, firstId: number, n: number): void {
  db.prepare(`WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < ?)
    INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    SELECT ? + n, ?, 'k' || n, n, CASE n % 2 WHEN 0 THEN 'user_message' ELSE 'assistant_message' END,
      json_object('text', CASE n % 100 WHEN 0 THEN 'the deploy of release ' || n ELSE 'routine chatter number ' || n END
        || ?), n, n FROM k`)
    .run(n, firstId - 1, session, PROSE);
}

/** Adds an empty message item (for `ItemPayloads` to fill) to chat `session`. */
function addMessage(db: DatabaseSync, id: number, session: string, ordinal: number): void {
  db.prepare("INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'assistant_message', 1, 1)")
    .run(id, session, `m${id}`, ordinal);
}

test('a 10,000-item chat is searched, blob-held messages included, in 2 indexed queries', async () => {
  const db = migratedProjectDb();
  seedProject(db);
  seedChat(db, 'lead', 1_000, 10_000);
  db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('other', 'Coder', 'codex', 'open', 1, 1)");
  seedChat(db, 'other', 20_000, 2_000); // another chat saying the same things
  const conn = plainConnection(db);
  indexInlineMessages(conn);
  const payloads = new ItemPayloads(conn, blobs);
  addMessage(db, 50_000, 'lead', 10_001);
  addMessage(db, 50_001, 'lead', 10_002);
  payloads.write(50_000, blobMessage('the deploy rolled back'));
  payloads.write(50_001, JSON.stringify({ text: 'deploy streaming' }), { streaming: true }); // a tick: not indexed yet
  expect(count(db, 'item_blobs', 'item_id = 50000')).toBe(1);

  // A first keystroke: one letter, matching every message of the chat.
  const all = await withinBudget(db, { maxQueries: 2 }, (counted) =>
    searchChatItems(plainConnection(counted), 'lead', 'L', 5));
  expect(all.total).toBe(10_000); // not the other chat's, nor the streaming one
  expect(all.matches.map((m) => m.ordinal)).toEqual([10_000, 9_999, 9_998, 9_997, 9_996]);
  const found = searchChatItems(conn, 'lead', 'DEPLOY "release', 5);
  expect(found.total).toBe(100); // the chat's 100 deploy messages
  expect(found.matches.map((m) => m.ordinal)).toEqual([10_000, 9_900, 9_800, 9_700, 9_600]);
  expect(found.matches[0]?.snippet).toMatch(/^the deploy of release 10000 lorem/);

  payloads.write(50_001, JSON.stringify({ text: 'deploy streamed' })); // its last write indexes it
  const older = searchChatItems(conn, 'lead', 'DEPLOY "release', 5, found.matches.at(-1)!.ordinal);
  expect([older.total, older.matches.length]).toEqual([found.total, 5]);
  expect(older.matches[0]!.ordinal).toBeLessThan(found.matches.at(-1)!.ordinal);
  const rolled = searchChatItems(conn, 'lead', 'deploy roll', 5);
  expect(rolled.matches.map((m) => m.itemId)).toEqual([50_000]);
  expect(searchChatItems(conn, 'lead', 'deploy streamed', 5).total).toBe(1);

  // No words (underscores alone are none to the index) means no queries; a full-text read without MATCH or rowid is still caught as a scan.
  for (const words of [' "*: ', ' ___ ']) {
    await withinBudget(db, { maxQueries: 0 }, (counted) => expect(searchChatItems(plainConnection(counted), 'lead', words, 5).total).toBe(0));
  }
  await expect(withinBudget(db, { maxQueries: 1 }, (counted) => counted.prepare("SELECT rowid FROM items_fts WHERE body LIKE '%x%'").all()))
    .rejects.toThrow(/full SCAN of items_fts/);
  db.close();
});

test('blob-held messages of a store upgraded to 004 are indexed once, then the backfill costs one lookup', async () => {
  const db = migratedProjectDb();
  seedProject(db);
  addMessage(db, 2, 'lead', 1);
  const conn = plainConnection(db);
  new ItemPayloads(conn, blobs).write(2, blobMessage('archived roadmap answer'), { indexSearch: false });
  expect(searchChatItems(conn, 'lead', 'archived', 5).total).toBe(0);

  backfillBlobSearch(conn, blobs);
  expect(searchChatItems(conn, 'lead', 'archived roadmap', 5).matches.map((m) => m.itemId)).toEqual([2]);
  await withinBudget(db, { maxQueries: 1 }, (counted) => backfillBlobSearch(plainConnection(counted), blobs));
  db.close();
});
