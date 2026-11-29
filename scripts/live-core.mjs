// The real run of Relay's new core (docs/plans/relay-core.md, "The nightly real run"): REAL agents build real slices
// of a frozen copy of a real project, through the engine exactly as the app runs it. Every test in `npm test` uses
// a scripted agent; this is what says whether a real one gets a slice to Merged.
//
// It spends the owner's allowance (one short build and one short check per slice), so it is never part of
// `npm test` and is run only with the owner's yes.
//
//   npm run compile && node scripts/live-core.mjs                       every scenario
//   node scripts/live-core.mjs straight dirty                            only these
//   node scripts/live-core.mjs --source ~/Development/some-project ...   another project (its slices: --slices file.json)
//   node scripts/live-core.mjs straight --dry --source <project> --records <its records folder>
//                                                                        no agent: only the frozen copy, the engine and
//                                                                        the baseline (the real install, the real tests)
//
// Scenarios: straight (two slices side by side), dirty (the folder changed by another tool before the merge), crash
// (the engine killed while a builder works), dependency (a slice adds a package), upgrade (a project in the old
// state: `.relay/` tracked, leftovers staged, the new core switched on afterwards), clash (two slices side by side
// that change the same lines: the second to merge is settled by its builder in its own copy).
//
// Safety: it never touches the owner's Relay (`~/.relay`, `~/.relay-dev`), a running app, or a project folder. Each
// scenario gets a throwaway Relay home and a frozen copy of the project (a local clone with its remote removed, so
// nothing can be pushed) under RELAY_LIVE_DIR (default: the system's temporary folder). The engine is the app's own
// bundle (dist/app-engine.js) run as a child of this script (scripts/live-core-engine.cjs); its agents are its
// children. What it measures is read from git and from the engine's store, never taken from an agent's word.
//
// Settings: LIVE_CODER_MODEL (sonnet), LIVE_CODER_EFFORT (low), LIVE_LEAD_MODEL (sonnet), LIVE_REVIEWER_MODEL and
// LIVE_REVIEWER_AGENT (as shipped unless set), LIVE_STUCK_MIN (10: a run with no sign of life for this long is stopped).

import { spawnSync, execFileSync, fork } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, openSync, appendFileSync, realpathSync, cpSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir, homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
try {
  await import("node:sqlite");
} catch {
  // (as the tests do: a Node that has node:sqlite; VS Code's own binary run as Node is the one the engine runs on)
  const code = process.env.RELAY_TEST_NODE ?? process.env.RELAY_TEST_VSCODE ?? "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
  if (process.env.RELAY_LIVE_AGAIN || !existsSync(code)) {
    console.error("This needs Node 22.13 or newer (node:sqlite).");
    process.exit(1);
  }
  const again = spawnSync(code, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", RELAY_LIVE_AGAIN: "1" }, stdio: "inherit" });
  process.exit(again.status ?? 1);
}
const { DatabaseSync } = await import("node:sqlite");

// ---- What was asked for -----------------------------------------------------------------------------

const SCENARIOS = ["straight", "dirty", "crash", "dependency", "upgrade", "clash"];
const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const has = (name) => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? false : (args.splice(at, 1), true);
};
const source = resolve((flag("source") ?? join(homedir(), "Development", "relay-sandbox-notes")).replace(/^~(?=\/)/, homedir()));
const slicesFile = flag("slices");
// (--records: a folder of Relay's records for the project, copied into the throwaway home first: its rules, how it is run, its plan)
const recordsFrom = flag("records");
const keep = has("keep");
// (--dry: everything up to the first build, which costs nothing: the frozen copy, the engine, the baseline, the plan)
const dry = has("dry");
const asked = args.filter((name) => name !== "all");
const unknown = asked.filter((name) => !SCENARIOS.includes(name));
if (unknown.length || !existsSync(join(source, ".git"))) {
  console.error(unknown.length ? `Unknown scenario: ${unknown.join(", ")}. They are: ${SCENARIOS.join(", ")}.` : `${source} is not a git repository.`);
  process.exit(1);
}
if (!existsSync(join(root, "dist", "app-engine.js")) || !existsSync(join(root, "dist", "mcp", "server.js"))) {
  console.error("Build Relay first: npm run compile");
  process.exit(1);
}
const scenarios = asked.length ? SCENARIOS.filter((name) => asked.includes(name)) : SCENARIOS;
const base = resolve(process.env.RELAY_LIVE_DIR ?? join(tmpdir(), "relay-live-core"));
const STUCK_MS = Number(process.env.LIVE_STUCK_MIN ?? 10) * 60_000;
const LIMIT_MS = Number(process.env.LIVE_LIMIT_MIN ?? 45) * 60_000;
// (never the owner's Relay, whatever the environment says)
for (const owned of [join(homedir(), ".relay"), join(homedir(), ".relay-dev")]) {
  if (base === owned || base.startsWith(`${owned}/`)) {
    console.error(`RELAY_LIVE_DIR is inside ${owned}: the real run never writes there.`);
    process.exit(1);
  }
}

// ---- The slices -------------------------------------------------------------------------------------

/**
 * Pocket Notes' slices: small, real, each proven by a test, and independent of each other. A project of its own
 * gives its own with --slices (the same shape: { test, straight: [..], dirty: [..], crash: [..], upgrade: [..] }).
 */
