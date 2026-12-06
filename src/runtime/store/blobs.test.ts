// test-seconds: 10
import * as assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import realFs from 'node:fs';
import * as path from 'node:path';
import type { Item, Session } from '../../shared/contracts/journal';
import { chatHistory } from '../sessions/history';
import { TestWorld } from '../testing/harness';
import { BLOB_KEY, Blobs, ORPHAN_AGE_MS, SAME_KEY, TEXT_OVER, sameOutputOf, splitPayload } from './Blobs';
import { JournalStore } from './JournalStore';
import { MOVED_KEY, movePayloads, payloadsMoved, reclaimSpace, sweepBlobs } from './payloadMove';
import { StoreCore } from './StoreCore';

/**
 * Big payloads out of the chat rows (docs/plans/performance.md, "Owner's morning", item 6): a pasted picture and a
 * long tool output are kept as files beside the store, the row keeps a reference, every reader that shows or sends
 * them gets them back whole through `JournalStore.full`, and rows written before are moved in the background.
 */
const MB = 1024 * 1024;
/** A picture as a message carries it: base64 of `bytes` random bytes (no two alike). */
const picture = (bytes: number) => randomBytes(bytes).toString('base64');
/** A tool's long output: lines of words, with the characters JSON escapes. */
const output = (chars: number, seed = 'out') => {
  const line = `${seed}: "quoted" \\ path/to/file.ts:12 — all the words a tool prints\n`;
  return line.repeat(Math.ceil(chars / line.length)).slice(0, chars);
};
const imageCall = (callId: string, data: string) => ({
  callId,
  title: 'Read shot.png',
  toolKind: 'read',
  state: 'completed',
  locations: [{ path: '/p/shot.png' }],
  content: [{ type: 'content', content: { type: 'image', data, mimeType: 'image/png' } }],
  rawInput: { file_path: '/p/shot.png' },
  runnerTool: 'Read',
  rawOutput: [{ type: 'image', source: { type: 'base64', data, media_type: 'image/png' } }],
});
const textCall = (callId: string, text: string, command?: string) => ({
  callId,
  title: command ? `Run ${command.split('\n')[0]}` : 'Read big.log',
  toolKind: command ? 'execute' : 'read',
  state: 'completed',
  content: [{ type: 'content', content: { type: 'text', text } }],
  rawInput: command ? { command } : { file_path: '/p/big.log' },
  rawOutput: text,
});
const fileBytes = (dir: string, names: string[]) => names.reduce((sum, name) => sum + (fs.existsSync(path.join(dir, name)) ? fs.statSync(path.join(dir, name)).size : 0), 0);
const storeBytes = (store: string) => fileBytes(path.dirname(store), ['relay.db', 'relay.db-wal']);

