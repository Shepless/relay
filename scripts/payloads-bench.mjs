// Big payloads out of the chat rows (docs/plans/performance.md, "Owner's morning", item 6), measured: a made-up store
// of the same shape and size as the owner's wan-editor store (the counts and sizes of its items by kind, read on
// 2026-11-30), its size and the engine's start before and after the move. Never a copy of a real store.
//
//   npm run -s compile-tests && ELECTRON_RUN_AS_NODE=1 <VS Code or Electron> scripts/payloads-bench.mjs <empty folder> [scale]
//
// Needs a Node with node:sqlite (the one the tests run on). Writes only inside the folder it is given.
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const out = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "out");
const { StoreCore } = require(path.join(out, "runtime/store/StoreCore.js"));
const { JournalStore } = require(path.join(out, "runtime/store/JournalStore.js"));
const { Runtime } = require(path.join(out, "runtime/Runtime.js"));

const dir = path.resolve(process.argv[2] ?? "");
const scale = Number(process.argv[3] ?? 1);
if (!process.argv[2] || (fs.existsSync(dir) && fs.readdirSync(dir).length)) {
  console.error("Give an empty folder to make the store in.");
  process.exit(1);
}
fs.mkdirSync(dir, { recursive: true });
const store = path.join(dir, "relay.db");
const KB = 1024;
const n = (count) => Math.max(1, Math.round(count * scale));
const words = (chars, seed) => {
  const line = `${seed} src/editor/timeline/Track.tsx:120 "clip" \\ the words a tool prints back, line after line\n`;
  return line.repeat(Math.ceil(chars / line.length)).slice(0, chars);
};
const picture = (chars) => randomBytes(Math.floor((chars * 3) / 4)).toString("base64");

// What wan-editor's store holds, by kind (items, and characters of each), 2026-11-30
const shape = [
  // the owner's messages: pasted pictures (85 MB of 89), and their words
  ...[[14, 4.5 * 1024 * KB], [14, 1024 * KB], [27, 120 * KB]].map(([count, chars]) => ({ kind: "user_message", count: n(count), make: (i) => ({ text: `look at this ${i}`, images: [{ mimeType: "image/png", data: picture(chars) }] }) })),
  { kind: "user_message", count: n(636), make: (i) => ({ text: words(13 * KB, `ask ${i}`) }) },
  { kind: "user_message", count: n(636), make: (i) => ({ text: words(900, `ask ${i}`) }) },
  // steps: a picture read (the picture twice: what the chat shows, and the tool's own output)
  { kind: "tool_call", count: n(315), make: (i) => ((data) => ({ callId: `img${i}`, title: "Read shot.png", toolKind: "read", state: "completed", locations: [{ path: "/w/shot.png" }], content: [{ type: "content", content: { type: "image", data, mimeType: "image/png" } }], rawInput: { file_path: "/w/shot.png" }, runnerTool: "Read", rawOutput: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }] }))(picture(245 * KB)) },
  // steps with their output twice (the chat's copy and the tool's), by the sizes the store has
  ...[[80, 80 * KB], [300, 45 * KB], [8776, 9.5 * KB], [16152, 400]].map(([count, chars]) => ({ kind: "tool_call", count: n(count), make: (i) => ((text) => ({ callId: `t${chars}-${i}`, title: "Run npm test", toolKind: "execute", state: "completed", content: [{ type: "content", content: { type: "text", text } }], rawInput: { command: "npm test" }, runnerTool: "Bash", rawOutput: text }))(words(chars, `out ${i}`)) })),
  { kind: "reasoning", count: n(5521), make: (i) => ({ text: words(1600, `thought ${i}`) }) },
  { kind: "assistant_message", count: n(3228), make: (i) => ({ text: words(970, `reply ${i}`) }) },
  { kind: "summary", count: n(1113), make: (i) => ({ text: words(1500, `summary ${i}`) }) },
  { kind: "notice", count: n(1096), make: () => ({ noticeKind: "turn_failed", text: words(250, "notice") }) },
  { kind: "edits", count: n(372), make: (i) => ({ files: [{ path: `src/f${i}.ts`, added: 3, removed: 1 }], text: words(800, "edits") }) },
];

const sizeOf = (names) => names.reduce((sum, name) => sum + (fs.existsSync(path.join(dir, name)) ? fs.statSync(path.join(dir, name)).size : 0), 0);
const folderBytes = (folder) => (fs.existsSync(folder) ? fs.readdirSync(folder).reduce((sum, name) => sum + fs.statSync(path.join(folder, name)).size, 0) : 0);
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