const NOTES = {
  name: "Pocket Notes",
  test: "node --test notes/",
  context: "Pocket Notes is a no-build, no-dependency browser app in `notes/` (open `notes/index.html`; test with `node --test notes/`). Logic lives in plain-data modules that work in both Node and the browser (see the `module.exports` / `root.PocketNotes` footer of `notes/notes.js`); `notes/app.js` is the only file that touches the DOM.",
  slices: {
    count: {
      file: "01-show-a-count-of-notes-in-the-heading.md",
      title: "Show a count of notes in the heading",
      outcome: "The heading says how many notes are in the list, so you can see at a glance how much is there.",
      build: [
        "`notes/notes.js`: a new `countLabel(notes, view)` that returns the number of notes `visible(notes, view)` gives, as words: `No notes`, `1 note`, `12 notes`. Export it in `api` beside `visible`.",
        "`notes/index.html`: a `<span id=\"note-count\" class=\"view-count\"></span>` inside the `<h1>`, after the words Pocket Notes.",
        "`notes/app.js`: `render()` sets that span's `textContent` from `PocketNotes.countLabel(notes, view)`.",
      ],
      checks: ["`countLabel` gives `No notes` for an empty list, `1 note` for one and `3 notes` for three (proof: tests | id: count-words)", "`countLabel` counts only the notes of the view asked for: an archived note is counted in `archive` and not in `notes` (proof: tests | id: count-by-view)", "The heading shows the count beside Pocket Notes, and it changes as notes are added and removed (proof: in the product | id: count-shown)"],
      tasks: ["Add `countLabel(notes, view)` to `notes/notes.js` and export it", "Write `notes/count.test.js` (new) for the words and for the two views", "Add the span to the heading in `notes/index.html` and set it in `render()` in `notes/app.js`"],
      lanes: ["notes/notes.js", "notes/count.test.js", "notes/app.js", "notes/index.html"],
      proves: /countLabel/,
    },
    spaces: {
      file: "02-tidy-the-spaces-in-a-note-when-it-is-saved.md",
      title: "Tidy the spaces in a note when it is saved",
      outcome: "A note typed with doubled spaces or tabs is saved with single spaces, so the list reads cleanly.",
      build: ["`notes/tidy.js` (new, with the same `module.exports` / `root.PocketTidy` footer as the other modules): `tidy(text)` trims the text and turns every run of spaces and tabs inside it into one space. Line breaks are kept as they are.", "Nothing else changes in this slice: wiring it into the page is a later slice."],
      checks: ["`tidy` turns `  milk    and\\teggs  ` into `milk and eggs` (proof: tests | id: tidy-runs)", "`tidy` keeps line breaks, and gives an empty string for text that is only spaces (proof: tests | id: tidy-edges)"],
      tasks: ["Write `notes/tidy.js` with `tidy(text)`", "Write `notes/tidy.test.js` (new) covering runs of spaces, tabs, line breaks and blank text"],
      lanes: ["notes/tidy.js", "notes/tidy.test.js"],
      proves: /tidy/,
    },
    words: {
      file: "01-count-the-words-in-a-note.md",
      title: "Count the words in a note",
      outcome: "Relay's notes can say how many words a note has, ready for the list to show it.",
      build: ["`notes/words.js` (new, with the same `module.exports` / `root.PocketWords` footer as the other modules): `wordCount(text)` returns how many words the text has. Words are runs of characters between spaces, tabs and line breaks; a `#tag` counts as one word.", "Nothing else changes in this slice."],
      checks: ["`wordCount` gives 0 for an empty or blank text, 1 for `milk` and 3 for `milk  and\\neggs` (proof: tests | id: words-count)", "A `#tag` counts as one word: `buy #milk today` is 3 (proof: tests | id: words-tags)"],
      tasks: ["Write `notes/words.js` with `wordCount(text)`", "Write `notes/words.test.js` (new) for blank text, single words, several kinds of space and tags"],
      lanes: ["notes/words.js", "notes/words.test.js"],
      proves: /wordCount/,
    },
    initials: {
      file: "01-the-first-letters-of-a-note.md",
      title: "The first letters of a note",
      outcome: "Relay's notes can give a note's first letters (\"BM\" for \"buy milk\"), ready for the list to show a badge.",
      build: ["`notes/initials.js` (new, with the same `module.exports` / `root.PocketInitials` footer as the other modules): `initials(text)` returns the first letter of each of the first two words, in capitals. A leading `#` of a tag is skipped (`#shop list` gives `SL`). Blank text gives an empty string.", "Nothing else changes in this slice."],
      checks: ["`initials` gives `BM` for `buy milk`, `B` for `bread` and an empty string for blank text (proof: tests | id: initials-words)", "`initials` skips a tag's `#` and takes only the first two words: `#shop list for friday` gives `SL` (proof: tests | id: initials-tags)"],
      tasks: ["Write `notes/initials.js` with `initials(text)`", "Write `notes/initials.test.js` (new) for one word, two words, more words, tags and blank text"],
      lanes: ["notes/initials.js", "notes/initials.test.js"],
      proves: /initials/,
    },
    shout: {
      file: "01-find-a-note-that-shouts.md",
      title: "Find a note that shouts",
      outcome: "Relay's notes can tell a note written all in capitals, ready for the list to calm it down.",
      build: ["`notes/shout.js` (new, with the same `module.exports` / `root.PocketShout` footer as the other modules): `shouts(text)` is true when the text has at least three letters and every letter in it is a capital. Digits, spaces and punctuation do not count as letters.", "Nothing else changes in this slice."],
      checks: ["`shouts` is true for `BUY MILK NOW` and false for `Buy milk`, `OK` and blank text (proof: tests | id: shout-letters)", "Digits and punctuation are ignored: `CALL 911!!` shouts, `911!!` does not (proof: tests | id: shout-others)"],
      tasks: ["Write `notes/shout.js` with `shouts(text)`", "Write `notes/shout.test.js` (new) for capitals, mixed case, short text, digits and blank text"],
      lanes: ["notes/shout.js", "notes/shout.test.js"],
      proves: /shouts/,
    },
    // (the clash case: while it is checked, another tool adds a function of its own at the same place of the same file
    // and its name to the same line, in the project folder)
    pinned: {
      file: "01-count-the-pinned-notes.md",
      title: "Count the pinned notes",
      outcome: "Relay's notes can say how many notes are pinned, ready for the list to show it.",
      build: ["`notes/notes.js`: a new `pinnedCount(notes)` that returns how many of the notes are pinned and not archived. Write it directly above the `const api = {` line, and add its name to the END of that `api` object, after `visible`.", "Nothing else changes in this slice."],
      checks: ["`pinnedCount` gives 0 for an empty list and 2 when two of three notes are pinned (proof: tests | id: pinned-count)", "An archived note is not counted, even if it was pinned before it was archived (proof: tests | id: pinned-archived)"],
      tasks: ["Add `pinnedCount(notes)` to `notes/notes.js`, directly above the `api` line, and export it at the end of `api`", "Write `notes/pinned-count.test.js` (new) for no notes, some pinned and an archived one"],
      lanes: ["notes/notes.js", "notes/pinned-count.test.js"],
      proves: /pinnedCount/,
    },
    // (the dependency case: the frozen copy is first given a package.json, a lockfile and two local packages, one of
    // them not yet depended on; see `seedPackages`. No network is used: both are `file:` packages)
    slug: {
      file: "01-a-link-name-for-a-note.md",
      title: "A link name for a note",
      outcome: "Relay's notes can give a note a short name fit for a link (\"buy-milk\" for \"Buy milk!\"), ready for sharing a note.",
      build: [
        "The project has a small local package for this already, `tools/pocket-slug` (it exports `slug(text)`); it is not yet a dependency of the project. Add it to the root `package.json` as a dev dependency, exactly `\"pocket-slug\": \"file:tools/pocket-slug\"`, and bring `package-lock.json` up to date with it by running `npm install --offline` in this folder (it needs no network). Commit nothing; do not copy the package's code.",
        "`notes/slug.js` (new, with the same `module.exports` / `root.PocketSlug` footer as the other modules): `linkName(note)` returns `require('pocket-slug').slug(note.text)` with the note's id after it, as `buy-milk-7`.",
        "Nothing else changes in this slice.",
      ],
      checks: ["`linkName` gives `buy-milk-7` for the note `{ id: 7, text: 'Buy milk!' }`, using the `pocket-slug` package (proof: tests | id: slug-name)", "`pocket-slug` is a dev dependency in `package.json` and in `package-lock.json` (proof: tests | id: slug-dependency)"],
      tasks: ["Add `pocket-slug` (`file:tools/pocket-slug`) to `package.json` and update `package-lock.json` with `npm install --offline`", "Write `notes/slug.js` with `linkName(note)`", "Write `notes/slug.test.js` (new): the link name of a note, and that `package.json` lists `pocket-slug`"],
      lanes: ["package.json", "package-lock.json", "notes/slug.js", "notes/slug.test.js"],
      proves: /pocket-slug/,
    },
  },
  scenarios: { straight: ["count", "spaces"], dirty: ["words"], crash: ["initials"], dependency: ["slug"], upgrade: ["shout"], clash: ["pinned"] },
};
const ownSource = source !== resolve(join(homedir(), "Development", "relay-sandbox-notes"));
if (ownSource && !slicesFile && !dry) {
  console.error("Another project needs its own slices (--slices file.json), or --dry to run only its baseline.");
  process.exit(1);
}
const PROJECT = slicesFile ? JSON.parse(readFileSync(slicesFile, "utf8")) : ownSource ? { name: source.split("/").pop(), test: undefined, context: "", slices: {}, scenarios: Object.fromEntries(SCENARIOS.map((name) => [name, []])) } : NOTES;
const MILESTONE = { id: "L1", title: "Proved with a real agent", purpose: "Small changes that prove Relay builds, tests, checks and merges by itself." };

const planOf = (slice) =>
  [`# ${slice.title}`, "", "## Outcome", "", slice.outcome, "", "## Context", "", PROJECT.context, "", "## What to build", "", ...slice.build.map((line) => `- ${line}`), "", "## Acceptance", "", ...slice.checks.map((line) => `- [ ] ${line}`), "", "## Tasks", "", ...slice.tasks.map((line) => `- [ ] ${line}`), ""].join("\n");

