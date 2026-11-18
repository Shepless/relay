import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { TraceJournal, TraceEvent, clipTitle, textStats } from '../trace/Trace';
import { fingerprint } from '../utils/Logger';

const tempDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-trace-'));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const lines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as TraceEvent);

suite('Run journal (Trace)', () => {
  const dirs: string[] = [];
  const journals: TraceJournal[] = [];
  const make = (opts: ConstructorParameters<typeof TraceJournal>[1] = {}, dir = tempDir()) => {
    dirs.push(dir);
    const j = new TraceJournal(dir, opts);
    journals.push(j);
    return j;
  };

  teardown(() => {
    for (const j of journals.splice(0)) { j.dispose(); }
    for (const d of dirs.splice(0)) { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test('live listeners get each event synchronously, with the envelope', () => {
    const j = make();
    const got: TraceEvent[] = [];
    const sub = j.onEvent(ev => got.push(ev));
    j.emit('turn.start', { sessionId: 's1', v: 9, seq: 99 });
    assert.strictEqual(got.length, 1, 'delivered before emit returns');
    assert.strictEqual(got[0].v, 1);
    assert.strictEqual(got[0].seq, 1, 'fields never override the envelope');
    assert.strictEqual(got[0].run, j.runId);
    assert.strictEqual(got[0].type, 'turn.start');
    assert.strictEqual(got[0].sessionId, 's1');
    assert.match(j.runId, /^[0-9a-f]{6}$/);
    // A throwing subscriber breaks nothing
    j.onEvent(() => { throw new Error('bad subscriber'); });
    assert.doesNotThrow(() => j.emit('turn.end'));
    assert.strictEqual(got.length, 2);
    sub.dispose();
    j.emit('turn.cancel');
    assert.strictEqual(got.length, 2, 'a disposed listener gets nothing');
  });

  test('batches writes on the timer; flushSync writes the rest as valid JSON Lines', async () => {
    const j = make({ flushMs: 50 });
    j.emit('a', { n: 1 });
    j.emit('b', { n: 2 });
    assert.ok(!fs.existsSync(j.currentFile), 'nothing written synchronously by emit');
    await sleep(200);
    assert.deepStrictEqual(lines(j.currentFile).map(e => e.type), ['a', 'b']);
    j.emit('c');
    j.flushSync();
    const all = lines(j.currentFile);
    assert.deepStrictEqual(all.map(e => e.seq), [1, 2, 3]);
    assert.match(nodePath.basename(j.currentFile), new RegExp(`^events-\\d{8}-${j.runId}\\.jsonl$`));
    for (const e of all) { assert.ok(!Number.isNaN(Date.parse(e.t))); }
  });

  test('the ring keeps the latest events, capped at its size', () => {
    const j = make({ ringSize: 2000 });
    for (let i = 0; i < 10_000; i++) { j.emit('tick', { i }); }
    const recent = j.recent();
    assert.strictEqual(recent.length, 2000);
    assert.strictEqual(recent[0].i, 8000);
    assert.strictEqual(recent.at(-1)!.i, 9999);
    assert.deepStrictEqual(j.recent(3).map(e => e.i), [9997, 9998, 9999]);
  });

  test('rotates to a new part file at maxFileBytes', async () => {
    const j = make({ maxFileBytes: 400 });
    const first = j.currentFile;
    for (let i = 0; i < 20; i++) { j.emit('fill', { pad: 'x'.repeat(40) }); }
    await j.flush();
    const files = fs.readdirSync(j.dir).sort();
    assert.ok(files.length > 1, `rotated: ${files.join(', ')}`);
    assert.ok(files.some(f => f.endsWith(`-${j.runId}-1.jsonl`)));
    for (const f of files) {
      assert.ok(fs.statSync(nodePath.join(j.dir, f)).size <= 400, `${f} within the cap`);
    }
    assert.notStrictEqual(j.currentFile, first);
    const total = files.flatMap(f => lines(nodePath.join(j.dir, f)));
    assert.deepStrictEqual(total.map(e => e.seq).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  });

  test('prune removes old and oversize files but spares recent ones', async () => {
    const dir = tempDir();
    const hour = 3600_000;
    const now = Date.now();
    const file = (name: string, ageMs: number, size: number) => {
      const p = nodePath.join(dir, name);
      fs.writeFileSync(p, 'x'.repeat(size));
      const t = new Date(now - ageMs);
      fs.utimesSync(p, t, t);
      return p;
    };
    const ancient = file('events-20200101-aaaaaa.jsonl', 20 * 24 * hour, 10);
    const oldBig = file('events-20261101-bbbbbb.jsonl', 5 * hour, 600);
    const midBig = file('events-20261102-cccccc-1.jsonl', 3 * hour, 300);
    const recentBig = file('events-20261118-dddddd.jsonl', 10 * 60_000, 900);
    const other = file('notes.txt', 30 * 24 * hour, 10);
    const j = make({ maxAgeMs: 14 * 24 * hour, maxTotalBytes: 1000, keepRecentMs: hour }, dir);
    const deleted = await j.prune();
    assert.deepStrictEqual(deleted.sort(), [ancient, midBig, oldBig].sort());
    assert.ok(fs.existsSync(recentBig), 'a file modified within the hour is never deleted');
    assert.ok(fs.existsSync(other), 'only event files are pruned');
  });

  test('write failures never throw and switch disk writing off', async () => {
    const parent = tempDir();
    const blocker = nodePath.join(parent, 'not-a-dir');
    fs.writeFileSync(blocker, 'a file where the folder should be');
    const j = make({ maxFailures: 5 }, nodePath.join(blocker, 'trace'));
    dirs.push(parent);
    for (let i = 0; i < 6; i++) {
      j.emit('e', { i });
      await assert.doesNotReject(j.flush());
    }
    assert.strictEqual(j.writing, false, 'off after 5 consecutive failures');
    assert.doesNotThrow(() => { j.emit('after'); j.flushSync(); j.dispose(); });
    assert.strictEqual(j.recent().at(-1)?.type, 'after', 'events still reach memory');
  });

  test('privacy: text is recorded as chars and fingerprint, never itself', () => {
    const j = make();
    const secret = 'SECRET-MARKER-7f3a9c the task text that must never reach disk';
    const stats = textStats(secret);
    assert.deepStrictEqual(stats, { chars: secret.length, hash: fingerprint(secret) });
    j.emit('handoff.request', { taskChars: stats.chars, taskHash: stats.hash, title: clipTitle(`run ${'y'.repeat(300)}\nsecond line`) });
    j.flushSync();
    const raw = fs.readFileSync(j.currentFile, 'utf8');
    assert.ok(!raw.includes('SECRET-MARKER'), 'the marker appears nowhere in the file');
    const [ev] = lines(j.currentFile);
    assert.strictEqual(ev.taskChars, secret.length);
    assert.strictEqual(ev.taskHash, fingerprint(secret));
    assert.strictEqual((ev.title as string).length, 120);
    assert.ok(!(ev.title as string).includes('second line'));
    assert.strictEqual(clipTitle('a\u0007b\u001bc'), 'abc', 'control characters stripped');
  });
});