suite('Big payloads out of the chat rows', function () {
  this.timeout(120000);
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.shutdown());

  const blobsOf = () => fs.readdirSync(path.join(world.dir, 'blobs')).filter((name) => !name.startsWith('.'));

  test('a store of the real shape (4 MB pictures, 1 MB outputs, many small items) shrinks by more than 80% once its rows are moved and the room given back', async () => {
    const core = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(core);
    // (written as Relay wrote rows before: no files)
    core.transaction(() => {
      for (let chat = 0; chat < 6; chat++) {
        const sessionId = `s${chat}`;
        journal.createSession({ id: sessionId, agentName: 'Lead', runnerKind: 'fake' });
        journal.upsertItem({ sessionId, kind: 'user_message', payload: { text: `look at this ${chat}`, images: [{ mimeType: 'image/png', data: picture(3 * MB) }] } });
        for (let step = 0; step < 4; step++) {
          journal.upsertItem({ sessionId, kind: 'tool_call', payload: textCall(`c${chat}-${step}`, output(MB, `${chat}-${step}`)) });
        }
        for (let small = 0; small < 300; small++) {
          journal.upsertItem({ sessionId, kind: small % 3 ? 'assistant_message' : 'tool_call', payload: small % 3 ? { text: `a reply, line ${small}` } : textCall(`s${chat}-${small}`, output(600)) });
        }
      }
    });
    core.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = storeBytes(world.storePath);
    journal.blobs = new Blobs(path.join(world.dir, 'blobs'));
    const moved = await movePayloads({ core, blobs: journal.blobs, stopped: () => false, pause: async () => undefined });
    // (the pictures and long outputs, and each small step whose output is kept once)
    assert.deepEqual([moved.done, moved.moved], [true, 6 * (5 + 100)]);
    assert.equal(payloadsMoved(core), true);
    assert.equal(reclaimSpace(core), 'vacuumed', 'a store made with auto_vacuum none is rewritten once, in place');
    const after = storeBytes(world.storePath);
    assert.ok(after < before * 0.2, `${(before / MB).toFixed(1)} MB → ${(after / MB).toFixed(1)} MB`);
    assert.equal(core.get<{ auto_vacuum: number }>('PRAGMA auto_vacuum')?.auto_vacuum, 2, 'and is incremental from then on');
    // (the next time there is room to give back, a step that frees only those pages)
    journal.blobs = undefined;
    journal.createSession({ id: 'more', agentName: 'Lead', runnerKind: 'fake' });
    journal.upsertItem({ sessionId: 'more', kind: 'tool_call', payload: textCall('big', output(10 * MB)) });
    core.run("DELETE FROM items WHERE session_id = 'more'");
    assert.equal(reclaimSpace(core), 'incremental');
    assert.ok(storeBytes(world.storePath) < after + MB);
    core.close();
  });

  test('every reader gives exactly what it gave before the move; lists and the Dashboard read no file; the agent is sent the same pictures', async () => {
    const runtime = world.open();
    const journal = runtime.journal;
    const blobs = journal.blobs as Blobs;
    const value = <T>(outcome: { ok: boolean; value?: T; detail?: string }): T => (assert.ok(outcome.ok, outcome.detail), outcome.value as T);
    const shot = picture(300 * 1024);
    const long = output(TEXT_OVER + 5000, 'long');
    const command = `cat <<'EOF'\n${output(TEXT_OVER + 10)}\nEOF`;
    // Rows as they were written before: everything in the row
    journal.blobs = undefined;
    const chat = journal.createSession({ id: 'chat', agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
    const turn = value(journal.createTurn({ sessionId: chat.id, source: 'user' }));
    journal.upsertItem({ sessionId: chat.id, turnId: turn.id, itemId: 'asked', kind: 'user_message', payload: { text: `see the picture ${JSON.stringify({ steps: [{ images: true }] })}`, images: [{ mimeType: 'image/png', data: shot }] } });
    journal.upsertItem({ sessionId: chat.id, turnId: turn.id, itemId: 'read', kind: 'tool_call', payload: imageCall('read', shot) });
    journal.upsertItem({ sessionId: chat.id, turnId: turn.id, itemId: 'log', kind: 'tool_call', payload: textCall('log', long) });
    journal.upsertItem({ sessionId: chat.id, turnId: turn.id, itemId: 'ran', kind: 'tool_call', payload: textCall('ran', 'ok', command) });
    journal.upsertItem({ sessionId: chat.id, turnId: turn.id, itemId: 'said', kind: 'assistant_message', payload: { text: 'Here is what I saw.' } });
    journal.upsertItem({ sessionId: chat.id, turnId: turn.id, itemId: 'sum', kind: 'summary', payload: { text: 'Looked at the picture.' } });
    journal.setTurnState(turn.id, 'running');
    journal.setTurnState(turn.id, 'ended');
    journal.blobs = blobs;
    // (a chat read whole is given each step as its row keeps it, and reads the step whole when it is unfolded: here, every one)
    const unfolded = (answer: unknown) => ((read) => ({ ...read, value: { ...read.value, items: read.value.items.map((item) => journal.full(item)) } }))(answer as { ok: true; value: { items: Item[] } });
    const readers = async () => ({
      transcript: unfolded(await runtime.request('session.transcript', { sessionId: chat.id })),
      slim: await runtime.request('session.transcript', { sessionId: chat.id, slim: true }),
      since: unfolded(await runtime.request('session.transcript', { sessionId: chat.id, afterUpdatedAt: 0 })),
      item: await runtime.request('session.item', { sessionId: chat.id, itemId: 'log' }),
      history: chatHistory(journal.listItems(chat.id), {}),
      note: runtime.sessions.noteFromRecords(chat.id),
      sessions: await runtime.request('sessions.list', {}),
      dashboard: await runtime.request('dashboard.get', {}),
    });
    const before = await readers();
    const rowBytes = () => runtime['core'].get<{ n: number }>("SELECT SUM(octet_length(payload_json)) AS n FROM items WHERE session_id = 'chat'")?.n ?? 0;
    const big = rowBytes();
    const moved = await movePayloads({ core: runtime['core'], blobs, stopped: () => false });
    assert.equal(moved.moved, 4, 'the message, the picture read, the long output and the long command');
    // Opening the chat reads its picture, and no step's file
    blobs.reads = 0;
    await runtime.request('session.transcript', { sessionId: chat.id });
    await runtime.request('session.transcript', { sessionId: chat.id, slim: true });
    assert.equal(blobs.reads, 2, 'the picture, once for each');
    assert.ok(rowBytes() < big / 20, `${big} → ${rowBytes()} bytes in the rows`);
    assert.equal(blobsOf().length, 3, 'one file for the picture (in the message and twice in the step), one for the output, one for the command');
    // Lists and the Dashboard read rows as they are, never a file
    blobs.reads = 0;
    await runtime.request('sessions.list', {});
    await runtime.request('dashboard.get', {});
    assert.equal(blobs.reads, 0);
    assert.deepEqual(await readers(), before);
    // A row keeps where its piece is and the start of a text
    const row = JSON.parse(runtime['core'].get<{ json: string }>("SELECT payload_json AS json FROM items WHERE item_id = 'log'")?.json ?? '{}') as { content: { content: { text: Record<string, unknown> } }[]; rawOutput: Record<string, unknown> };
    const ref = row.content[0].content.text;
    assert.deepEqual(Object.keys(ref).sort(), [BLOB_KEY, 'kind', 'preview', 'size'].sort());
    assert.equal(ref.preview, long.slice(0, 2000));
    // (and the step's own copy of its output, the same text, is kept once: a mark of how to make it)
    assert.deepEqual(row.rawOutput, { [SAME_KEY]: 'text' });
    // The message is sent to its agent again with its picture whole (as when a chat carries on after a limit)
    const runningTurn = value(journal.createTurn({ sessionId: chat.id, source: 'user' }));
    const promptFor = (runtime.sessions as unknown as { promptFor(sessionId: string, turn: unknown, live: unknown): { parts: { type: string; data?: string }[] } }).promptFor.bind(runtime.sessions);
    journal.upsertItem({ sessionId: chat.id, turnId: runningTurn.id, kind: 'user_message', payload: { text: 'again', images: [{ mimeType: 'image/png', data: shot }] } });
    const parts = promptFor(chat.id, runningTurn, { preambleDue: false });
    assert.deepEqual(parts.parts.filter((part) => part.type === 'image').map((part) => part.data === shot), [true]);
  });

  test('a new message with a picture is written to a file at once, and its agent is sent the picture whole', async () => {
    const runtime = await world.start();
    const outcome = await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
    assert.ok(outcome.ok);
    const opened: Session = outcome.value;
    const shot = picture(200 * 1024);
    const sent = runtime.sessions.send(opened.id, { source: 'user', text: JSON.stringify({ steps: [{ images: true }] }), images: [{ mimeType: 'image/png', data: shot }] });
    assert.ok(sent.ok);
    await runtime.sessions.settled(opened.id);
    const items = runtime.journal.listItems(opened.id);
    const said = items.find((item) => item.kind === 'assistant_message')?.payload.text;
    assert.equal(said, `images: ${createHash('sha256').update(shot).digest('hex')}`);
    const message = items.find((item) => item.kind === 'user_message') as Item;
    assert.equal((message.payload.images as Record<string, unknown>[])[0].data instanceof Object, true, 'the row holds a reference');
    assert.equal((runtime.journal.full(message).payload.images as { data: string }[])[0].data, shot);
    assert.equal(blobsOf().length, 1);
  });

  test('a crash part-way through the move loses nothing; files no row names are cleared later; the move carries on where it got to', async () => {
    const core = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(core);
    journal.createSession({ id: 's', agentName: 'Lead', runnerKind: 'fake' });
    const outputs = Array.from({ length: 12 }, (_, n) => output(TEXT_OVER + 100 * (n + 1), `o${n}`));
    outputs.forEach((text, n) => journal.upsertItem({ sessionId: 's', itemId: `i${n}`, kind: 'tool_call', payload: textCall(`c${n}`, text) }));
    const whole = journal.listItems('s');
    const blobs = new Blobs(path.join(world.dir, 'blobs'));
    journal.blobs = blobs;
    // The second batch's files are written, then Relay stops before its rows are
    let batches = 0;
    await assert.rejects(
      movePayloads({
        core,
        blobs,
        stopped: () => false,
        pause: async () => undefined,
        batch: 5,
        beforeRows: () => {
          batches += 1;
          if (batches === 2) {
            throw new Error('the power went');
          }
        },
      }),
      /the power went/,
    );
    assert.deepEqual(journal.listItems('s').map((item) => journal.full(item)), whole, 'every item as it was');
    assert.equal(JSON.parse(core.get<{ json: string }>('SELECT json FROM project_state WHERE key = ?', MOVED_KEY)?.json ?? '{}').done, false);
    assert.equal(blobsOf().length, 10, 'the first batch moved, the second batch\'s files written for rows not rewritten');
    // (and a write cut off mid-file leaves only a temporary file, never a file by a name a row could use)
    fs.writeFileSync(path.join(world.dir, 'blobs', '.tmp-cut-off'), 'half');
    // Started again: it carries on from the batch that was cut short
    const again = await movePayloads({ core, blobs, stopped: () => false, pause: async () => undefined, batch: 5 });
    assert.deepEqual([again.done, again.moved], [true, 7]);
    assert.deepEqual(journal.listItems('s').map((item) => journal.full(item)), whole);
    // A chat deleted leaves files no row names: cleared once they are an hour old, never one a row names
    core.run("DELETE FROM items WHERE item_id IN ('i0', 'i1')");
    const old = new Date(Date.now() - ORPHAN_AGE_MS - 60_000);
    for (const name of fs.readdirSync(blobs.dir)) {
      fs.utimesSync(path.join(blobs.dir, name), old, old);
    }
    assert.equal(await sweepBlobs({ core, blobs, stopped: () => false, now: Date.now(), pause: async () => undefined }), 3, 'two files and the cut-off one');
    assert.deepEqual(journal.listItems('s').map((item) => journal.full(item)), whole.slice(2));
    // A file used again by a new row is marked new, so a sweep under way does not take it
    fs.utimesSync(path.join(blobs.dir, blobsOf()[0]), old, old);
    journal.upsertItem({ sessionId: 's', itemId: 'again', kind: 'tool_call', payload: textCall('again', outputs[2]) });
    core.run("DELETE FROM items WHERE item_id <> 'again'");
    assert.equal(await sweepBlobs({ core, blobs, stopped: () => false, now: Date.now(), pause: async () => undefined }), 9);
    assert.deepEqual(journal.full(journal.getItem('s', 'again') as Item).payload.rawOutput, outputs[2]);
    core.close();
  });

  test('the same picture or output twice is one file, and a payload with nothing big is left as it is', () => {
    const core = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(core);
    journal.blobs = new Blobs(path.join(world.dir, 'blobs'));
    journal.createSession({ id: 's', agentName: 'Lead', runnerKind: 'fake' });
    const shot = picture(64 * 1024);
    const text = output(TEXT_OVER + 1);
    journal.upsertItem({ sessionId: 's', kind: 'user_message', payload: { text: 'one', images: [{ mimeType: 'image/png', data: shot }, { mimeType: 'image/png', data: shot }] } });
    journal.upsertItem({ sessionId: 's', kind: 'user_message', payload: { text: 'two', images: [{ mimeType: 'image/png', data: shot }] } });
    journal.upsertItem({ sessionId: 's', kind: 'tool_call', payload: imageCall('a', shot) });
    journal.upsertItem({ sessionId: 's', kind: 'tool_call', payload: textCall('b', text) });
    journal.upsertItem({ sessionId: 's', kind: 'tool_call', payload: textCall('c', text) });
    assert.equal(blobsOf().length, 2);
    assert.equal(fs.statSync(path.join(journal.blobs.dir, createHash('sha256').update(Buffer.from(shot, 'base64')).digest('hex'))).size, 64 * 1024, 'a picture is kept as its bytes');
    // (an update that merges keeps the reference of what it did not change, and makes no new file)
    journal.upsertItem({ sessionId: 's', itemId: journal.listItems('s')[4].itemId, kind: 'tool_call', payload: { state: 'failed' }, mode: 'merge' });
    assert.equal(blobsOf().length, 2);
    assert.equal(journal.full(journal.listItems('s')[4]).payload.rawOutput, text);
    // A message's own words are never moved, however long; nor a reply's; nor a short picture
    const words = output(TEXT_OVER * 2);
    const tiny = picture(1000);
    journal.upsertItem({ sessionId: 's', itemId: 'words', kind: 'user_message', payload: { text: words, images: [{ mimeType: 'image/png', data: tiny }] } });
    journal.upsertItem({ sessionId: 's', itemId: 'reply', kind: 'assistant_message', payload: { text: words } });
    assert.deepEqual(journal.getItem('s', 'words')?.payload, { text: words, images: [{ mimeType: 'image/png', data: tiny }] });
    assert.equal(journal.getItem('s', 'reply')?.payload.text, words);
    assert.equal(blobsOf().length, 2);
    // A store in memory keeps everything in its rows
    const memory = new JournalStore(new StoreCore({ path: ':memory:' }));
    assert.equal(memory.blobs, undefined);
    core.close();
  });

  test('a new file and its folder are flushed to disk before the row is written; a file already there is only touched', () => {
    const blobs = new Blobs(path.join(world.dir, 'flushed'));
    const { pieces } = splitPayload('tool_call', textCall('a', output(TEXT_OVER + 1)));
    const flushed: string[] = [];
    const fsync = realFs.fsyncSync;
    realFs.fsyncSync = (fd: number) => {
      flushed.push(realFs.fstatSync(fd).isDirectory() ? 'folder' : 'file');
      fsync(fd);
    };
    try {
      blobs.writeSync(pieces);
      assert.deepEqual(flushed, ['file', 'folder']);
      flushed.length = 0;
      blobs.writeSync(pieces);
      assert.deepEqual(flushed, []);
    } finally {
      realFs.fsyncSync = fsync;
    }
    assert.ok(blobs.has(pieces[0].ref[BLOB_KEY]));
  });

  test('a step\'s output is kept once: the same text, in a fence, or as blocks of its own; anything else as it is; made again exactly', () => {
    const core = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(core);
    journal.blobs = new Blobs(path.join(world.dir, 'blobs'));
    journal.createSession({ id: 's', agentName: 'Lead', runnerKind: 'fake' });
    const text = output(3000, 'kept once');
    const asContent = (shown: string) => [{ type: 'content', content: { type: 'text', text: shown } }];
    const cases: Record<string, Record<string, unknown>> = {
      same: { callId: 'a', content: asContent(text), rawOutput: text },
      fenced: { callId: 'b', content: asContent(`\`\`\`console\n${text}\n\`\`\``), rawOutput: text },
      blocks: { callId: 'c', content: asContent(text), rawOutput: [{ type: 'text', text }] },
      other: { callId: 'd', content: asContent(text), rawOutput: { output: text, exit: 0 } },
      inside: { callId: 'e', content: asContent(`${'a long preface that is no fence at all, '.repeat(3)}${text}`), rawOutput: text },
      short: { callId: 'f', content: asContent('ok'), rawOutput: 'ok' },
    };
    const marks = Object.fromEntries(Object.entries(cases).map(([name, payload]) => [name, sameOutputOf(payload)?.[SAME_KEY] ?? null]));
    assert.deepEqual(marks, { same: 'text', fenced: 'text', blocks: 'texts', other: null, inside: null, short: null });
    for (const [name, payload] of Object.entries(cases)) {
      journal.upsertItem({ sessionId: 's', itemId: name, kind: 'tool_call', payload });
      assert.deepEqual(journal.full(journal.getItem('s', name) as Item).payload, payload, name);
    }
    assert.ok((core.get<{ n: number }>("SELECT octet_length(payload_json) AS n FROM items WHERE item_id = 'same'")?.n ?? 0) < JSON.stringify(text).length + 200, 'the text once');
    // A later update of what the chat shows alone: the step's own output stays what it was
    journal.upsertItem({ sessionId: 's', itemId: 'same', kind: 'tool_call', payload: { content: asContent('changed') }, mode: 'merge' });
    assert.deepEqual(journal.full(journal.getItem('s', 'same') as Item).payload, { callId: 'a', content: asContent('changed'), rawOutput: text });
    core.close();
  });

  test('opening a chat of 360 steps reads no step\'s file; a step unfolded reads its own', async () => {
    const runtime = world.open();
    const journal = runtime.journal;
    const blobs = journal.blobs as Blobs;
    journal.createSession({ id: 'long', agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
    for (let n = 0; n < 360; n++) {
      journal.upsertItem({ sessionId: 'long', itemId: `step${n}`, kind: 'tool_call', payload: textCall(`c${n}`, output(10 * 1024, `s${n}`)) });
    }
    assert.equal(blobsOf().length, 360);
    blobs.reads = 0;
    const whole = ((await runtime.request('session.transcript', { sessionId: 'long' })) as unknown as { value: { items: Item[] } }).value;
    const slim = ((await runtime.request('session.transcript', { sessionId: 'long', slim: true })) as unknown as { value: { items: Item[] } }).value;
    await runtime.request('dashboard.get', {});
    await runtime.request('sessions.list', {});
    assert.equal(blobs.reads, 0);
    assert.deepEqual([whole.items.length, slim.items.length], [360, 360]);
    const unfolded = ((await runtime.request('session.item', { sessionId: 'long', itemId: 'step7' })) as unknown as { value: Item }).value;
    assert.equal(blobs.reads, 1);
    assert.equal(unfolded.payload.rawOutput, output(10 * 1024, 's7'));
  });

  test('what the engine does a moment after it starts: the rows moved, the files no row names cleared, and the room given back once nothing is written', async () => {
    const seed = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(seed);
    journal.createSession({ id: 'old', agentName: 'Lead', runnerKind: 'fake' });
    for (let n = 0; n < 12; n++) {
      journal.upsertItem({ sessionId: 'old', kind: 'user_message', payload: { text: `shot ${n}`, images: [{ mimeType: 'image/png', data: picture(MB) }] } });
    }
    const whole = journal.listItems('old');
    seed.close();
    const runtime = await world.start();
    const stray = path.join(world.dir, 'blobs', 'f'.repeat(64));
    fs.mkdirSync(path.dirname(stray), { recursive: true });
    fs.writeFileSync(stray, 'named by no row');
    const old = new Date(Date.now() - ORPHAN_AGE_MS - 60_000);
    fs.utimesSync(stray, old, old);
    const before = storeBytes(world.storePath);
    assert.deepEqual(await runtime.tidyPayloads(), { moved: 12, swept: 1, reclaimed: 'vacuumed' });
    assert.ok(storeBytes(world.storePath) < before / 5, `${before} → ${storeBytes(world.storePath)}`);
    assert.deepEqual(runtime.journal.listItems('old').map((item) => runtime.journal.full(item)), whole);
    assert.equal(world.events('store.payloads_moved').length, 1);
    // (at the next start there is nothing left to move, and no room to give back)
    assert.deepEqual(await runtime.tidyPayloads(), { moved: 0, swept: 0, reclaimed: 'none' });
  });

  test('the start is not held by the move: the engine starts, and a reply comes, while the rows written before are still being moved', async () => {
    // (a store with 40 MB of rows written before)
    const seed = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(seed);
    seed.transaction(() => {
      journal.createSession({ id: 'old', agentName: 'Lead', runnerKind: 'fake' });
      for (let n = 0; n < 40; n++) {
        journal.upsertItem({ sessionId: 'old', kind: 'tool_call', payload: textCall(`c${n}`, output(512 * 1024, `n${n}`)) });
      }
    });
    const whole = journal.listItems('old');
    seed.close();
    const startedAt = Date.now();
    const runtime = await world.start();
    const startMs = Date.now() - startedAt;
    assert.equal(payloadsMoved(runtime['core']), false, 'the start moved nothing');
    // The move runs, slowly here (a batch of 2 rows, a pause of 40 ms between), while the owner sends a message
    let replyAt = 0;
    let movedAt = 0;
    const moving = movePayloads({ core: runtime['core'], blobs: runtime.journal.blobs as Blobs, stopped: () => false, batch: 2, pause: () => new Promise((resolve) => setTimeout(resolve, replyAt ? 0 : 40)) }).then((done) => ((movedAt = Date.now()), done));
    const opened = await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
    assert.ok(opened.ok);
    const sentAt = Date.now();
    assert.ok(runtime.sessions.send(opened.value.id, { source: 'user', text: 'hello' }).ok);
    await runtime.sessions.settled(opened.value.id);
    replyAt = Date.now();
    assert.equal(runtime.journal.listItems(opened.value.id).find((item) => item.kind === 'assistant_message')?.payload.text, 'echo: hello');
    assert.equal(payloadsMoved(runtime['core']), false, 'the reply came while the move was still under way');
    const done = await moving;
    assert.deepEqual([done.done, done.moved], [true, 40]);
    assert.ok(movedAt > replyAt);
    assert.deepEqual(runtime.journal.listItems('old').map((item) => runtime.journal.full(item)), whole);
    assert.ok(startMs < 5000 && replyAt - sentAt < 5000, `start ${startMs} ms, reply ${replyAt - sentAt} ms`);
  });
});