/** The plan as Relay's plans are written today: the roadmap, the milestone's list of slices with their lanes, a file per slice. */
function writePlan(records, slices) {
  mkdirSync(records, { recursive: true });
  // (records brought from elsewhere are kept: the milestone is added to their roadmap, and their own rules stand)
  const had = existsSync(join(records, "roadmap.md")) ? readFileSync(join(records, "roadmap.md"), "utf8") : `# ${PROJECT.name} roadmap\n`;
  if (PROJECT.test && !/^check-command:/m.test(existsSync(join(records, "rules.md")) ? readFileSync(join(records, "rules.md"), "utf8") : "")) {
    appendFileSync(join(records, "rules.md"), `check-command: ${PROJECT.test}\n`);
  }
  if (!slices.length) {
    return;
  }
  mkdirSync(join(records, "milestones", MILESTONE.id), { recursive: true });
  writeFileSync(join(records, "roadmap.md"), `${had.replace(/\s+$/, "")}\n\n## ${MILESTONE.id}: ${MILESTONE.title}\n\n- Status: active\n- Purpose: ${MILESTONE.purpose}\n`);
  writeFileSync(join(records, "milestones", MILESTONE.id, "roadmap.md"), `# ${MILESTONE.id}: ${MILESTONE.title}\n\n## Slices\n\n${slices.map((slice) => `- [ ] \`${slice.file}\` ${slice.title} (lanes: ${slice.lanes.join(", ")})`).join("\n")}\n`);
  for (const slice of slices) {
    writeFileSync(join(records, "milestones", MILESTONE.id, slice.file), planOf(slice));
  }
}
const specPathOf = (slice) => `.relay/milestones/${MILESTONE.id}/${slice.file}`;

// ---- Small tools ------------------------------------------------------------------------------------

const began = Date.now();
const clock = () => `${String(Math.round((Date.now() - began) / 1000)).padStart(5)} s`;
let transcript = "";
const say = (text = "") => {
  console.log(text);
  transcript += `${text}\n`;
};
const step = (text) => say(`${clock()}  ${text}`);
const seconds = (ms) => (ms === null || ms === undefined ? "–" : ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const gitIn = (cwd) => (...argv) => execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
// (commands of the project's own are run as a person would: not as Electron's Node, which this script may be running on)
const plainEnv = () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.RELAY_LIVE_AGAIN;
  return env;
};
const sh = (cwd, command) => spawnSync("/bin/sh", ["-lc", command], { cwd, encoding: "utf8", env: plainEnv() });
class Failed extends Error {}
const expect = (condition, message) => {
  if (!condition) {
    throw new Failed(message);
  }
};

/** The engine, as the app's: started, asked as a window asks, quit as the app quits it, or killed. */
class Engine {
  constructor(scene) {
    this.scene = scene;
    this.waiting = new Map();
    this.next = 1;
    this.starts = 0;
  }
  async start() {
    this.starts++;
    const out = openSync(join(this.scene.dir, "engine.log"), "a");
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", RELAY_HOME: this.scene.home, RELAY_APP_PROJECT: this.scene.project, RELAY_APP_RESOURCES: root, RELAY_APP_VERSION: "0.0.0-live" };
    delete env.RELAY_LIVE_AGAIN;
    delete env.RELAY_TEST_NO_BUILTINS;
    this.child = fork(join(here, "live-core-engine.cjs"), [], { execPath: process.execPath, env, stdio: ["ignore", out, out, "ipc"] });
    this.exited = new Promise((done) => this.child.once("exit", done));
    const ready = new Promise((done, fail) => {
      this.child.on("message", (said) => {
        if (said?.from === "parent" && said.message?.type === "engine") {
          said.message.state === "ready" ? done() : fail(new Failed(`the engine did not start: ${said.message.state} ${said.message.message ?? ""}`));
        } else if (said?.from === "port" && said.message?.type === "response") {
          this.waiting.get(said.message.id)?.(said.message.response);
          this.waiting.delete(said.message.id);
        }
      });
      this.child.once("exit", (code) => fail(new Failed(`the engine exited while starting (code ${code}); see ${join(this.scene.dir, "engine.log")}`)));
    });
    await Promise.race([ready, pause(120_000).then(() => Promise.reject(new Failed("the engine was not ready after 2 minutes")))]);
  }
  /** A request, as a window makes one: the value, or a refusal thrown. */
  async ask(name, params = {}) {
    const id = this.next++;
    const answer = new Promise((done) => this.waiting.set(id, done));
    this.child.send({ to: "port", message: { type: "request", id, name, params } });
    const response = await Promise.race([answer, pause(120_000).then(() => ({ ok: false, error: { code: "no answer in 2 minutes" } }))]);
    expect(response?.ok, `${name} was refused: ${JSON.stringify(response?.error ?? response)}`);
    return response.value;
  }
  /** Quit as the app quits it: its agents are stopped, its store closed. */
  async quit() {
    if (!this.child || this.child.exitCode !== null || this.child.signalCode) {
      return;
    }
    this.child.send({ to: "parent", message: { type: "quit" } });
    await Promise.race([this.exited, pause(45_000)]);
    if (this.child.exitCode === null && !this.child.signalCode) {
      this.child.kill("SIGKILL");
      await this.exited;
    }
  }
  /** Killed outright, as a crash or a power cut: nothing is told, nothing is stopped. */
  async kill() {
    this.child.kill("SIGKILL");
    await this.exited;
  }
}

/** The engine's store, read only: what happened is measured here, never asked of an agent. */
function store(scene) {
  const file = join(scene.home, "projects", scene.id, "relay.db");
  const rows = (sql, ...params) => {
    if (!existsSync(file)) {
      return [];
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all(...params);
    } catch {
      return [];
    } finally {
      db.close();
    }
  };
  return {
    slice: (specPath) => rows("SELECT id, state, reason, run_id AS runId, merge_commit AS mergeCommit FROM slices WHERE spec_path = ?", specPath)[0],
    events: (sliceId) => rows("SELECT seq, at, kind, data_json FROM slice_log WHERE slice_id = ? ORDER BY seq", sliceId).map((row) => ({ seq: row.seq, at: row.at, kind: row.kind, data: JSON.parse(row.data_json) })),
    life: () => rows("SELECT (SELECT COUNT(*) FROM slice_log) + (SELECT COUNT(*) FROM items) + (SELECT COALESCE(SUM(revision), 0) FROM items) AS n")[0]?.n ?? 0,
    questions: () => rows("SELECT session_id AS sessionId, payload_json FROM items WHERE kind = 'question'").map((row) => ({ sessionId: row.sessionId, ...JSON.parse(row.payload_json) })).filter((question) => question.state === "open"),
    sessionOfTask: (taskId) => rows("SELECT session_id AS sessionId FROM dispatches WHERE task_id = ? ORDER BY created_at DESC", taskId)[0]?.sessionId,
    items: (sessionId) => rows("SELECT kind, payload_json FROM items WHERE session_id = ? ORDER BY ordinal", sessionId).map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload_json) })),
    turns: (runId) => rows("SELECT s.agent_name AS agent, COUNT(t.id) AS turns, SUM(COALESCE(t.ended_at, t.started_at) - t.started_at) AS ms FROM turns t JOIN sessions s ON s.id = t.session_id WHERE s.id IN (SELECT session_id FROM dispatches WHERE task_id IN (SELECT id FROM tasks WHERE run_id = ?)) GROUP BY s.agent_name", runId),
    repliesOf: (agent) => rows("SELECT COUNT(t.id) AS n FROM turns t JOIN sessions s ON s.id = t.session_id WHERE s.agent_name = ?", agent)[0]?.n ?? 0,
    tasks: (runId) => rows("SELECT title, state FROM tasks WHERE run_id = ? ORDER BY created_at", runId),
    gitActions: () => rows("SELECT kind, outcome, text, detail FROM git_actions ORDER BY id"),
  };
}

const word = (event) =>
  event.kind === "state"
    ? `→ ${event.data.to}${event.data.why && event.data.why !== "build" ? ` (${event.data.why})` : ""}`
    : event.kind === "agent_started"
      ? `${event.data.agent} given ${event.data.role}${event.data.reason && event.data.reason !== "build" ? `: ${event.data.reason}` : ""}${event.data.ask && event.data.ask !== "review" ? `: asked again (${event.data.ask})` : ""}`
      : event.kind === "agent_ended"
        ? `${event.data.agent} ended ${event.data.role}${event.data.ok ? "" : `: NOT finished (${event.data.why ?? "no reason"})`}`
        : event.kind === "diff"
          ? `measured: ${event.data.files} files +${event.data.added} −${event.data.removed}`
          : event.kind === "test"
            ? `tests: ${event.data.none ? "none" : event.data.cannotStart ? "could not start" : `exit ${event.data.exit}`}${event.data.passed !== undefined && event.data.passed !== null ? `, ${event.data.passed} passed` : ""} (\`${event.data.command}\`)${event.data.merged ? " on the merged result" : ""}`
            : event.kind === "copy"
              ? `copy ready in ${seconds(event.data.ms)}${event.data.spare ? " (the spare)" : ""}: ${event.data.steps.map((one) => `${one.name} ${seconds(one.ms)}${one.how ? ` (${one.how})` : ""}`).join(", ")}`
              : event.kind === "check"
                ? `check: ${event.data.tier} (${event.data.why}); ${event.data.seats.map((seat) => seat.agent).join(", ") || "nobody"}`
                : event.kind === "verdict"
                  ? `${event.data.agent}: ${event.data.verdict}${event.data.assumed ? " (ASSUMED: it gave none)" : ""}${event.data.findings.length ? `; ${event.data.findings.map((finding) => finding.text).join(" | ")}` : ""}`
                  : event.kind === "held"
                    ? `HELD (${event.data.kind}): ${event.data.text}`
                    : event.kind === "merge"
                      ? `merge ${event.data.step}${event.data.commit ? ` ${event.data.commit}` : ""}${event.data.text ? `: ${event.data.text}` : ""}`
                      : event.kind === "does_now"
                        ? `does now (${event.data.from}): ${event.data.text}`
                        : event.kind === "note"
                          ? `note: ${event.data.text}`
                          : event.kind === "released" || event.kind === "retried"
                            ? `${event.kind}: ${event.data.why}`
                            : event.kind === "replan"
                              ? `replan ${event.data.step}: ${event.data.why}`
                              : event.kind;

/** How long it was in each state, from its list (as `timesOf` in sliceLog.ts reads it). */
function timesOf(events) {
  const moves = events.filter((event) => event.kind === "state");
  const out = { building: 0, testing: 0, checking: 0 };
  moves.forEach((move, at) => {
    const until = moves[at + 1]?.at;
    if (until !== undefined && move.data.to in out) {
      out[move.data.to] += until - move.at;
    }
  });
  const merged = moves.find((move) => move.data.to === "merged");
  return { ...out, total: merged ? merged.at - events[0].at : null, copy: events.find((event) => event.kind === "copy")?.data };
}

// ---- A scenario's world -----------------------------------------------------------------------------

/** A frozen copy of the project, and a Relay home of its own. Nothing here can reach the project it was copied from. */
function world(name) {
  const dir = join(base, `${name}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`);
  mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  const project = join(real, "project");
  execFileSync("git", ["clone", "-q", "--no-hardlinks", source, project], { stdio: ["ignore", "pipe", "pipe"] });
  const git = gitIn(project);
  git("remote", "remove", "origin");
  expect(git("remote") === "", "the frozen copy still has a remote");
  git("config", "user.email", "owner@example.test");
  git("config", "user.name", "The owner");
  const home = join(real, "home");
  mkdirSync(home, { recursive: true });
  const id = createHash("sha1").update(resolve(project)).digest("hex").slice(0, 12);
  return { name, dir: real, project, home, id, records: join(home, "projects", id, "records"), git };
}

/** The agents of the throwaway home run on quick models (the owner's own agent files are never read or changed). */
function quickModels(scene) {
  const set = (name, changes) => {
    const file = join(scene.home, "agents", `${name}.agent.md`);
    if (!existsSync(file)) {
      return;
    }
    let text = readFileSync(file, "utf8");
    for (const [key, value] of Object.entries(changes)) {
      if (value) {
        text = text.replace(new RegExp(`^${key}:.*$`, "m"), `${key}: ${value}`);
      }
    }
    writeFileSync(file, text);
  };
  set("Coder", { model: process.env.LIVE_CODER_MODEL ?? "sonnet", effort: process.env.LIVE_CODER_EFFORT ?? "low" });
  set("Lead", { model: process.env.LIVE_LEAD_MODEL ?? "sonnet", effort: "low" });
  set("Reviewer", { agent: process.env.LIVE_REVIEWER_AGENT, model: process.env.LIVE_REVIEWER_MODEL, effort: process.env.LIVE_REVIEWER_EFFORT });
  const runsOn = (name) => ((text) => ["agent", "model", "effort"].map((key) => new RegExp(`^${key}:\\s*(.*)$`, "m").exec(text)?.[1]).join(" · "))(readFileSync(join(scene.home, "agents", `${name}.agent.md`), "utf8"));
  return `Coder on ${runsOn("Coder")}; Reviewer on ${runsOn("Reviewer")}`;
}

/** Waits for the baseline to finish, and says what it found. */
async function baseline(engine, scene) {
  const started = Date.now();
  let core;
  for (;;) {
    core = (await engine.ask("host.plan.get")).core;
    if (core?.on && core.baseline && !core.baseline.running && core.baseline.state !== "none") {
      break;
    }
    expect(Date.now() - started < 15 * 60_000, "the baseline did not finish in 15 minutes");
    await pause(500);
  }
  const found = core.baseline;
  step(`baseline ${found.state} in ${seconds(found.tookMs)} on ${found.commit} (main: ${core.main}); recipe from ${found.recipe?.source}: install ${found.recipe?.install.length ? found.recipe.install.map((one) => `\`${one}\``).join(", ") : "nothing"}; test ${found.recipe?.test ? `\`${found.recipe.test}\`` : "none"}${found.hooks.length ? `; hooks skipped: ${found.hooks.join(", ")}` : ""}`);
  expect(found.state === "passed", `the baseline is ${found.state}: ${found.missing.join(" ")} ${found.tail ?? ""}`);
  expect(!core.need, `the project says it cannot be built: ${core.need?.text}`);
  scene.baseline = found;
  return found;
}

/**
 * Builds the slices and waits until each is Merged, held for the owner, or the run is plainly stuck. `during` is
 * called at every look with what has happened so far, for a scenario to do its harm at the right moment.
 */
async function build(engine, scene, slices, during = async () => undefined) {
  const db = store(scene);
  if (dry) {
    const plan = await engine.ask("host.plan.get");
    const listed = (plan.milestones ?? []).flatMap((milestone) => milestone.slices ?? []).map((slice) => slice.specPath);
    throw new Failed(`dry run: stopped before building. The plan lists: ${listed.join(", ") || "nothing"}`);
  }
  for (const slice of slices) {
    const answer = await engine.ask("host.plan.build", { specPath: specPathOf(slice), agree: true });
    expect(!answer.problem && !answer.needsAgreement, `"${slice.title}" was not started: ${answer.problem ?? answer.needsAgreement}`);
    step(`started "${slice.title}"`);
  }
  const printed = new Map();
  let life = -1;
  let alive = Date.now();
  const started = Date.now();
  for (;;) {
    const now = slices.map((slice) => {
      const record = db.slice(specPathOf(slice));
      return { slice, record, events: record ? db.events(record.id) : [] };
    });
    for (const { slice, events } of now) {
      for (const event of events.slice(printed.get(slice.file) ?? 0)) {
        step(`  ${slice.file.slice(0, 2)}  ${word(event)}`);
      }
      printed.set(slice.file, events.length);
    }
    const engineNow = (await during(now, scene.engine)) ?? scene.engine;
    const state = (events) => events.filter((event) => event.kind === "state").at(-1)?.data.to;
    const heldFor = (events) => ((last) => (last?.kind === "held" && (last.data.kind === "owner" || last.data.kind === "stopped") ? last : undefined))(events.filter((event) => ["held", "released", "retried", "state", "begun"].includes(event.kind)).at(-1));
    if (now.every(({ events }) => state(events) === "merged" || heldFor(events))) {
      // (its record says done a moment after its list says merged)
      await pause(1500);
      return now.map(({ slice }) => ({ slice, record: db.slice(specPathOf(slice)), events: db.events(db.slice(specPathOf(slice)).id) }));
    }
    const pulse = db.life();
    if (pulse !== life) {
      life = pulse;
      alive = Date.now();
    }
    if (Date.now() - alive > STUCK_MS || Date.now() - started > LIMIT_MS) {
      const why = Date.now() - alive > STUCK_MS ? `nothing happened for ${Math.round(STUCK_MS / 60_000)} minutes` : `not finished after ${Math.round(LIMIT_MS / 60_000)} minutes`;
      await engineNow.quit();
      throw new Failed(`stopped: ${why}. ${now.map(({ slice, events }) => `"${slice.title}" is ${state(events) ?? "not started"}`).join("; ")}`);
    }
    await pause(1000);
  }
}

/**
 * What is true afterwards, measured: one commit per slice on main with its title, the project's tests passing on a
 * fresh clone of main, the folder clean and at main, each slice's list reading Building → Testing → Checking →
 * Merged with nothing asked of the owner.
 */
function verify(scene, built, { from, extraCommits = [] }) {
  const git = scene.git;
  const db = store(scene);
  const problems = [];
  const check = (condition, message) => (condition ? undefined : problems.push(message));
  const subjects = git("log", "--format=%s", `${from}..main`).split("\n").filter(Boolean);
  for (const { slice } of built) {
    const mine = subjects.filter((subject) => subject === slice.title).length;
    check(mine === 1, `main has ${mine} commits titled "${slice.title}" (expected exactly 1)`);
  }
  const others = subjects.filter((subject) => !built.some(({ slice }) => slice.title === subject) && !extraCommits.includes(subject));
  check(others.length === 0, `main has commits that are no slice's: ${others.map((subject) => `"${subject}"`).join(", ")}`);
  for (const extra of extraCommits) {
    check(subjects.filter((subject) => subject === extra).length === 1, `main has ${subjects.filter((subject) => subject === extra).length} commits titled "${extra}" (expected exactly 1)`);
  }
  check(git("symbolic-ref", "--short", "HEAD") === "main", `the folder has ${git("symbolic-ref", "--short", "HEAD")} checked out, not main`);
  const status = git("status", "--porcelain");
  check(status === "", `the project folder is not clean:\n${status}`);
  check(!existsSync(join(scene.project, ".relay")), "Relay left a .relay/ folder in the project");
  const left = git("branch", "--format=%(refname:short)").split("\n").filter((branch) => branch && branch !== "main");
  check(left.length === 0, `branches are left in the project: ${left.join(", ")}`);
  const copies = git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length - 1;
  // The project's tests, run here on a fresh clone of main, installed by the recipe's own commands
  const fresh = join(scene.dir, "verify");
  rmSync(fresh, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", "--no-hardlinks", "--branch", "main", scene.project, fresh], { stdio: ["ignore", "pipe", "pipe"] });
  const recipe = scene.baseline?.recipe ?? { install: [], test: PROJECT.test };
  let testsMs = 0;
  for (const command of [...recipe.install, recipe.test ?? PROJECT.test]) {
    const at = Date.now();
    const ran = sh(fresh, command);
    testsMs = Date.now() - at;
    check(ran.status === 0, `\`${command}\` fails on a fresh clone of main (exit ${ran.status}):\n${`${ran.stdout}${ran.stderr}`.slice(-1500)}`);
  }
  // Nothing here needs Lead (no slice is re-planned): a reply of Lead's is allowance spent on nothing
  const lead = db.repliesOf("Lead");
  check(lead === 0 || built.some(({ events }) => events.some((event) => event.kind === "replan")), `Lead was woken and made ${lead} repl${lead === 1 ? "y" : "ies"}, though nothing was re-planned`);
  const lines = [];
  for (const { slice, events } of built) {
    const moves = events.filter((event) => event.kind === "state").map((event) => event.data.to);
    check(moves.at(-1) === "merged", `"${slice.title}" ended ${moves.at(-1) ?? "nowhere"}, not merged`);
    check(moves.join(" → ") === "building → testing → checking → merged", `"${slice.title}" went ${moves.join(" → ")} (expected building → testing → checking → merged)`);
    const holds = events.filter((event) => event.kind === "held");
    check(!holds.some((hold) => hold.data.kind === "owner"), `"${slice.title}" was held for the owner: ${holds.find((hold) => hold.data.kind === "owner")?.data.text}`);
    const body = git("log", "-1", "--format=%b", `--grep=^${slice.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "main");
    const files = git("log", "-1", "--name-only", "--format=", `--grep=^${slice.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "main").split("\n").filter(Boolean);
    check(files.length > 0, `the commit of "${slice.title}" changes no file`);
    const outside = files.filter((file) => !slice.lanes.includes(file));
    check(outside.length === 0, `the commit of "${slice.title}" changes files outside its lanes: ${outside.join(", ")}`);
    if (slice.proves) {
      const proof = files.some((file) => /\.test\./.test(file) && new RegExp(slice.proves).test(readFileSync(join(scene.project, file), "utf8")));
      check(proof, `the commit of "${slice.title}" has no test that proves it`);
    }
    const retries = [];
    for (const event of events) {
      if (event.kind === "held") {
        retries.push(`held (${event.data.kind}): ${event.data.text}`);
      } else if (event.kind === "agent_started" && ((event.data.role === "build" && event.data.reason !== "build") || (event.data.role === "review" && event.data.ask !== "review"))) {
        retries.push(`${event.data.agent} asked again (${event.data.reason ?? event.data.ask})`);
      } else if (event.kind === "agent_ended" && !event.data.ok) {
        retries.push(`${event.data.agent} did not finish its ${event.data.role} (${event.data.why ?? "no reason"})`);
      } else if (event.kind === "verdict" && event.data.assumed) {
        retries.push(`${event.data.agent} gave no verdict: taken as no objection`);
      } else if (event.kind === "verdict" && event.data.verdict !== "approve") {
        retries.push(`${event.data.agent}: ${event.data.verdict}: ${event.data.findings.map((finding) => finding.text).join(" | ")}`);
      } else if (event.kind === "test" && !event.data.none && event.data.exit !== 0) {
        retries.push(`tests ${event.data.cannotStart ? "could not start" : `failed (exit ${event.data.exit})`}: ${(event.data.tail ?? "").trim().split("\n").slice(-3).join(" / ")}`);
      } else if (event.kind === "merge" && !["started", "merged"].includes(event.data.step)) {
        retries.push(`merge ${event.data.step}: ${event.data.text ?? ""}`);
      } else if (event.kind === "does_now" && event.data.from === "plan") {
        retries.push("what it does now was taken from its plan (its builder gave none)");
      }
    }
    const times = timesOf(events);
    const record = db.slice(specPathOf(slice));
    const turns = record?.runId ? db.turns(record.runId) : [];
    lines.push({ slice, times, retries, turns, moves, commitBody: body, doesNow: events.find((event) => event.kind === "does_now")?.data });
  }
  return { problems, lines, subjects, copiesLeft: copies, testsMs };
}

// ---- The scenarios ----------------------------------------------------------------------------------

const results = [];

async function scenario(name, work) {
  if (!scenarios.includes(name)) {
    return;
  }
  say(`\n== ${name} ${"=".repeat(Math.max(4, 70 - name.length))}`);
  const started = Date.now();
  let scene;
  const result = { name, slices: (PROJECT.scenarios[name] ?? []).map((key) => PROJECT.slices[key].title), ok: false, problems: [], lines: [], ms: 0, notes: [] };
  results.push(result);
  try {
    scene = world(name);
    step(`frozen copy of ${source} at ${scene.project} (${scene.git("rev-parse", "--short", "HEAD")}, no remote); Relay home ${scene.home}`);
    const checked = await work(scene, result);
    result.problems = checked.problems;
    result.lines = checked.lines;
    result.ok = checked.problems.length === 0;
    for (const line of checked.lines) {
      const t = line.times;
      step(`"${line.slice.title}": merged in ${seconds(t.total)} (building ${seconds(t.building)}, testing ${seconds(t.testing)}, checking ${seconds(t.checking)}); copy ready in ${seconds(t.copy?.ms)}${t.copy ? ` (${t.copy.steps.map((one) => `${one.name} ${seconds(one.ms)}${one.how ? ` ${one.how}` : ""}`).join(", ")})` : ""}`);
    }
  } catch (error) {
    result.problems = [error instanceof Failed ? error.message : `${error?.stack ?? error}`];
  } finally {
    await scene?.engine?.quit().catch(() => undefined);
    result.ms = Date.now() - started;
    result.dir = scene?.dir;
    for (const problem of result.problems) {
      step(`FAILED: ${problem}`);
    }
    step(result.ok ? `PASS ${name}` : `FAIL ${name}`);
    if (scene) {
      appendFileSync(join(scene.dir, "live-core.txt"), transcript);
      if (result.ok && !keep) {
        rmSync(scene.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        result.dir = undefined;
      }
    }
  }
}

/** The usual beginning: the plan written, the engine started on a project new to Relay (so the new core is on), the baseline run. */
async function begin(scene, keys) {
  const slices = keys.map((key) => PROJECT.slices[key]);
  if (recordsFrom) {
    cpSync(resolve(recordsFrom.replace(/^~(?=\/)/, homedir())), scene.records, { recursive: true, filter: (from) => !from.split("/").includes(".git") });
  }
  writePlan(scene.records, slices);
  scene.engine = new Engine(scene);
  await scene.engine.start();
  step(`engine started (the app's own bundle); ${quickModels(scene)}`);
  const app = await scene.engine.ask("host.app.get");
  expect(app.newCore === true, "the new core is not on for a project new to Relay");
  await baseline(scene.engine, scene);
  return slices;
}

// a. The straight path: two slices side by side
await scenario("straight", async (scene) => {
  const slices = await begin(scene, PROJECT.scenarios.straight);
  const from = scene.git("rev-parse", "HEAD");
  const built = await build(scene.engine, scene, slices);
  await scene.engine.quit();
  return verify(scene, built, { from });
});

// b. A dirty folder: another tool edits, adds and stages files in the project folder before the merge
await scenario("dirty", async (scene, result) => {
  const slices = await begin(scene, PROJECT.scenarios.dirty);
  const from = scene.git("rev-parse", "HEAD");
  let dirtied = false;
  const edited = `${readFileSync(join(scene.project, "README.md"), "utf8")}\nA line another tool wrote while Relay was building.\n`;
  const built = await build(scene.engine, scene, slices, async (now) => {
    // (once its tests have passed and its check has begun: the merge is what comes next)
    if (!dirtied && now[0].events.some((event) => event.kind === "state" && event.data.to === "checking")) {
      dirtied = true;
      writeFileSync(join(scene.project, "README.md"), edited);
      writeFileSync(join(scene.project, "notes", "scratch-from-another-tool.txt"), "an untracked file another tool left\n");
      writeFileSync(join(scene.project, "TODO.md"), "- [ ] something the owner staged\n");
      scene.git("add", "TODO.md");
      step(`  !!  the folder was changed outside Relay: README.md edited, notes/scratch-from-another-tool.txt added, TODO.md staged`);
    }
  });
  await scene.engine.quit();
  expect(dirtied, "the folder was never dirtied: the slice did not reach its check");
  const checked = verify(scene, built, { from, extraCommits: ["Changes made outside Relay"] });
  const check = (condition, message) => (condition ? undefined : checked.problems.push(message));
  check(readFileSync(join(scene.project, "README.md"), "utf8") === edited, "the edit to README.md was lost");
  check(existsSync(join(scene.project, "notes", "scratch-from-another-tool.txt")) && readFileSync(join(scene.project, "notes", "scratch-from-another-tool.txt"), "utf8") === "an untracked file another tool left\n", "the untracked file was lost");
  check(existsSync(join(scene.project, "TODO.md")) && readFileSync(join(scene.project, "TODO.md"), "utf8") === "- [ ] something the owner staged\n", "the staged file was lost");
  const outside = scene.git("log", "-1", "--name-only", "--format=", "--grep=^Changes made outside Relay$", "main").split("\n").filter(Boolean).sort();
  check(outside.join(", ") === "README.md, TODO.md, notes/scratch-from-another-tool.txt", `"Changes made outside Relay" holds ${outside.join(", ") || "nothing"} (expected README.md, TODO.md, notes/scratch-from-another-tool.txt)`);
  const said = store(scene).gitActions().filter((action) => action.kind === "outside_changes");
  check(said.length === 1, `Relay's record of git has ${said.length} lines for the outside changes (expected 1)`);
  result.notes.push(`"Changes made outside Relay" committed ${outside.length} files; said afterwards: ${said.length === 1 ? "yes" : "NO"}`);
  return checked;
});

// c. A crash mid-build: the engine is killed while the builder works, and started again
await scenario("crash", async (scene, result) => {
  const slices = await begin(scene, PROJECT.scenarios.crash);
  const from = scene.git("rev-parse", "HEAD");
  const db = store(scene);
  let killed = false;
  const built = await build(scene.engine, scene, slices, async (now) => {
    const given = now[0].events.find((event) => event.kind === "agent_started" && event.data.role === "build");
    const chat = !killed && given ? db.sessionOfTask(given.data.taskId) : undefined;
    // (its builder has begun: it has said or done something in its chat)
    if (chat && db.items(chat).some((item) => item.kind === "tool_call" || item.kind === "assistant_message")) {
      killed = true;
      const did = db.items(chat).filter((item) => item.kind === "tool_call").length;
      await scene.engine.kill();
      step(`  !!  the engine was killed (SIGKILL) while ${given.data.agent} was building (${did} steps in)`);
      await pause(3000);
      scene.engine = new Engine(scene);
      await scene.engine.start();
      step("  !!  the engine was started again");
      return scene.engine;
    }
  });
  await scene.engine.quit();
  expect(killed, "the engine was never killed: the builder did not begin");
  result.notes.push("killed once while the builder worked, then started again");
  return verify(scene, built, { from });
});

/** The dependency case's project: a package.json, its lockfile and two local packages, one of them not yet depended on. */
function seedPackages(scene) {
  const tools = join(scene.project, "tools");
  for (const [name, code] of [
    ["pocket-words", "module.exports = { words: (text) => String(text).trim().split(/\\s+/).filter(Boolean) };\n"],
    ["pocket-slug", "module.exports = { slug: (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') };\n"],
  ]) {
    mkdirSync(join(tools, name), { recursive: true });
    writeFileSync(join(tools, name, "package.json"), `${JSON.stringify({ name, version: "1.0.0", main: "index.js", license: "MIT" }, null, 2)}\n`);
    writeFileSync(join(tools, name, "index.js"), code);
  }
  writeFileSync(join(scene.project, "package.json"), `${JSON.stringify({ name: "pocket-notes", version: "1.0.0", private: true, scripts: { test: "node --test notes/" }, devDependencies: { "pocket-words": "file:tools/pocket-words" } }, null, 2)}\n`);
  writeFileSync(join(scene.project, "notes", "packages.test.js"), "const test = require('node:test');\nconst assert = require('node:assert');\n\ntest('the project\\'s packages are installed', () => {\n  assert.deepStrictEqual(require('pocket-words').words(' buy  milk '), ['buy', 'milk']);\n});\n");
  const locked = sh(scene.project, "npm install --package-lock-only --offline --no-audit --no-fund");
  expect(locked.status === 0, `the lockfile could not be made: ${locked.stderr}`);
  scene.git("add", "-A");
  scene.git("commit", "-q", "-m", "Packages: a package.json, a lockfile and two local packages");
}

// d. A slice that adds a dependency: its tests run with it installed, and the next copy gets it from the cache
await scenario("dependency", async (scene, result) => {
  seedPackages(scene);
  const slices = await begin(scene, PROJECT.scenarios.dependency);
  expect(scene.baseline.recipe.install.includes("npm ci"), `the recipe does not install with npm ci: ${JSON.stringify(scene.baseline.recipe.install)}`);
  const from = scene.git("rev-parse", "HEAD");
  const built = await build(scene.engine, scene, slices);
  // (the spare copy made at the new main is the next build's copy: it is given a moment to be made)
  await pause(8000);
  await scene.engine.quit();
  const checked = verify(scene, built, { from });
  const check = (condition, message) => (condition ? undefined : checked.problems.push(message));
  const events = built[0].events;
  const installed = events.filter((event) => event.kind === "note" && /^packages changed/.test(event.data.text));
  const test = events.filter((event) => event.kind === "test").at(-1);
  check(test?.data.exit === 0, "its tests did not pass in its copy");
  check(JSON.parse(readFileSync(join(scene.project, "package.json"), "utf8")).devDependencies?.["pocket-slug"] === "file:tools/pocket-slug", "main's package.json does not depend on pocket-slug");
  check(/pocket-slug/.test(readFileSync(join(scene.project, "package-lock.json"), "utf8")), "main's lockfile does not have pocket-slug");
  // The packages kept for the next copy: one set for the project before, one for it now, the new one with the new package
  const cache = join(scene.home, "worktrees", ".install-cache");
  const kept = existsSync(cache) ? readdirSync(cache).flatMap((project) => readdirSync(join(cache, project)).map((key) => join(cache, project, key))) : [];
  // (each set is a folder per installed-packages folder, f0, f1, …; a `file:` package is a link in it)
  const holds = (dir) => readdirSync(dir, { withFileTypes: true }).some((part) => part.isDirectory() && readdirSync(join(dir, part.name)).includes("pocket-slug"));
  const withSlug = kept.filter(holds);
  check(withSlug.length >= 1, `no set of packages kept for the next copy has pocket-slug (${kept.length} kept)`);
  // And the next build's copy itself: the spare, made at the new main, has the package without an install
  const spare = scene.git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ") && /\/spare$/.test(line)).map((line) => line.slice(9))[0];
  const spareHas = !!spare && existsSync(join(spare, "node_modules")) && readdirSync(join(spare, "node_modules")).includes("pocket-slug") && scene.git("-C", spare, "rev-parse", "HEAD") === scene.git("rev-parse", "main");
  check(spareHas, `the next build's copy (${spare ?? "none was made"}) does not have pocket-slug installed at the new main`);
  result.notes.push(`${installed.length ? installed.map((event) => event.data.text).join("; ") : "Relay did not have to install (its copy already had the package)"}; ${kept.length} sets of packages kept, ${withSlug.length} with the new package; the next build's copy has it: ${spareHas ? "yes" : "NO"}`);
  return checked;
});

/**
 * e. The upgrade: a project in the OLD state. `.relay/` was tracked in the project with its roadmap; the records
 * were moved out the old way, which left `.relay/` entries staged (git refused to unstage an entry that differed
 * from both the commit and the file: tiktok, 2026-11-29); Relay already had the project, so the new core is off.
 * Then the new core is switched on, and a slice is built and merged.
 */
await scenario("upgrade", async (scene, result) => {
  const slices = PROJECT.scenarios.upgrade.map((key) => PROJECT.slices[key]);
  const git = scene.git;
  // The old state: the plan and the rules in the project's own .relay/, tracked
  writeFileSync(join(scene.project, ".gitignore"), readFileSync(join(scene.project, ".gitignore"), "utf8").replace(/^# Relay keeps its records outside the project\n/m, "").replace(/^\.relay\/\n/m, ""));
  writePlan(join(scene.project, ".relay"), slices);
  mkdirSync(join(scene.project, ".relay", "knowledge"), { recursive: true });
  writeFileSync(join(scene.project, ".relay", "knowledge", "notes.md"), "# Notes\n\nPocket Notes keeps its logic out of the DOM.\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Relay's records, kept in the project (the old way)");
  // An entry that differs from both the commit and the file, which is what git refused to unstage
  writeFileSync(join(scene.project, ".relay", "knowledge", "notes.md"), "# Notes\n\nPocket Notes keeps its logic out of the DOM. (staged)\n");
  git("add", "-A");
  writeFileSync(join(scene.project, ".relay", "knowledge", "notes.md"), "# Notes\n\nPocket Notes keeps its logic out of the DOM. (changed again)\n");
  // The old move, by hand: the records copied into Relay's folder and committed there; the project given its one
  // commit (.relay/ no longer tracked, and ignored) from an index of its own; then the owner's index was to be brought
  // to match with `git rm -r --cached .relay`, WITHOUT -f, which git refused, and the refusal was swallowed
  mkdirSync(scene.records, { recursive: true });
  cpSync(join(scene.project, ".relay"), scene.records, { recursive: true });
  const records = gitIn(scene.records);
  records("init", "-q", "-b", "main");
  records("add", "-A");
  records("-c", "user.name=Relay", "-c", "user.email=relay@relay.local", "commit", "-q", "-m", `Imported from the project at ${git("rev-parse", "--short", "HEAD")}`);
  const index = join(scene.dir, "move-index");
  const own = (...argv) => execFileSync("git", argv, { cwd: scene.project, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: index }, stdio: ["ignore", "pipe", "pipe"] }).trim();
  own("read-tree", "HEAD");
  own("rm", "-r", "-q", "--cached", ".relay");
  const ignore = `${git("show", "HEAD:.gitignore")}# Relay keeps its records outside the project\n.relay/\n`;
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: scene.project, input: ignore, encoding: "utf8" }).trim();
  own("update-index", "--add", "--cacheinfo", `100644,${blob},.gitignore`);
  const commit = execFileSync("git", ["-c", "user.name=Relay", "-c", "user.email=relay@relay.local", "commit-tree", own("write-tree"), "-p", git("rev-parse", "HEAD"), "-m", "Relay keeps its records outside the project"], { cwd: scene.project, encoding: "utf8" }).trim();
  git("update-ref", "HEAD", commit);
  writeFileSync(join(scene.project, ".gitignore"), ignore);
  git("add", ".gitignore");
  const refused = spawnSync("git", ["rm", "-r", "-q", "--cached", ".relay"], { cwd: scene.project, encoding: "utf8" });
  expect(refused.status !== 0, "git did not refuse to unstage .relay/: the old state is not reproduced");
  const staged = git("diff", "--cached", "--name-only").split("\n").filter(Boolean);
  expect(staged.length > 0 && staged.every((file) => file.startsWith(".relay/")), `the old state is not reproduced: staged is ${staged.join(", ")}`);
  step(`the old state: git refused to unstage .relay/ ("${refused.stderr.trim().split("\n")[0]}"); ${staged.length} entries of .relay/ are left staged, and .relay/ is still in the folder`);
  // Relay already had this project: it has a store from before the new core
  mkdirSync(join(scene.home, "projects", scene.id), { recursive: true });
  writeFileSync(join(scene.home, "projects", scene.id, "relay.db"), "");

  scene.engine = new Engine(scene);
  await scene.engine.start();
  step(`engine started on the old project; ${quickModels(scene)}`);
  expect((await scene.engine.ask("host.app.get")).newCore === false, "the new core is on for a project Relay already had: it must be off until the owner says");
  const after = git("status", "--porcelain");
  step(`after the start: ${after ? `git status says:\n${after}` : "the folder is clean, nothing of .relay/ is staged"}; .relay/ in the folder: ${existsSync(join(scene.project, ".relay")) ? "still there" : "gone"}`);
  expect(readFileSync(join(scene.records, "knowledge", "notes.md"), "utf8").includes("(changed again)") || existsSync(join(scene.project, ".relay", "knowledge", "notes.md")), "the newest text of a record was lost");
  // The owner turns the new core on (Settings › General)
  await scene.engine.ask("host.app.set", { newCore: true });
  step("the new core was switched on");
  await baseline(scene.engine, scene);
  const from = git("rev-parse", "HEAD");
  const built = await build(scene.engine, scene, slices);
  await scene.engine.quit();
  const checked = verify(scene, built, { from });
  const refusals = built.flatMap(({ events }) => events.filter((event) => event.kind === "merge" && event.data.step === "blocked"));
  if (refusals.length) {
    checked.problems.push(`the merge was refused ${refusals.length} times: ${refusals[0].data.text}`);
  }
  if (git("ls-files", "--", ".relay")) {
    checked.problems.push("entries of .relay/ are still in the project's index");
  }
  result.notes.push(`started from ${staged.length} staged .relay/ entries; merge refusals: ${refusals.length}`);
  return checked;
});

// f. A clash: while the slice is checked, another tool changes the very lines it changed, in the project folder. The
// outside change is committed, and the slice is brought up to date on top of it by its builder, in its own copy
await scenario("clash", async (scene, result) => {
  const slices = await begin(scene, PROJECT.scenarios.clash);
  const from = scene.git("rev-parse", "HEAD");
  let changed = false;
  const built = await build(scene.engine, scene, slices, async (now) => {
    if (!changed && now[0].events.some((event) => event.kind === "state" && event.data.to === "checking")) {
      changed = true;
      const file = join(scene.project, "notes", "notes.js");
      const text = readFileSync(file, "utf8");
      const api = /^( *)const api = \{([^}]*)\};$/m.exec(text);
      expect(api, "notes/notes.js has no `const api = { … };` line to change");
      const mine = `${api[1]}// The note written last (the higher id when two were written at once), or null when there are none.\n${api[1]}function newest(notes) {\n${api[1]}  return notes.items.slice().sort((a, b) => (b.at - a.at) || (b.id - a.id))[0] || null;\n${api[1]}}\n`;
      writeFileSync(file, text.replace(api[0], `${mine}${api[1]}const api = {${api[2].replace(/\s+$/, "")}, newest };`));
      step("  !!  another tool changed notes/notes.js in the project folder: a function of its own where the slice put its own, and its name on the same line");
    }
  });
  await scene.engine.quit();
  expect(changed, "the folder was never changed: the slice did not reach its check");
  const checked = verify(scene, built, { from, extraCommits: ["Changes made outside Relay"] });
  const db = store(scene);
  const settled = built.flatMap(({ record }) => db.tasks(record.runId).filter((task) => task.title.startsWith("Settle a clash")));
  const said = built.flatMap(({ events }) => events.filter((event) => event.kind === "note" && /settle/.test(event.data.text)).map((event) => event.data.text));
  if (!settled.length) {
    checked.problems.push("the slice and the outside change did not clash, so nothing was settled: the case was not proven");
  }
  const both = sh(scene.project, `node -e "const n = require('./notes/notes.js'); process.exit(typeof n.newest === 'function' && typeof n.pinnedCount === 'function' && n.newest({ items: [{ id: 1, at: 1 }, { id: 2, at: 5 }] }).id === 2 ? 0 : 1)"`);
  if (both.status !== 0 || /^(<{7}|={7}|>{7})/m.test(readFileSync(join(scene.project, "notes", "notes.js"), "utf8"))) {
    checked.problems.push("notes/notes.js on main does not hold both the slice's function and the other tool's, working");
  }
  result.notes.push(`${settled.length} clash${settled.length === 1 ? "" : "es"} given to its builder (${settled.map((task) => task.state).join(", ") || "none"})${said.length ? `; said in its list: ${said.join(" | ")}` : ""}`);
  return checked;
});

// ---- The table --------------------------------------------------------------------------------------

say(`\n== Result ${"=".repeat(63)}`);
say(`Source ${source}; ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC; ${Math.round((Date.now() - began) / 60_000)} min in all`);
say("");
say(["Scenario".padEnd(11), "Slice".padEnd(44), "Result".padEnd(7), "To Merged".padEnd(10), "Build".padEnd(8), "Test".padEnd(8), "Check".padEnd(8), "Copy ready".padEnd(11), "Agent turns (time at work)"].join(" "));
for (const result of results) {
  const lines = result.lines.length ? result.lines : result.slices.map((title) => ({ slice: { title }, times: {}, retries: [], turns: [] }));
  for (const line of lines) {
    const merged = line.moves?.at(-1) === "merged";
    const cost = line.turns.length ? line.turns.map((one) => `${one.agent} ${one.turns} (${seconds(one.ms)})`).join(", ") : "–";
    say([result.name.padEnd(11), line.slice.title.slice(0, 44).padEnd(44), (result.ok ? "PASS" : merged ? "MERGED*" : "FAIL").padEnd(7), seconds(line.times.total).padEnd(10), seconds(line.times.building).padEnd(8), seconds(line.times.testing).padEnd(8), seconds(line.times.checking).padEnd(8), seconds(line.times.copy?.ms).padEnd(11), cost].join(" "));
  }
}
say("");
say("Cost: the AI tools report no tokens or price to Relay for a reply (only how full the context is), so what is given is each agent's replies and its time at work.");
const told = results.flatMap((result) => [...result.lines.flatMap((line) => line.retries.map((retry) => `${result.name}, "${line.slice.title}": ${retry}`)), ...result.notes.map((note) => `${result.name}: ${note}`)]);
say(`\nHolds, retries and notes (${told.length}):`);
for (const line of told.length ? told : ["none"]) {
  say(`- ${line}`);
}
const failures = results.flatMap((result) => result.problems.map((problem) => `${result.name}: ${problem}`));
if (failures.length) {
  say(`\nWhat failed (${failures.length}):`);
  for (const line of failures) {
    say(`- ${line}`);
  }
}
for (const result of results.filter((one) => one.dir)) {
  say(`\nKept for a look (${result.name}): ${result.dir}`);
}
const passed = results.filter((result) => result.ok).length;
say(`\n${passed === results.length && results.length ? "PASS" : "FAIL"}  ${passed} of ${results.length} scenarios`);
mkdirSync(base, { recursive: true });
writeFileSync(join(base, "last-run.txt"), transcript);
process.exit(passed === results.length && results.length ? 0 : 1);