// 1. The store as Relay wrote it before: everything in the rows
{
  const core = new StoreCore({ path: store });
  const journal = new JournalStore(core);
  const sessions = 600;
  for (let s = 0; s < sessions; s++) {
    journal.createSession({ id: `s${s}`, agentName: "Coder", runnerKind: "generic", cwd: dir });
  }
  let written = 0;
  const all = shape.flatMap((part) => Array.from({ length: part.count }, (_, i) => [part, i]));
  // (mixed through the chats as a store fills: no kind all together)
  all.sort(() => Math.random() - 0.5);
  for (let start = 0; start < all.length; start += 500) {
    core.transaction(() => {
      for (const [part, i] of all.slice(start, start + 500)) {
        journal.upsertItem({ sessionId: `s${written++ % sessions}`, kind: part.kind, payload: part.make(i) });
      }
    });
  }
  // (and one long chat, to time its opening: 360 steps of the store's usual size, with a reply after every ninth)
  journal.createSession({ id: "long", agentName: "Coder", runnerKind: "generic", cwd: dir });
  core.transaction(() => {
    for (let i = 0; i < 360; i++) {
      journal.upsertItem({ sessionId: "long", kind: "tool_call", payload: shape.find((part) => part.kind === "tool_call" && part.count === n(8776)).make(100000 + i) });
      if (i % 9 === 8) {
        journal.upsertItem({ sessionId: "long", kind: "assistant_message", payload: { text: words(970, `reply ${i}`) } });
      }
    }
  });
  core.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  core.close();
  console.log(`made: ${written} items, and a chat of 360 steps`);
}

const logged = [];
const log = { info: (event, facts) => logged.push({ event, facts }), warn: (event, facts) => logged.push({ event, facts }) };
const open = () => new Runtime({ storePath: store, quiet: true, log, readFailedStarts: false, timing: { storeQuietMs: 500 } });
/** The engine's start, as the app waits for it: the store opened and brought forward, then `start`. */
const startTimes = async () => {
  const times = [];
  for (let run = 0; run < 3; run++) {
    const at = performance.now();
    const runtime = open();
    await runtime.start();
    times.push(performance.now() - at);
    await runtime.shutdown();
  }
  return times;
};

/** Opening the long chat as the app does (`slim`) and as a chat read whole: ms, median of 7, and the files read. */
const chatOpen = async () => {
  const runtime = open();
  await runtime.start();
  const blobs = runtime.journal.blobs;
  const time = async (slim) => {
    const times = [];
    let bytes = 0;
    for (let run = 0; run < 7; run++) {
      const at = performance.now();
      const answer = await runtime.request("session.transcript", { sessionId: "long", ...(slim ? { slim: true } : {}) });
      times.push(performance.now() - at);
      bytes = JSON.stringify(answer).length;
    }
    return { ms: Math.round(median(times) * 10) / 10, kb: Math.round(bytes / 1024) };
  };
  blobs.reads = 0;
  const result = { app: await time(true), whole: await time(false), filesRead: blobs.reads };
  await runtime.shutdown();
  return result;
};

const before = { store: sizeOf(["relay.db", "relay.db-wal"]), start: await startTimes(), chat: await chatOpen() };
console.log(`before: store ${mb(before.store)}; start ${before.start.map((ms) => ms.toFixed(0)).join(", ")} ms; open the 360-step chat ${JSON.stringify(before.chat)}`);

// 2. The move, as the engine does it a moment after its start
const runtime = open();
await runtime.start();
const at = performance.now();
// (the engine's wait for a quiet moment holds nothing open: the bench keeps itself alive meanwhile)
const alive = setInterval(() => undefined, 1000);
const tidied = await runtime.tidyPayloads();
clearInterval(alive);
const tookMs = performance.now() - at;
await runtime.shutdown();
const reclaim = logged.find((line) => line.event === "store.space_reclaimed")?.facts;
const after = { store: sizeOf(["relay.db", "relay.db-wal"]), blobs: folderBytes(path.join(dir, "blobs")), files: fs.readdirSync(path.join(dir, "blobs")).length, start: await startTimes(), chat: await chatOpen() };
console.log(JSON.stringify({ tidied, moveAndReclaimMs: Math.round(tookMs), reclaim }));
console.log(`after: store ${mb(after.store)} (${((1 - after.store / before.store) * 100).toFixed(0)}% smaller); files ${after.files}, ${mb(after.blobs)}; start ${after.start.map((ms) => ms.toFixed(0)).join(", ")} ms`);
console.log(`open the 360-step chat: before ${JSON.stringify(before.chat)}, after ${JSON.stringify(after.chat)}`);
console.log(`start, median: before ${median(before.start).toFixed(0)} ms, after ${median(after.start).toFixed(0)} ms`);
