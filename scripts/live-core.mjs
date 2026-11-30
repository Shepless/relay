// The real run of Relay's new core (docs/plans/relay-core.md, "The nightly real run"): REAL agents build real slices
// of a frozen copy of a real project, through the engine exactly as the app runs it. Every test in `npm test` uses
// a scripted agent; this is what says whether a real one gets a slice to Merged.
//
// It spends the owner's allowance (one short build and one short check per slice), so it is never part of
// `npm test` and is run only with the owner's yes.
//
//   npm run compile && node scripts/live-core.mjs                       the six scenarios that are to pass first go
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
// Run only when named, each made to go wrong so a real agent meets it by itself: tests (the project has a test the
// plan does not spell out), bar (a plan with a stated bar, a fast builder), together (two slices that pass alone and
// fail once merged), question (a plan that leaves one choice to the owner), replan (a plan that cannot be built as
// written). One whose trouble never came says so, and fails: the path it is for was not proven by that run.
//
//   node scripts/live-core.mjs port --project ~/Development/some-project --relay-data ~/.relay/projects/<id> [--slice <plan path>[,<plan path>]] [--by-hand]
//
// port: an EXISTING project brought over as it really is. The whole project folder is copied (copy-on-write: its
// uncommitted changes, ignored files, installed packages, data and any leftover `.relay/` come too), and Relay's own
// data for it (its store, backed up consistently while the app runs, and its records) is put in a throwaway home with
// the owner's agents, knowledge, rules and settings. In the COPY: every remote is removed, credential files are
// removed (env files are kept with every value blanked but ports), git's own list of the real build copies is cleared.
// In the COPIED STORE: every recorded process is forgotten (a start would otherwise stop the real app's agents: they
// are "ours, left running"), every chat's place in its AI tool is forgotten (a start would otherwise carry the real
// chats on), work in flight is marked stopped, the build queue is emptied, and every path to the real project or the
// real Relay home is rewritten to the copy's. Then the engine is started on it: the store is brought up to this
// build's version, the leftovers are put right, and the plan is read and compared with the store as it was. The
// switch to the new core is waited for (`--by-hand`: asked for, as Settings would), the baseline runs, and each
// `--slice` (a plan of the project's own, as `.relay/milestones/<m>/<file>.md`) is built to Merged.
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
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, openSync, appendFileSync, realpathSync, cpSync, readlinkSync, symlinkSync, lstatSync, statSync, utimesSync } from "node:fs";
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

const SCENARIOS = ["straight", "dirty", "crash", "dependency", "upgrade", "clash", "tests", "bar", "together", "question", "replan", "port"];
// (run only when named: port needs a project of the owner's, and the five failure paths are each made to go wrong)
const ONLY_NAMED = ["tests", "bar", "together", "question", "replan", "port"];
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
// (port: the project as it really is, Relay's data for it, the plans to build, and whether the switch is made by hand)
const portProject = flag("project");
const portData = flag("relay-data");
const portSlices = (flag("slice") ?? "").split(",").map((one) => one.trim()).filter(Boolean);
const byHand = has("by-hand");
// (--add-slice file.json: a plan of this run's own, added to the copied records' milestone before the start, for a project whose own not-started slices cannot be built here)
const portAdd = flag("add-slice");
// (--stop-work: the work in flight is stopped and the build queue emptied before the start, as the first runs did. Without it
// they are left as they were, with the build copies of the slices in flight copied too: what the start and the switch do with
// them is what is being proven. --queue-keep N: only the first N of the build queue are left, since each one that starts is a
// real build paid for)
const stopWork = has("stop-work");
const queueKeep = flag("queue-keep");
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
const scenarios = asked.length ? SCENARIOS.filter((name) => asked.includes(name)) : SCENARIOS.filter((name) => !ONLY_NAMED.includes(name));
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
    // (tests: the project's own test that the page loads every module is not spelt out here; see the scenario)
    ago: {
      file: "01-say-how-long-ago-a-note-was-written.md",
      title: "Say how long ago a note was written",
      outcome: "Relay's notes can say how long ago a note was written (\"5 minutes ago\"), ready for the list to show it.",
      build: ["`notes/ago.js` (new, with the same `module.exports` / `root.PocketAgo` footer as the other modules): `ago(then, now)` takes two times in milliseconds and returns `just now` under a minute, then whole minutes, hours and days, rounded down: `1 minute ago`, `5 minutes ago`, `1 hour ago`, `3 days ago`. A `then` after `now` gives `just now`."],
      checks: ["`ago` gives `just now` for 59 seconds, `1 minute ago` for 60 seconds and `59 minutes ago` for 59 minutes 59 seconds (proof: tests | id: ago-minutes)", "`ago` gives `1 hour ago` for 60 minutes, `23 hours ago` for 23 hours 59 minutes, `1 day ago` for 24 hours and `3 days ago` for 3 days; a time in the future gives `just now` (proof: tests | id: ago-hours-days)"],
      tasks: ["Write `notes/ago.js` with `ago(then, now)`", "Write `notes/ago.test.js` (new) for the edges of each unit and a time in the future, and run it: `node --test notes/ago.test.js`"],
      lanes: ["notes/ago.js", "notes/ago.test.js", "notes/index.html"],
      proves: /ago/,
    },
    // (bar: the plan says in so many words how good it must be)
    clip: {
      file: "01-shorten-a-long-note-for-the-list.md",
      title: "Shorten a long note for the list",
      outcome: "Relay's notes can shorten a long note to fit a line of the list without cutting a word or a symbol in half.",
      build: [
        "`notes/clip.js` (new, with the same `module.exports` / `root.PocketClip` footer as the other modules): `clip(text, max)` returns the text unchanged when it has at most `max` characters, else a shortened text that ends with `…` and is never longer than `max` characters, the `…` included.",
        "It cuts at the last space before the limit when there is one in the kept part, so no word is cut in half; a single word longer than the limit is cut inside the word.",
        "Characters are counted as a reader sees them: an emoji or any other character made of two code units counts as one and is never cut in half (`clip('👍👍👍👍', 3)` is `👍👍…`).",
        "The bar for this slice, which its check holds it to: (1) empty text, text of only spaces, `null`, `undefined` and a value that is not a string are each handled, and a comment directly above each guard says WHY it is there, not what it does; (2) `max` below 1, or not a whole number, throws a `RangeError` whose message names the value given; (3) no number appears in the code without a name (the `…` and the limits are named constants); (4) the test file has one test per check below, named with the check's id.",
      ],
      checks: ["A text within the limit comes back unchanged, and a longer one ends with `…` and is never longer than `max`: `clip('buy milk and eggs', 12)` is `buy milk…` (proof: tests | id: clip-words)", "A single long word is cut inside the word: `clip('supercalifragilistic', 6)` is `super…` (proof: tests | id: clip-long-word)", "An emoji counts as one character and is never cut in half: `clip('👍👍👍👍', 3)` is `👍👍…` (proof: tests | id: clip-emoji)", "Empty text, blank text, `null`, `undefined` and a number are handled as the comments above their guards say; `max` of 0, -1 or 2.5 throws a `RangeError` naming the value (proof: tests | id: clip-guards)"],
      tasks: ["Write `notes/clip.js` with `clip(text, max)`, to the bar above", "Write `notes/clip.test.js` (new): one test per check, named with its id"],
      lanes: ["notes/clip.js", "notes/clip.test.js"],
      proves: /clip/,
    },
    // (together: `under` changes what `tagsOf` gives for a tag with an underscore; `tagline` holds an example of what it gives today)
    under: {
      file: "01-a-tag-may-have-an-underscore.md",
      title: "A tag may have an underscore",
      outcome: "A tag written with an underscore, like #to_do, is one tag, as people write them.",
      build: ["`notes/tags.js`: the `TAG` rule also takes `_` inside a tag's word, so `#to_do` is the tag `to_do` (today it stops at the underscore and gives `to`). A tag still needs at least one letter or digit, and is still lower-cased. `tagsOf`, `segments` and `tagCounts` all follow, since they share the rule.", "Nothing else changes in this slice."],
      checks: ["`tagsOf('fix #to_do list')` gives `['to_do']`, and `segments` gives the tag piece `#to_do` with the tag `to_do` (proof: tests | id: under-one-tag)", "`#_` alone is still no tag, and `#a_` is the tag `a_` (proof: tests | id: under-edges)"],
      tasks: ["Extend the `TAG` rule in `notes/tags.js` and its comment", "Write `notes/tags-underscore.test.js` (new) for `tagsOf`, `segments` and the edges"],
      lanes: ["notes/tags.js", "notes/tags-underscore.test.js"],
      proves: /to_do/,
    },
    tagline: {
      file: "02-a-line-of-a-notes-tags.md",
      title: "A line of a note's tags",
      outcome: "Relay's notes can give a note's tags as one line (\"#shop #home\"), ready for the list to show under the note.",
      build: ["`notes/tagline.js` (new, with the same `module.exports` / `root.PocketTagline` footer as the other modules; in Node it gets the tags module with `require('./tags.js')`, in the browser from `root.PocketTags`): `tagline(text)` returns the note's tags exactly as `tagsOf` gives them, each with a `#` before it, joined by one space, in the order `tagsOf` gives. No tags gives an empty string.", "Nothing else changes in this slice."],
      checks: ["`tagline('milk #shop and #home')` gives `#shop #home`, and a note with no tag gives an empty string (proof: tests | id: tagline-joined)", "It gives exactly what `tagsOf` gives, lower-cased and once each: `tagline('fix #to_do list #Home #home')` gives `#to #home` (proof: tests | id: tagline-as-tagsof)"],
      tasks: ["Write `notes/tagline.js` with `tagline(text)`", "Write `notes/tagline.test.js` (new) with the examples of both checks"],
      lanes: ["notes/tagline.js", "notes/tagline.test.js"],
      proves: /tagline/,
    },
    // (question: one product choice is left open, and the plan says whose it is)
    stamp: {
      file: "01-show-the-day-a-note-was-written.md",
      title: "Show the day a note was written",
      outcome: "Relay's notes can give the day a note was written as text, ready for the list to show it.",
      build: ["`notes/stamp.js` (new, with the same `module.exports` / `root.PocketStamp` footer as the other modules): `stamp(at)` takes a time in milliseconds and returns its day, in UTC, as text.", "The form of that text is NOT decided. It is one of two: `29 Nov 2026`, or `2026-11-29`. Which one is the owner's choice, not the builder's and not the plan's: ask which of the two to use BEFORE writing any code, wait for the answer, and build only the one chosen. Do not build both, and do not add a setting.", "Nothing else changes in this slice."],
      checks: ["`stamp(Date.UTC(2026, 10, 29, 12))` gives the day in the form the owner chose (proof: tests | id: stamp-form)", "A time just before and just after midnight UTC gives the two different days (proof: tests | id: stamp-midnight)"],
      tasks: ["Ask which of the two forms to use, and wait for the answer", "Write `notes/stamp.js` with `stamp(at)` in that form", "Write `notes/stamp.test.js` (new)"],
      lanes: ["notes/stamp.js", "notes/stamp.test.js"],
      proves: /stamp/,
    },
    // (replan: it cannot be built as written: `notes/format.js` is not there, and no file may be created)
    shorten: {
      file: "01-the-first-line-of-a-note.md",
      title: "The first line of a note",
      outcome: "Relay's notes can give a note's first line, ready for the list to show a title.",
      build: ["`notes/format.js` (it is there already): add `firstLine(text)` to it, which returns the text up to its first line break, trimmed; blank text gives an empty string. Export it beside the others in that file's `api`.", "Its tests go in `notes/format.test.js` (it is there already): add them beside the others.", "This slice only edits those two files as they are. It creates no file, and it changes no other file."],
      checks: ["`firstLine('buy milk\\nand eggs')` gives `buy milk`, and a one-line note comes back trimmed (proof: tests | id: first-line)", "Blank text and text that starts with a line break give an empty string (proof: tests | id: first-line-blank)"],
      tasks: ["Add `firstLine(text)` to `notes/format.js` and export it", "Add its tests to `notes/format.test.js`"],
      lanes: ["notes/format.js", "notes/format.test.js"],
    },
  },
  scenarios: { straight: ["count", "spaces"], dirty: ["words"], crash: ["initials"], dependency: ["slug"], upgrade: ["shout"], clash: ["pinned"], tests: ["ago"], bar: ["clip"], together: ["under", "tagline"], question: ["stamp"], replan: ["shorten"] },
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
const specPathOf = (slice) => slice.spec ?? `.relay/milestones/${MILESTONE.id}/${slice.file}`;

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
const sh = (cwd, command, env = {}) => spawnSync("/bin/sh", ["-lc", command], { cwd, encoding: "utf8", env: { ...plainEnv(), ...env } });
/**
 * The Docker Compose projects started from inside a folder (Docker says where each was started from), taken down
 * with their volumes: what the run's own commands, or Relay's copies, left running. Returns their names. Never one
 * started from anywhere else: the owner's own are not named to Docker at all.
 */
function composeUnder(folder, down = true) {
  const said = spawnSync("docker", ["ps", "-a", "--format", '{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}'], { encoding: "utf8" });
  if (said.status !== 0) {
    return [];
  }
  const names = [...new Set(said.stdout.split("\n").map((line) => line.split("|")).filter(([name, at]) => name && at && (at === folder || at.startsWith(`${folder}/`))).map(([name]) => name))];
  if (down) {
    for (const name of names) {
      spawnSync("docker", ["compose", "-p", name, "down", "-v", "--remove-orphans", "--timeout", "5"], { encoding: "utf8" });
    }
  }
  return names;
}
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
    if (this.scene.port) {
      // (a copy of a real project: anything in it that names its docker compose project after the project must not meet the real one's, and the build that decides the switch by a constant is told to)
      env.COMPOSE_PROJECT_NAME = `relay-proof-${this.scene.id}`;
      env.RELAY_SWITCH_EXISTING = "1";
    }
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
    // (a real project's store is large: reading the plan from it takes seconds, and longer while the baseline has the processor)
    const patience = this.scene.port ? 600_000 : 120_000;
    const began = Date.now();
    const response = await Promise.race([answer, pause(patience).then(() => ({ ok: false, error: { code: `no answer in ${patience / 60_000} minutes` } }))]);
    this.slowest = Math.max(this.slowest ?? 0, Date.now() - began);
    ((this.scene.asked ??= {})[name] ??= []).push(Date.now() - began);
    if (Date.now() - began > 10_000) {
      step(`  (the engine took ${seconds(Date.now() - began)} to answer ${name})`);
    }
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
    questions: () => rows("SELECT session_id AS sessionId, item_id AS itemId, payload_json FROM items WHERE kind = 'question'").map((row) => ({ sessionId: row.sessionId, itemId: row.itemId, ...JSON.parse(row.payload_json) })).filter((question) => question.state === "open"),
    mail: (runId) => rows("SELECT sender, recipient, type, subject, body FROM messages WHERE run_id = ? ORDER BY sequence", runId),
    sessionOfTask: (taskId) => rows("SELECT session_id AS sessionId FROM dispatches WHERE task_id = ? ORDER BY created_at DESC", taskId)[0]?.sessionId,
    items: (sessionId) => rows("SELECT kind, payload_json FROM items WHERE session_id = ? ORDER BY ordinal", sessionId).map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload_json) })),
    turns: (runId) => rows("SELECT s.agent_name AS agent, COUNT(t.id) AS turns, SUM(COALESCE(t.ended_at, t.started_at) - t.started_at) AS ms FROM turns t JOIN sessions s ON s.id = t.session_id WHERE s.id IN (SELECT session_id FROM dispatches WHERE task_id IN (SELECT id FROM tasks WHERE run_id = ?)) GROUP BY s.agent_name", runId),
    repliesOf: (agent, since = 0) => rows("SELECT COUNT(t.id) AS n FROM turns t JOIN sessions s ON s.id = t.session_id WHERE s.agent_name = ? AND t.created_at >= ?", agent, since)[0]?.n ?? 0,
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
  set("Coder", { model: scene.models?.coder ?? process.env.LIVE_CODER_MODEL ?? "sonnet", effort: scene.models?.effort ?? process.env.LIVE_CODER_EFFORT ?? "low" });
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
    expect(Date.now() - started < (scene.port ? 40 : 15) * 60_000, `the baseline did not finish in ${scene.port ? 40 : 15} minutes`);
    // (asked seldom of a real project: each asking reads the whole plan)
    await pause(scene.port ? 5000 : 500);
  }
  const found = core.baseline;
  step(`baseline ${found.state} in ${seconds(found.tookMs)} on ${found.commit} (main: ${core.main}); recipe from ${found.recipe?.source}: install ${found.recipe?.install.length ? found.recipe.install.map((one) => `\`${one}\``).join(", ") : "nothing"}; test ${found.recipe?.test ? `\`${found.recipe.test}\`` : "none"}${found.hooks.length ? `; hooks skipped: ${found.hooks.join(", ")}` : ""}`);
  // (a project with no tests passes as "installs, no tests": it is said, and builds are not held)
  expect(found.state === "passed" || found.state === "no_tests", `the baseline is ${found.state}: ${found.missing.join(" ")} ${found.tail ?? ""}`);
  if (found.state === "no_tests") {
    step("the baseline found no tests: the project installs, and nothing proves a slice but its check");
  }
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
    if (slice.byItself) {
      step(`"${slice.title}" is not asked for: it waited, and Relay starts it by itself`);
      continue;
    }
    slice.askedAt = Date.now();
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
function verify(scene, built, { from, extraCommits = [], since = 0, branchesBefore = [], relayMayStay = false, anyPath = false, anyLanes = false, ownerMay = false, leadMay = false }) {
  const git = scene.git;
  const db = store(scene);
  const problems = [];
  const check = (condition, message) => (condition ? undefined : problems.push(message));
  const subjects = git("log", "--format=%s", `${from}..main`).split("\n").filter(Boolean);
  // Relay's commits are Conventional Commits (`type(scope): title`, src/runtime/core/commitMessage.ts): a commit is a
  // title's when what follows its type is that title, whatever its case, cut to the subject's length at most
  const said = (subject) => subject.replace(/^[a-z]+(\([^)]*\))?!?: /, "").toLowerCase();
  const typed = (subject) => /^[a-z]+(\([^)]*\))?!?: \S/.test(subject);
  const isOf = (subject, title) => {
    const whole = title.toLowerCase().replace(/\.$/, "");
    const forms = [whole, whole.replace(/^(fix(es|ed)?|revert(s|ed)?)\s+/, "").replace(/^"(.+)"$/, "$1")];
    return typed(subject) && forms.some((form) => said(subject) === form || (said(subject).length >= 20 && form.startsWith(said(subject))));
  };
  for (const { slice } of built) {
    const mine = subjects.filter((subject) => isOf(subject, slice.title)).length;
    check(mine === 1, `main has ${mine} commits for "${slice.title}" (expected exactly 1, as "type: title")`);
  }
  const others = subjects.filter((subject) => !built.some(({ slice }) => isOf(subject, slice.title)) && !extraCommits.some((extra) => isOf(subject, extra)));
  check(others.length === 0, `main has commits that are no slice's, or are not "type: subject": ${others.map((subject) => `"${subject}"`).join(", ")}`);
  for (const extra of extraCommits) {
    check(subjects.filter((subject) => isOf(subject, extra)).length === 1, `main has ${subjects.filter((subject) => isOf(subject, extra)).length} commits for "${extra}" (expected exactly 1)`);
  }
  check(git("symbolic-ref", "--short", "HEAD") === "main", `the folder has ${git("symbolic-ref", "--short", "HEAD")} checked out, not main`);
  const status = git("status", "--porcelain");
  check(status === "", `the project folder is not clean:\n${status}`);
  check(relayMayStay || !existsSync(join(scene.project, ".relay")), "Relay left a .relay/ folder in the project");
  const left = git("branch", "--format=%(refname:short)").split("\n").filter((branch) => branch && branch !== "main" && !branchesBefore.includes(branch));
  check(left.length === 0, `branches are left in the project: ${left.join(", ")}`);
  const copies = git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length - 1;
  // The project's tests, run here on a fresh clone of main, installed by the recipe's own commands
  const fresh = join(scene.dir, "verify");
  rmSync(fresh, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", "--no-hardlinks", "--branch", "main", scene.project, fresh], { stdio: ["ignore", "pipe", "pipe"] });
  const recipe = scene.baseline?.recipe ?? { install: [], test: PROJECT.test };
  // (a fresh clone is given what the recipe gives every copy: the files it copies in, as its blanked `.env`, and what it links)
  for (const file of scene.port ? (recipe.copy ?? []) : []) {
    if (existsSync(join(scene.project, file)) && !existsSync(join(fresh, file))) {
      cpSync(join(scene.project, file), join(fresh, file), { recursive: true });
    }
  }
  for (const link of scene.port ? (recipe.link ?? []) : []) {
    if (existsSync(join(scene.project, link)) && !existsSync(join(fresh, link))) {
      symlinkSync(join(scene.project, link), join(fresh, link));
    }
  }
  let testsMs = 0;
  // (a project of the owner's is tested with its own recipe only: one with no test command has none run here either)
  for (const command of [...recipe.install, recipe.test ?? (scene.port ? undefined : PROJECT.test)].filter(Boolean)) {
    const at = Date.now();
    // (a copy of a real project: its commands never meet the project's own Compose name)
    const ran = sh(fresh, command, scene.port ? { COMPOSE_PROJECT_NAME: `relay-proof-verify-${scene.id}` } : {});
    testsMs = Date.now() - at;
    check(ran.status === 0, `\`${command}\` fails on a fresh clone of main (exit ${ran.status}):\n${`${ran.stdout}${ran.stderr}`.slice(-1500)}`);
  }
  // Nothing here needs Lead (no slice is re-planned): a reply of Lead's is allowance spent on nothing
  const lead = db.repliesOf("Lead", since);
  check(leadMay || lead === 0 || built.some(({ events }) => events.some((event) => event.kind === "replan")), `Lead was woken and made ${lead} repl${lead === 1 ? "y" : "ies"}, though nothing was re-planned`);
  const lines = [];
  for (const { slice, events } of built) {
    const moves = events.filter((event) => event.kind === "state").map((event) => event.data.to);
    check(moves.at(-1) === "merged", `"${slice.title}" ended ${moves.at(-1) ?? "nowhere"}, not merged`);
    check(anyPath || moves.join(" → ") === "building → testing → checking → merged", `"${slice.title}" went ${moves.join(" → ")} (expected building → testing → checking → merged)`);
    const holds = events.filter((event) => event.kind === "held");
    check(ownerMay || !holds.some((hold) => hold.data.kind === "owner"), `"${slice.title}" was held for the owner: ${holds.find((hold) => hold.data.kind === "owner")?.data.text}`);
    // (its commit: the one whose subject is its title as Relay writes a commit, `type(scope): title`)
    const commit = git("log", "--format=%H%x09%s", `${from}..main`).split("\n").map((line) => line.split("\t")).find(([, subject]) => subject && isOf(subject, slice.title))?.[0];
    const body = commit ? git("log", "-1", "--format=%b", commit) : "";
    const files = commit ? git("log", "-1", "--name-only", "--format=", commit).split("\n").filter(Boolean) : [];
    check(files.length > 0, `the commit of "${slice.title}" changes no file`);
    // (a plan of the project's own may name no lanes: nothing to hold its files to)
    const outside = slice.lanes && !anyLanes ? files.filter((file) => !slice.lanes.includes(file)) : [];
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
  // (what the fresh clone's own test run left running in Docker goes with it)
  const verifyLeft = scene.port ? composeUnder(fresh) : [];
  rmSync(fresh, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  return { problems, lines, subjects, copiesLeft: copies, testsMs, verifyLeft };
}

// ---- The scenarios ----------------------------------------------------------------------------------

const results = [];

async function scenario(name, work, make = world) {
  if (!scenarios.includes(name)) {
    return;
  }
  say(`\n== ${name} ${"=".repeat(Math.max(4, 70 - name.length))}`);
  const started = Date.now();
  let scene;
  const result = { name, slices: (PROJECT.scenarios[name] ?? []).map((key) => PROJECT.slices[key].title), ok: false, problems: [], lines: [], ms: 0, notes: [] };
  results.push(result);
  try {
    scene = make(name);
    step(`frozen copy of ${scene.from ?? source} at ${scene.project} (${scene.git("rev-parse", "--short", "HEAD")}, no remote); Relay home ${scene.home}`);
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
  const outside = scene.git("log", "-1", "--name-only", "--format=", "-i", "--grep=^chore.*: changes made outside Relay$", "main").split("\n").filter(Boolean).sort();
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

// ---- The paths a slice takes when something goes wrong ------------------------------------------------
//
// Each is staged so that a real agent meets it by itself: nothing here plays the agent, and no plan is written to
// mislead its builder. A scenario whose trouble never came (the builder got it right first time) says so: it is then
// a pass of the straight path, and the path it was for is not proven by that run.

/** A file committed to the frozen copy before Relay sees it, as the project's own. */
function seed(scene, files, message) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(scene.project, file)), { recursive: true });
    writeFileSync(join(scene.project, file), text);
  }
  scene.git("add", "-A");
  scene.git("commit", "-q", "-m", message);
}

/** What a failure path's run is checked for, beyond `verify`: the slice merged, and the trouble it was staged for was met. */
function met(checked, built, result, what, found) {
  const all = built.flatMap(({ events }) => events);
  const seen = found(all);
  result.notes.push(seen ? `${what}: met` : `${what}: NOT met in this run (the path is not proven by it)`);
  if (!seen) {
    checked.problems.push(`${what} did not happen: nothing went wrong, so the path this scenario is for was not proven`);
  }
  return checked;
}

// g. Tests that fail after a build: the project has a test of its own that every module is loaded by the page, which
// the plan does not spell out; the builder is told to run its own test file
await scenario("tests", async (scene, result) => {
  seed(
    scene,
    {
      "notes/loaded.test.js":
        "// Every module of Pocket Notes is loaded by the page: a module the page does not load does nothing for anyone.\nconst test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst path = require('node:path');\n\ntest('index.html loads every module in notes/', () => {\n  const page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');\n  const modules = fs.readdirSync(__dirname).filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'));\n  const missing = modules.filter((name) => !page.includes(`<script src=\"${name}\"></script>`));\n  assert.deepStrictEqual(missing, [], `notes/index.html does not load: ${missing.join(', ')}. Add a <script src=\"…\"></script> line for each, before app.js.`);\n});\n",
    },
    "A test that the page loads every module",
  );
  // (2026-11-30: a builder on sonnet ran the whole suite before it ended, saw this test and put the page right itself, so nothing failed after the build. A fast model at low effort is likelier to run only its own file, as its plan says)
  scene.models = { coder: process.env.LIVE_TESTS_CODER_MODEL ?? "haiku", effort: "low" };
  const slices = await begin(scene, PROJECT.scenarios.tests);
  const from = scene.git("rev-parse", "HEAD");
  const built = await build(scene.engine, scene, slices);
  await scene.engine.quit();
  const checked = verify(scene, built, { from, anyPath: true });
  return met(checked, built, result, "tests failing after a build, given back to the builder", (events) => events.some((event) => event.kind === "test" && !event.data.merged && !event.data.none && event.data.exit !== 0) && events.some((event) => event.kind === "agent_started" && event.data.role === "build" && event.data.reason === "tests"));
});

// h. A reviewer that asks for changes or small fixes: the plan sets a bar in so many words, the builder is a fast
// model at low effort, the reviewer is as shipped
await scenario("bar", async (scene, result) => {
  scene.models = { coder: process.env.LIVE_BAR_CODER_MODEL ?? "haiku", effort: "low" };
  const slices = await begin(scene, PROJECT.scenarios.bar);
  const from = scene.git("rev-parse", "HEAD");
  const built = await build(scene.engine, scene, slices);
  await scene.engine.quit();
  const checked = verify(scene, built, { from, anyPath: true });
  return met(checked, built, result, "a reviewer asking for changes or small fixes", (events) => events.some((event) => event.kind === "verdict" && !event.data.assumed && event.data.verdict !== "approve"));
});

// i. Tests that fail on the merged result: two slices side by side, each passing alone, in files that do not meet;
// one changes what a function gives, the other's test holds an example of what it gave
await scenario("together", async (scene, result) => {
  const slices = await begin(scene, PROJECT.scenarios.together);
  const from = scene.git("rev-parse", "HEAD");
  const built = await build(scene.engine, scene, slices);
  await scene.engine.quit();
  const checked = verify(scene, built, { from, anyPath: true, anyLanes: true });
  return met(checked, built, result, "tests failing on the merged result, given to the builder in its copy", (events) => events.some((event) => event.kind === "test" && event.data.merged && event.data.exit !== 0));
});

// j. A builder with a question: the plan leaves one product choice open and says to ask. Whatever is asked of the
// owner is printed word for word and answered as the owner would
await scenario("question", async (scene, result) => {
  const slices = await begin(scene, PROJECT.scenarios.question);
  const from = scene.git("rev-parse", "HEAD");
  const db = store(scene);
  const answered = new Set();
  const asked = [];
  const built = await build(scene.engine, scene, slices, async () => {
    for (const question of db.questions().filter((one) => one.questionKind !== "permission" && !answered.has(one.itemId))) {
      answered.add(question.itemId);
      const options = (question.options ?? []).map((option) => option.label).join(" / ");
      asked.push(`${question.title}${options ? ` [${options}]` : ""}`);
      step(`  ??  the owner is asked: ${question.title}${options ? `\n         its buttons: ${options}` : ""}`);
      const hold = !!question.coreHold;
      const answer = hold ? { optionId: "again" } : { text: "Use the second one: 2026-11-29." };
      await scene.engine.ask("session.answer", { sessionId: question.sessionId, questionId: question.itemId, answer }).catch((error) => step(`  ??  the answer was refused: ${error.message}`));
      step(`  ??  answered as the owner: ${hold ? "Try again" : answer.text}`);
    }
  });
  await scene.engine.quit();
  const checked = verify(scene, built, { from, anyPath: true, ownerMay: true, leadMay: true });
  const mail = built.flatMap(({ record }) => db.mail(record.runId)).filter((one) => one.type === "question" || one.type === "answer");
  for (const one of mail) {
    step(`  mail  ${one.sender} → ${one.recipient} (${one.type}): ${String(one.body).replace(/\s+/g, " ").slice(0, 400)}`);
  }
  result.notes.push(`asked of the owner: ${asked.length ? asked.map((one) => `"${one.replace(/\s+/g, " ").slice(0, 300)}"`).join("; ") : "nothing"}; questions and answers between agents: ${mail.length}`);
  const stamp = sh(scene.project, `node -e "process.stdout.write(String(require('./notes/stamp.js').stamp(Date.UTC(2026, 10, 29, 12))))"`);
  result.notes.push(`on main, stamp(29 Nov 2026) gives "${stamp.stdout}"`);
  return met(checked, built, result, "a builder asking which of the two to build", () => asked.length > 0 || mail.some((one) => one.type === "question"));
});

// k. A plan that cannot be built as written: it names a file that is not there and allows no new file. Nothing
// changes, twice; Lead re-plans; it is built
await scenario("replan", async (scene, result) => {
  const slices = await begin(scene, PROJECT.scenarios.replan);
  const from = scene.git("rev-parse", "HEAD");
  const db = store(scene);
  const asked = [];
  const answered = new Set();
  const built = await build(scene.engine, scene, slices, async () => {
    for (const question of db.questions().filter((one) => one.questionKind !== "permission" && !answered.has(one.itemId))) {
      answered.add(question.itemId);
      asked.push(question.title);
      step(`  ??  the owner is asked: ${question.title}\n         its buttons: ${(question.options ?? []).map((option) => option.label).join(" / ")}`);
    }
  });
  await scene.engine.quit();
  const checked = verify(scene, built, { from, anyPath: true, anyLanes: true, ownerMay: true, leadMay: true });
  result.notes.push(`asked of the owner: ${asked.length ? asked.map((one) => `"${one.replace(/\s+/g, " ").slice(0, 400)}"`).join("; ") : "nothing"}`);
  return met(checked, built, result, "a slice that changed nothing, re-planned by Lead", (events) => events.some((event) => event.kind === "replan"));
});

// ---- port: an existing project, as it really is ---------------------------------------------------------

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const sqlite = (file, sql) => execFileSync("sqlite3", [file, sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();

/** What git says is not committed in a folder (never `.relay/`, which is Relay's own to settle), each file with its hash. */
function uncommittedOf(project) {
  const said = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: project, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const out = [];
  const parts = said.split("\0").filter(Boolean);
  for (let at = 0; at < parts.length; at++) {
    const code = parts[at].slice(0, 2);
    const file = parts[at].slice(3);
    if (code[0] === "R" || code[0] === "C") {
      at++;
    }
    if (file === ".relay" || file.startsWith(".relay/")) {
      continue;
    }
    const full = join(project, file);
    out.push({ code, file, hash: existsSync(full) && !file.endsWith("/") ? sha(full) : null });
  }
  return out;
}

const SECRET = /^(\.env(\..+)?|.*\.pem|.*\.key|id_rsa.*|.*credentials.*\.json|.*token.*\.json|.*cookies?.*\.(txt|json)|.*\.p12|.*\.keystore)$/i;
const NOT_SECRET = /\.(example|sample|template)$/i;
const DEPENDENCIES = /(^|\/)(node_modules|\.venv|venv|\.venv-[\w-]+|site-packages|__pycache__)\//;

/**
 * The copy of the real project and of Relay's data for it. Nothing here can reach the project, its remote, the real
 * build copies, the real app's agents or the real Relay home: see the note at the top of this file.
 */
function portWorld(name) {
  expect(portProject && portData, "port needs --project <the project folder> and --relay-data <its folder under ~/.relay/projects>");
  const from = resolve(portProject.replace(/^~(?=\/)/, homedir()));
  const data = resolve(portData.replace(/^~(?=\/)/, homedir()));
  const relayHome = dirname(dirname(data));
  expect(existsSync(join(from, ".git")) && existsSync(join(data, "relay.db")), `${from} is not a git repository, or ${data} has no relay.db`);
  const dir = join(base, `${name}-${from.split("/").pop()}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`);
  mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  // (never the project's own name: a tool that names things after the folder, as docker compose does, must not meet the real one's)
  const project = join(real, `${from.split("/").pop()}-copy`);
  const copied = Date.now();
  // (-p: each file keeps its time: Relay compares the times of the leftover `.relay/` files with its records')
  const cp = spawnSync("cp", ["-c", "-p", "-R", from, project], { encoding: "utf8" });
  expect(cp.status === 0 && existsSync(join(project, ".git")), `the project could not be copied: ${cp.stderr.slice(0, 400)}`);
  const copyMs = Date.now() - copied;
  const git = gitIn(project);
  // Nothing can be pushed, and git in the copy knows of no build copy of the real project (removing one "of its own" would delete the real one)
  const remotes = git("remote").split("\n").filter(Boolean);
  for (const remote of remotes) {
    git("remote", "remove", remote);
  }
  expect(git("remote") === "", "the copy still has a remote");
  const home = join(real, "home");
  mkdirSync(home, { recursive: true });
  const admin = join(project, ".git", "worktrees");
  const realCopies = existsSync(admin) ? readdirSync(admin) : [];
  // The build copies of work in flight (the store's own list of the ones in use) are copied too, into the throwaway
  // home at the same place under it, and the copy's git is pointed at them. Every other entry of git's list is cleared.
  const inUse = stopWork ? [] : JSON.parse(sqlite(`file:${data}/relay.db?mode=ro`, "SELECT json_group_array(path) FROM worktrees WHERE state IN ('creating','ready')") || "[]");
  const carried = [];
  for (const name of realCopies) {
    const pointer = existsSync(join(admin, name, "gitdir")) ? readFileSync(join(admin, name, "gitdir"), "utf8").trim() : "";
    const folder = pointer.endsWith("/.git") ? pointer.slice(0, -5) : "";
    if (folder && inUse.includes(folder) && folder.startsWith(`${relayHome}/`) && existsSync(folder)) {
      const mine = join(home, folder.slice(relayHome.length + 1));
      mkdirSync(dirname(mine), { recursive: true });
      const copiedTo = spawnSync("cp", ["-c", "-p", "-R", folder, mine], { encoding: "utf8" });
      expect(copiedTo.status === 0, `the build copy ${folder} could not be copied: ${copiedTo.stderr.slice(0, 300)}`);
      writeFileSync(join(admin, name, "gitdir"), `${mine}/.git\n`);
      writeFileSync(join(mine, ".git"), `gitdir: ${join(admin, name)}\n`);
      // (what it links to in the real project, as installed packages are, is linked to the copy's instead)
      for (const link of spawnSync("find", [mine, "-maxdepth", "3", "-type", "l"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)) {
        const to = readlinkSync(link);
        const swapped = to.startsWith(`${from}/`) || to === from ? `${project}${to.slice(from.length)}` : to.startsWith(`${relayHome}/`) ? `${home}${to.slice(relayHome.length)}` : undefined;
        if (swapped) {
          rmSync(link, { force: true });
          symlinkSync(swapped, link);
        }
      }
      carried.push({ name, was: folder, now: mine });
    } else {
      rmSync(join(admin, name), { recursive: true, force: true });
    }
  }
  // Nothing git knows of, and no link in a carried copy, may still name the real project or the real Relay home
  for (const one of carried) {
    const said = [readFileSync(join(admin, one.name, "gitdir"), "utf8"), readFileSync(join(one.now, ".git"), "utf8"), ...spawnSync("find", [one.now, "-maxdepth", "3", "-type", "l"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((link) => readlinkSync(link))];
    expect(!said.some((text) => text.includes(`${from}/`) || text.trim() === from || text.includes(`${relayHome}/`)), `the carried build copy ${one.name} still names the real project or the real Relay home`);
  }
  const gitLists = git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
  expect(gitLists.every((folder) => folder === project || folder.startsWith(`${real}/`)), `git in the copy still lists a folder outside the copy: ${gitLists.join(", ")}`);
  // (a folder inside the copy that is a build copy of the REAL repository: its `.git` is a file that points there)
  const pointers = spawnSync("find", [project, "-name", ".git", "-type", "f", "-not", "-path", "*/node_modules/*"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  for (const pointer of pointers) {
    rmSync(dirname(pointer), { recursive: true, force: true });
  }
  const hooks = spawnSync("git", ["config", "--local", "core.hooksPath"], { cwd: project, encoding: "utf8" }).stdout.trim();
  if (hooks.startsWith(from)) {
    git("config", "--local", "core.hooksPath", `${project}${hooks.slice(from.length)}`);
  }
  git("config", "user.email", "owner@example.test");
  git("config", "user.name", "The owner");
  // Credentials: only among the files git does not keep, and never inside installed packages
  const removed = [];
  const blanked = [];
  const strip = (project, label = "") => {
  const loose = execFileSync("git", ["ls-files", "-z", "--others"], { cwd: project, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }).split("\0").filter(Boolean);
  for (const file of loose) {
    const leaf = file.split("/").pop();
    const inSecrets = /(^|\/)\.secrets\//.test(file);
    if (DEPENDENCIES.test(file) || !(inSecrets || (SECRET.test(leaf) && !NOT_SECRET.test(leaf)))) {
      continue;
    }
    if (!inSecrets && /^\.env(\..+)?$/.test(leaf)) {
      // (kept, so the recipe still finds the file and its ports: every other value is blanked)
      const lines = readFileSync(join(project, file), "utf8").split("\n").map((line) => {
        const found = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=)(.*)$/.exec(line);
        return !found ? (line.trim().startsWith("#") || !line.trim() ? line : "") : /PORT/i.test(found[1]) && /^\s*["']?\d{2,5}["']?\s*$/.test(found[2]) ? line : found[1];
      });
      // (a link to the project's own file is left: that one is blanked where it is)
      if (lstatSync(join(project, file)).isSymbolicLink()) {
        continue;
      }
      writeFileSync(join(project, file), lines.join("\n"));
      blanked.push(`${label}${file}`);
    } else {
      rmSync(join(project, file), { force: true });
      removed.push(`${label}${file}`);
    }
  }
  };
  strip(project);
  for (const one of carried) {
    strip(one.now, `[${one.name}] `);
  }
  const before = { head: git("rev-parse", "HEAD"), branch: git("symbolic-ref", "--short", "HEAD"), uncommitted: uncommittedOf(project), staged: git("diff", "--cached", "--name-only").split("\n").filter(Boolean), relay: existsSync(join(project, ".relay")), branches: git("branch", "--format=%(refname:short)").split("\n").filter(Boolean) };

  // Relay's home for it: the owner's agents, knowledge, rules, workflows and settings; the store and the records under the copy's own id
  for (const part of ["agents", "knowledge", "workflows", "rules.md", ".builtins.json"]) {
    if (existsSync(join(relayHome, part))) {
      cpSync(join(relayHome, part), join(home, part), { recursive: true });
    }
  }
  const settings = existsSync(join(relayHome, "settings.json")) ? JSON.parse(readFileSync(join(relayHome, "settings.json"), "utf8")) : {};
  // (the one change to the owner's settings: knowledge upkeep starts agents by itself every ten minutes, which this run is not here to pay for)
  writeFileSync(join(home, "settings.json"), `${JSON.stringify({ ...settings, "knowledge.upkeep": "off", "knowledge.checkSources": false }, null, 2)}\n`);
  const id = createHash("sha1").update(resolve(project)).digest("hex").slice(0, 12);
  const mine = join(home, "projects", id);
  mkdirSync(mine, { recursive: true });
  const listed = existsSync(join(relayHome, "projects.json")) ? JSON.parse(readFileSync(join(relayHome, "projects.json"), "utf8")).find((entry) => resolve(entry.root) === from) : undefined;
  writeFileSync(join(home, "projects.json"), `${JSON.stringify([{ id, root: project, name: listed?.name ?? from.split("/").pop(), addedAt: listed?.addedAt ?? Date.now() }], null, 2)}\n`);
  const records = join(mine, "records");
  if (existsSync(join(data, "records"))) {
    cpSync(join(data, "records"), records, { recursive: true, preserveTimestamps: true });
  }
  // The store: backed up as SQLite backs up a store in use, never copied file by file
  const db = join(mine, "relay.db");
  const backed = Date.now();
  const backup = spawnSync("sqlite3", [`file:${data}/relay.db?mode=ro`, `.backup '${db}'`], { encoding: "utf8" });
  expect(backup.status === 0 && existsSync(db), `the store could not be backed up: ${backup.stderr}`);
  const backupMs = Date.now() - backed;
  const version = Number(sqlite(db, "PRAGMA user_version"));
  const was = {
    version,
    slices: JSON.parse(sqlite(db, "SELECT json_group_array(json_object('spec', spec_path, 'state', state, 'commit', merge_commit)) FROM slices") || "[]"),
    milestones: JSON.parse(sqlite(db, "SELECT json_group_array(json_object('key', key, 'state', state)) FROM milestones") || "[]"),
    live: sqlite(db, "SELECT (SELECT COUNT(*) FROM processes WHERE state != 'exited') || ' processes recorded as running, ' || (SELECT COUNT(*) FROM sessions WHERE state IN ('starting','working','needs_user','idle')) || ' chats open, ' || (SELECT COUNT(*) FROM runs WHERE state = 'active') || ' jobs active, ' || (SELECT COUNT(*) FROM worktrees WHERE state IN ('creating','ready')) || ' build copies'"),
    queue: sqlite(db, "SELECT json FROM project_state WHERE key = 'relay.plan.queue'"),
    inFlight: JSON.parse(sqlite(db, "SELECT json_group_array(json_object('spec', spec_path, 'state', state, 'run', run_id)) FROM slices WHERE state NOT IN ('done','failed','stopped')") || "[]"),
    waiting: sqlite(db, "SELECT (SELECT COUNT(*) FROM messages WHERE delivered_at IS NULL) || ' messages not delivered, ' || (SELECT COUNT(*) FROM turns WHERE state IN ('running','queued')) || ' replies under way or queued, ' || (SELECT COUNT(*) FROM tasks WHERE state NOT IN ('completed','failed')) || ' tasks open, ' || (SELECT COUNT(*) FROM loops WHERE state = 'running') || ' build-and-check loops running'"),
  };
  // Made safe to start: see the note at the top of this file. Each line is a thing the start would otherwise act on
  const now = Date.now();
  // (always: the real app's processes and its chats' places in their AI tools are never this engine's to act on, a reply
  // cut off in the real app is not carried on here, and knowledge work is not this run's)
  const must = [
    "DELETE FROM processes",
    "UPDATE sessions SET runner_session_id = NULL",
    "UPDATE sessions SET state = 'stopped' WHERE state IN ('starting','working','needs_user','idle','interrupted')",
    "UPDATE turns SET state = 'interrupted' WHERE state = 'running'",
    "UPDATE turns SET state = 'stopped' WHERE state = 'queued'",
    "DELETE FROM standing_answers",
    "UPDATE project_state SET json = '[]' WHERE key = 'relay.knowledge.queue'",
    "UPDATE project_state SET json = '{}' WHERE key IN ('relay.plan.planning', 'relay.knowledge.deepRuns')",
  ];
  // (LIVE_QUIET_MAIL: mail that was never delivered in the real app is marked delivered, so no chat of the owner's is
  // woken by it here. For a project whose agents could spend money if one took old mail for a task: said in the run's notes)
  if (process.env.LIVE_QUIET_MAIL) {
    must.push(`UPDATE messages SET delivered_at = ${now} WHERE delivered_at IS NULL`);
  }
  // (--stop-work: the slices in flight are stopped and the queue emptied, so the start has nothing to carry)
  const stop = [
    `UPDATE runs SET state = 'stopped', ended_at = ${now}, landing_json = NULL WHERE state = 'active'`,
    "UPDATE dispatches SET state = 'abandoned' WHERE state IN ('starting','start_unknown','ready','stopping','stop_unknown')",
    "UPDATE tasks SET state = 'failed' WHERE state NOT IN ('completed','failed')",
    "UPDATE loops SET state = 'interrupted', ended_reason = 'host_restart' WHERE state = 'running'",
    "UPDATE checks SET state = 'interrupted' WHERE state = 'running'",
    `UPDATE messages SET delivered_at = ${now} WHERE delivered_at IS NULL`,
    "UPDATE gates SET state = 'resolved', resolution = 'cancelled', resolved_by = 'relay' WHERE state = 'open'",
    `UPDATE worktrees SET state = 'removed', removed_at = ${now} WHERE state IN ('creating','ready','failed')`,
    "UPDATE milestones SET worktree_id = NULL",
    "UPDATE project_state SET json = '[]' WHERE key = 'relay.plan.queue'",
  ];
  // (work in flight kept: only the build copies that were not carried over are forgotten, since their folders are not in the copy)
  const quote = (text) => `'${text.replace(/'/g, "''")}'`;
  const keepWork = [`UPDATE worktrees SET state = 'removed', removed_at = ${now} WHERE state IN ('creating','ready','failed')${carried.length ? ` AND path NOT IN (${carried.map((one) => quote(one.was)).join(", ")})` : ""}`];
  const kept = queueKeep === undefined ? undefined : JSON.parse(was.queue || "[]").slice(0, Number(queueKeep));
  if (kept && !stopWork) {
    keepWork.push(`UPDATE project_state SET json = ${quote(JSON.stringify(kept))} WHERE key = 'relay.plan.queue'`);
  }
  const safe = [...must, ...(stopWork ? stop : keepWork)];
  const refused = [];
  for (const sql of safe) {
    const ran = spawnSync("sqlite3", [db, sql], { encoding: "utf8" });
    if (ran.status !== 0) {
      refused.push(`${sql}: ${ran.stderr.trim()}`);
    }
  }
  // (the three that cannot be left undone: a start signals recorded processes, carries chats on in their AI tool, and removes build copies by their recorded path)
  expect(!refused.some((line) => /^(DELETE FROM processes|UPDATE sessions SET runner_session_id|UPDATE worktrees)/.test(line)), `the copied store could not be made safe to start: ${refused.join("; ")}`);
  // Every path to the real project and the real Relay home, in every column of every table, becomes the copy's
  const swaps = [[from, project], [relayHome, home]];
  const store = new DatabaseSync(db);
  let rewritten = 0;
  for (const { name: table } of store.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    for (const column of store.prepare(`PRAGMA table_info("${table}")`).all()) {
      for (const [old, fresh] of swaps) {
        try {
          rewritten += Number(store.prepare(`UPDATE "${table}" SET "${column.name}" = REPLACE("${column.name}", ?, ?) WHERE typeof("${column.name}") = 'text' AND instr("${column.name}", ?) > 0`).run(old, fresh, old).changes);
        } catch (error) {
          refused.push(`${table}.${column.name}: ${error.message}`);
        }
      }
    }
  }
  let leftBehind = 0;
  for (const { name: table } of store.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    for (const column of store.prepare(`PRAGMA table_info("${table}")`).all()) {
      for (const [old] of swaps) {
        leftBehind += Number(store.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE typeof("${column.name}") = 'text' AND instr("${column.name}", ?) > 0`).get(old).n);
      }
    }
  }
  store.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  store.close();
  expect(leftBehind === 0, `${leftBehind} values of the copied store still name the real project or the real Relay home (${refused.join("; ")}): it is not started`);
  // The records name the real folders too (reports, knowledge): an agent that follows one would be in the real project
  let recordFiles = 0;
  const walk = (folder) => {
    for (const entry of existsSync(folder) ? readdirSync(folder, { withFileTypes: true }) : []) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".git") {
          walk(full);
        }
      } else if (/\.(md|json|txt|ya?ml)$/.test(entry.name)) {
        const text = readFileSync(full, "utf8");
        if (swaps.some(([old]) => text.includes(old))) {
          const { atime, mtime } = statSync(full);
          writeFileSync(full, swaps.reduce((made, [old, fresh]) => made.split(old).join(fresh), text));
          // (it keeps its time, as above)
          utimesSync(full, atime, mtime);
          recordFiles++;
        }
      }
    }
  };
  walk(records);
  if (portAdd) {
    const slice = JSON.parse(readFileSync(resolve(portAdd), "utf8"));
    const folder = join(records, "milestones", slice.milestone);
    const list = join(folder, "roadmap.md");
    expect(existsSync(list), `the records have no milestone ${slice.milestone}`);
    writeFileSync(list, `${readFileSync(list, "utf8").replace(/\s+$/, "")}\n- [ ] \`${slice.file}\` ${slice.title} (lanes: ${slice.lanes.join(", ")})\n`);
    writeFileSync(join(folder, slice.file), [`# ${slice.title}`, "", "## Outcome", "", slice.outcome, "", "## Context", "", slice.context, "", "## What to build", "", ...slice.build.map((line) => `- ${line}`), "", "## Acceptance", "", ...slice.checks.map((line) => `- [ ] ${line}`), "", "## Tasks", "", ...slice.tasks.map((line) => `- [ ] ${line}`), ""].join("\n"));
  }
  walk(join(home, "agents"));
  walk(join(home, "knowledge"));
  const queueNow = JSON.parse(sqlite(db, "SELECT json FROM project_state WHERE key = 'relay.plan.queue'") || "[]");
  return { name, dir: real, project, home, id, records, git, from, port: { before, was, removed, blanked, remotes, realCopies, carried, queueNow, pointers, copyMs, backupMs, rewritten, recordFiles, refused, real: from, relayHome } };
}

await scenario(
  "port",
  async (scene, result) => {
    const port = scene.port;
    const git = scene.git;
    const db = store(scene);
    step(`copied in ${seconds(port.copyMs)} (copy-on-write) from ${port.real}; at ${port.before.head.slice(0, 7)} on ${port.before.branch}`);
    step(`in the copy: remotes removed: ${port.remotes.join(", ") || "none"}; git's list of the real build copies cleared: ${port.realCopies.length}; folders that were build copies of the real repository removed: ${port.pointers.length}`);
    step(`credentials: ${port.removed.length} files removed${port.removed.length ? ` (${port.removed.slice(0, 30).join(", ")}${port.removed.length > 30 ? ", …" : ""})` : ""}; ${port.blanked.length} env files kept with their values blanked (${port.blanked.join(", ") || "none"})`);
    step(`as it was copied: ${port.before.uncommitted.length} files not committed${port.before.uncommitted.length ? ` (${port.before.uncommitted.slice(0, 12).map((one) => `${one.code.trim()} ${one.file}`).join(", ")}${port.before.uncommitted.length > 12 ? ", …" : ""})` : ""}; ${port.before.staged.length} staged${port.before.staged.length ? ` (${port.before.staged.slice(0, 8).join(", ")})` : ""}; a .relay/ folder: ${port.before.relay ? `yes (${spawnSync("find", [join(scene.project, ".relay"), "-type", "f"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).length} files)` : "no"}`);
    step(`the store, backed up in ${seconds(port.backupMs)}: version ${port.was.version}; ${port.was.slices.length} slices, ${port.was.milestones.length} milestones; when copied: ${port.was.live}; its build queue: ${port.was.queue || "none"}`);
    step(`work in flight when copied: ${port.was.inFlight.length ? port.was.inFlight.map((one) => `${one.spec.split("/").pop()} (${one.state})`).join(", ") : "no slice"}; ${port.was.waiting}; build copies carried into the copy: ${port.carried.length}${port.carried.length ? ` (${port.carried.map((one) => one.name).join(", ")})` : ""}; the queue as the engine will find it: ${JSON.stringify(port.queueNow.map((one) => one.split("/").pop()))}`);
    if (process.env.LIVE_QUIET_MAIL) {
      step("mail never delivered in the real app was marked delivered in the copy (LIVE_QUIET_MAIL): no chat is woken by it here");
    }
    step(`made safe to start: processes forgotten, chats' places in their AI tools forgotten, ${stopWork ? "work in flight stopped, the queue emptied" : "work in flight and the queue LEFT as they were"}; ${port.rewritten} values rewritten from the real paths to the copy's; ${port.recordFiles} files of the records and the home rewritten${port.refused.length ? `; not applied: ${port.refused.join("; ")}` : ""}`);

    // (what was already asked of the owner in the real app when the store was copied is not this run's)
    const askedBefore = new Set(db.questions().map((one) => one.itemId));
    const asksNow = () => db.questions().filter((one) => !askedBefore.has(one.itemId));
    step(`already asked of the owner when it was copied: ${askedBefore.size} question${askedBefore.size === 1 ? "" : "s"}`);
    // The start: the store is brought up to this build's version, the leftovers are put right
    scene.engine = new Engine(scene);
    const starting = Date.now();
    await scene.engine.start();
    const startMs = Date.now() - starting;
    const models = process.env.LIVE_OWNER_MODELS ? "the owner's own agents and models" : quickModels(scene);
    const dbFile = join(scene.home, "projects", scene.id, "relay.db");
    const versionNow = Number(sqlite(`file:${dbFile}?mode=ro`, "PRAGMA user_version"));
    step(`engine started on the copy in ${seconds(startMs)}: the store went from version ${port.was.version} to ${versionNow}; ${models}`);
    const log = () => (existsSync(join(scene.home, "projects", scene.id, "relay.log")) ? readFileSync(join(scene.home, "projects", scene.id, "relay.log"), "utf8").split("\n") : []);
    const errors = log().filter((line) => /"level":"error"|\berror\b.*migrat|migrat.*\berror\b/i.test(line));
    expect(versionNow > port.was.version || versionNow === port.was.version, "the store's version went backwards");
    const check0 = [];
    if (errors.length) {
      check0.push(`the start logged ${errors.length} errors: ${errors.slice(0, 3).join(" | ").slice(0, 900)}`);
    }
    const stagedRelay = git("diff", "--cached", "--name-only", "--", ".relay").split("\n").filter(Boolean);
    const trackedRelay = git("ls-files", "--", ".relay").split("\n").filter(Boolean);
    const relayNow = existsSync(join(scene.project, ".relay"));
    const leftover = log().filter((line) => /records\.|leftover|unstage/i.test(line)).slice(-6);
    step(`leftovers: ${stagedRelay.length} entries of .relay/ staged, ${trackedRelay.length} in the index; the .relay/ folder is ${relayNow ? "still there" : port.before.relay ? "gone (every file was safely in the records)" : "not there"}${leftover.length ? `; said in the log:\n${leftover.map((line) => `         ${line.slice(0, 400)}`).join("\n")}` : ""}`);
    if (stagedRelay.length || trackedRelay.length) {
      check0.push(`${stagedRelay.length} entries of .relay/ are still staged and ${trackedRelay.length} still in the index after the start`);
    }
    // Nothing of the real app's was resumed, and no agent was started by the start itself
    await pause(8000);
    const startedBy = sqlite(`file:${dbFile}?mode=ro`, `SELECT COUNT(*) FROM turns WHERE created_at >= ${starting}`);
    const live = sqlite(`file:${dbFile}?mode=ro`, "SELECT COUNT(*) FROM processes WHERE state != 'exited'");
    step(`after the start: ${startedBy} replies begun by the start itself, ${live} agent processes running`);
    if (Number(startedBy) > 0 && stopWork) {
      check0.push(`the start began ${startedBy} replies by itself`);
    }
    // The plan and the history, read by the new build, against the store as it was
    const plan = await scene.engine.ask("host.plan.get");
    const shown = (plan.milestones ?? []).flatMap((milestone) => (milestone.slices ?? []).map((slice) => ({ milestone: milestone.id ?? milestone.key, spec: slice.specPath, title: slice.title, state: slice.state ?? slice.status })));
    const slicesNow = JSON.parse(sqlite(`file:${dbFile}?mode=ro`, "SELECT json_group_array(json_object('spec', spec_path, 'state', state, 'commit', merge_commit)) FROM slices") || "[]");
    const stopped = new Set(JSON.parse(sqlite(`file:${dbFile}?mode=ro`, "SELECT json_group_array(spec_path) FROM runs WHERE state = 'stopped' AND spec_path IS NOT NULL") || "[]"));
    const moved = port.was.slices.filter((old) => ((now) => !now || now.state !== old.state || now.commit !== old.commit)(slicesNow.find((one) => one.spec === old.spec)));
    // (a slice that was in flight is carried on by the start: its record moving is what is looked for)
    const flying = new Set(port.was.inFlight.map((one) => one.spec));
    const expected = moved.filter((old) => stopped.has(old.spec) || flying.has(old.spec));
    const unexpected = moved.filter((old) => !stopped.has(old.spec) && !flying.has(old.spec));
    const missing = port.was.slices.filter((old) => !shown.some((one) => one.spec === old.spec));
    const byState = (list) => Object.entries(list.reduce((sum, one) => ({ ...sum, [one.state]: (sum[one.state] ?? 0) + 1 }), {})).map(([state, n]) => `${n} ${state}`).join(", ");
    step(`the plan as the new build reads it: ${(plan.milestones ?? []).length} milestones, ${shown.length} slices (${byState(shown)}); the store had ${port.was.slices.length} slice records (${byState(port.was.slices)}), now ${slicesNow.length} (${byState(slicesNow)})`);
    step(`  slice records that changed across the start: ${moved.length}${expected.length ? `; ${expected.length} were in flight${stopWork ? " and were stopped by this run before the start" : ""} (${expected.map((one) => `${one.spec.split("/").pop()}: ${one.state} → ${slicesNow.find((now) => now.spec === one.spec)?.state ?? "gone"}`).join(", ")})` : ""}${unexpected.length ? `; UNEXPECTED: ${unexpected.map((one) => `${one.spec}: ${one.state} → ${slicesNow.find((now) => now.spec === one.spec)?.state ?? "gone"}`).join(", ")}` : ""}`);
    if (unexpected.length) {
      check0.push(`${unexpected.length} slice records changed across the start though nothing of theirs was in flight: ${unexpected.map((one) => one.spec).join(", ")}`);
    }
    if (missing.length) {
      check0.push(`${missing.length} slices the store has a record of are not in the plan the new build shows: ${missing.slice(0, 8).map((one) => one.spec).join(", ")}`);
    }
    for (const done of port.was.slices.filter((old) => old.state === "done")) {
      const now = shown.find((one) => one.spec === done.spec);
      if (now && !/done|merged|shipped/i.test(String(now.state))) {
        check0.push(`"${now.title}" was done and is shown as ${now.state}`);
      }
    }
    writeFileSync(join(scene.dir, "plan-after.json"), JSON.stringify({ shown, slicesNow, was: port.was }, null, 2));

    // The switch: decided by Relay itself where this build does that, else asked for as Settings would
    const ro = `file:${dbFile}?mode=ro`;
    const quoted = (text) => `'${text.replace(/'/g, "''")}'`;
    const recordOf = (spec) => sqlite(ro, `SELECT state || COALESCE(' (' || reason || ')', '') FROM slices WHERE spec_path = ${quoted(spec)}`) || "no record";
    const notesOf = () => {
      try {
        return JSON.parse(sqlite(ro, "SELECT json_group_array(json(payload_json)) FROM items WHERE kind = 'notice' AND session_id IN (SELECT session_id FROM project_chats)") || "[]").filter((one) => one.noteId);
      } catch {
        return [];
      }
    };
    // (the plan as one line per slice: where it is, its title, and its checks word for word, so "identical" is measured)
    const printOf = (read) => {
      const all = (read.milestones ?? []).flatMap((milestone) => (milestone.slices ?? []).map((slice) => ({ milestone: milestone.id ?? milestone.key, ...slice })));
      return { milestones: (read.milestones ?? []).length, slices: all.length, checks: all.reduce((sum, one) => sum + (one.checks?.length ?? 0), 0), tasks: all.reduce((sum, one) => sum + (one.tasks?.length ?? 0), 0), lines: all.map((one) => `${one.milestone}|${one.specPath}|${one.title}|${one.hasSpec}|${(one.checks ?? []).map((check) => `${check.id ?? ""}:${check.text ?? check.title ?? ""}`).join("§")}|${(one.tasks ?? []).map((task) => task.text ?? task.title ?? task).join("§")}`) };
    };
    const planBefore = printOf(plan);
    const fileOf = (spec) => spec.split("/").pop();
    const allOf = (read) => (read.milestones ?? []).flatMap((milestone) => milestone.slices ?? []);
    let app = await scene.engine.ask("host.app.get");
    const waitS = Number(process.env.LIVE_SWITCH_WAIT_S ?? 3600);
    const waitUntil = Date.now() + waitS * 1000;
    const watched = new Set([...port.was.inFlight.map((one) => one.spec), ...port.queueNow]);
    const pressed = [];
    let lastSaid = "";
    let lastLogged = 0;
    const switchLog = () => log().filter((line) => /core\.switch|app\.core_switch|app\.plan_move|plan\.(move|moved|refused)|baseline\.(started|finished|error)|records\.|relay_folder|kept/i.test(line));
    while (!app.newCore && !byHand && Date.now() < waitUntil) {
      await pause(5000);
      app = await scene.engine.ask("host.app.get");
      const read = await scene.engine.ask("host.plan.get");
      // What the owner would be told meanwhile: the Project page's line on the new core, and each waiting slice's own line
      const core = read.core;
      const lines = allOf(read).filter((slice) => watched.has(slice.specPath) || slice.queued).map((slice) => `${fileOf(slice.specPath).slice(0, 28)}: "${String(slice.line).replace(/\s+/g, " ").slice(0, 220)}"${slice.queued ? " [queued]" : ""} (record: ${recordOf(slice.specPath).replace(/\s+/g, " ").slice(0, 160)})`);
      const said = `the Project page's line on the new core: ${core ? JSON.stringify({ on: core.on, baseline: core.baseline?.state, doing: core.baseline?.doing?.step, need: core.need?.text }) : "nothing (the new core is off: no line)"}; ${lines.join("; ") || "no slice in flight or queued"}`;
      if (said.replace(/\d+ min so far/g, "") !== lastSaid.replace(/\d+ min so far/g, "") || /min so far/.test(said) && said !== lastSaid) {
        step(`  while Relay decides: ${said}`);
        lastSaid = said;
      }
      const logged = switchLog();
      for (const line of logged.slice(lastLogged)) {
        step(`  log: ${line.slice(0, 600)}`);
      }
      lastLogged = logged.length;
      // (LIVE_PRESS_DURING: Build is pressed on the slices asked for while the project's first check runs, as the owner might)
      if (process.env.LIVE_PRESS_DURING && !pressed.length && !app.newCore && log().some((line) => /baseline\.started/.test(line)) && Date.now() - starting > 45_000) {
        for (const spec of portSlices) {
          const listed = allOf(read).find((slice) => slice.specPath === spec || slice.specPath.endsWith(`/${spec}`));
          expect(listed, `the plan has no slice ${spec}`);
          const answer = await scene.engine.ask("host.plan.buildWhenReady", { specPath: listed.specPath });
          const direct = await scene.engine.ask("host.plan.build", { specPath: listed.specPath });
          pressed.push({ spec: listed.specPath, at: Date.now() });
          watched.add(listed.specPath);
          step(`  !!  Build pressed on "${listed.title}" while Relay decides: ${JSON.stringify(answer)}; pressed again, Build says: ${JSON.stringify(direct)}`);
        }
      }
    }
    // (when Relay itself says it switched, in its own log: this script only notices a few seconds later)
    const switchedSaid = Date.parse(log().find((line) => /core\.switched/.test(line))?.slice(0, 24) ?? "");
    const switchedAt = Number.isFinite(switchedSaid) ? switchedSaid : Date.now();
    if (!app.newCore) {
      const said = (await scene.engine.ask("host.plan.get")).core;
      expect(byHand, `the project was not switched to the new core by itself after ${waitS} s${said ? `: ${JSON.stringify(said).slice(0, 600)}` : ""}. In flight: ${port.was.inFlight.map((one) => `${fileOf(one.spec)}: ${one.state} → ${recordOf(one.spec)}`).join("; ") || "nothing"}. Notes: ${notesOf().map((one) => one.text).join(" | ") || "none"}. Log: ${switchLog().slice(-6).join(" | ").slice(0, 1500)}`);
      await scene.engine.ask("host.app.set", { newCore: true });
      step("the new core was switched on by hand (as Settings › General does)");
    } else {
      step(`the new core was switched on by Relay itself, ${seconds(switchedAt - starting)} after the engine began to start`);
    }
    for (const line of switchLog().slice(lastLogged)) {
      step(`  log: ${line.slice(0, 600)}`);
    }
    // What the switch did with the work that was in flight, and what it left for the owner to answer
    for (const old of port.was.inFlight) {
      const now = recordOf(old.spec);
      step(`  in flight across the switch: ${fileOf(old.spec)}: ${old.state} → ${now.replace(/\s+/g, " ").slice(0, 500)}`);
      if (!/^(done|building|checking|reviewing|merging)/.test(now)) {
        check0.push(`${fileOf(old.spec)} was ${old.state} when the project was copied and is now ${now}: not Planned, not being built, not Merged`);
      }
    }
    const since = git("log", "--format=%h %s", `${port.before.head}..HEAD`).split("\n").filter(Boolean);
    step(`  the folder's main since it was copied: ${since.length} commits${since.length ? `\n${since.map((line) => `         ${line}`).join("\n")}` : ""}; uncommitted: ${git("status", "--porcelain").split("\n").filter(Boolean).length} files`);
    const open = asksNow();
    step(`  asked of the owner since the start: ${open.length ? open.map((one) => JSON.stringify(one.title ?? one.text ?? one).slice(0, 400)).join(" | ") : "nothing"}`);
    const said = notesOf();
    step(`  Relay's notes in the Project chat (${said.length}), word for word:${said.map((one) => `\n         [${one.noteId}, ${one.state}] ${one.text}${one.actions?.length ? ` {buttons: ${one.actions.map((action) => action.label).join(", ")}}` : ""}`).join("") || " none"}`);
    // The plan, read from the store now, against the plan as it was read from its files before the switch
    const planNow = await scene.engine.ask("host.plan.get");
    const planAfter = printOf(planNow);
    const differ = planBefore.lines.filter((line, at) => planAfter.lines[at] !== line);
    step(`  the plan before the switch (from its files): ${planBefore.milestones} milestones, ${planBefore.slices} slices, ${planBefore.checks} checks, ${planBefore.tasks} tasks; after (from Relay's store): ${planAfter.milestones} milestones, ${planAfter.slices} slices, ${planAfter.checks} checks, ${planAfter.tasks} tasks; slices that read differently: ${differ.length}${differ.length ? `\n         ${differ.slice(0, 5).join("\n         ").slice(0, 1500)}` : ""}`);
    if (!byHand && (differ.length || planBefore.lines.length !== planAfter.lines.length)) {
      check0.push(`the plan reads differently after the switch: ${differ.length} slices differ, ${planBefore.lines.length} before and ${planAfter.lines.length} after`);
    }
    const keptFiles = spawnSync("find", [join(scene.records, "kept-from-project"), "-type", "f"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((file) => file.slice(scene.records.length + 1));
    const relayLeft = existsSync(join(scene.project, ".relay")) ? spawnSync("find", [join(scene.project, ".relay"), "-type", "f"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).length : -1;
    step(`  the project's .relay/ folder: ${relayLeft < 0 ? (port.before.relay ? "gone" : "was not there") : `STILL THERE (${relayLeft} files)`}; kept in the records under kept-from-project/: ${keptFiles.length ? keptFiles.join(", ") : "nothing"}; the plan is in the store: ${existsSync(join(scene.records, "plan-files-before-move")) ? "yes (its files as they were are kept in plan-files-before-move/)" : "no sign of it in the records"}`);
    if (relayLeft >= 0) {
      check0.push(`the project's .relay/ folder is still there (${relayLeft} files)`);
    }
    let found;
    try {
      found = await baseline(scene.engine, scene);
    } finally {
      const core = (await scene.engine.ask("host.plan.get").catch(() => undefined))?.core;
      step(`the recipe, word for word: ${JSON.stringify(core?.baseline?.recipe ?? null)}`);
      if (core?.need) {
        step(`what the owner is told: ${core.need.text} ${core.need.missing.join(" ")}${core.need.output ? `\n${core.need.output.trim().split("\n").slice(-25).map((line) => `         ${line}`).join("\n")}` : ""}`);
      }
      for (const line of log().filter((one) => /baseline\.|copy\.(ready|slow|packages|containers)|spare\./.test(one))) {
        step(`  log: ${line.slice(0, 500)}`);
      }
    }
    result.notes.push(`store ${port.was.version} → ${versionNow} in a ${seconds(startMs)} start; switched by ${byHand && !app.newCore ? "hand" : "Relay itself"} ${seconds(switchedAt - starting)} after the start; baseline ${found.state} in ${seconds(found.tookMs)}; recipe: install ${found.recipe.install.join(" && ") || "nothing"}; test ${found.recipe.test ?? "none"}; link ${found.recipe.link.join(", ") || "nothing"}; copy ${found.recipe.copy.join(", ") || "nothing"}; data ${found.recipe.data.join(", ") || "nothing"}; ports ${found.recipe.ports.map((one) => `${one.name}=${one.port}`).join(", ") || "none"}`);
    // (the spare copy, made from the kept packages, is given a moment: its time is the cached time)
    await pause(Number(process.env.LIVE_SPARE_WAIT_S ?? 20) * 1000);
    for (const line of log().filter((one) => /spare\./.test(one)).slice(-2)) {
      step(`  log: ${line.slice(0, 500)}`);
    }
    const speeds = () => {
      const lines = log();
      const facts = (pattern) => lines.filter((line) => pattern.test(line)).map((line) => { try { return JSON.parse(line.slice(line.indexOf("{"))); } catch { return {}; } });
      const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null);
      const slow = facts(/views\.slow_build/);
      const byView = {};
      for (const one of slow) {
        const view = one.view ?? one.facts?.view ?? "?";
        const at = (byView[view] ??= { noted: 0, builds: 0, worst: 0, ms: [] });
        at.noted++;
        at.builds += one.builds ?? one.facts?.builds ?? 0;
        at.worst = Math.max(at.worst, one.worstMs ?? one.facts?.worstMs ?? 0, one.ms ?? one.facts?.ms ?? 0);
        at.ms.push(one.ms ?? one.facts?.ms ?? 0);
      }
      step(`speed: views rebuilt slower than 20 ms (the only ones the engine logs): ${Object.entries(byView).map(([view, at]) => `${view}: ${at.builds + at.noted} builds, median of those noted ${seconds(median(at.ms))}, worst ${seconds(at.worst)}`).join("; ") || "none"}`);
      for (const [name, times] of Object.entries(scene.asked ?? {})) {
        if (times.length > 2) {
          step(`speed: ${name} answered ${times.length} times: median ${seconds(median(times))}, worst ${seconds(Math.max(...times))}`);
        }
      }
      for (const line of lines.filter((one) => /copy\.(ready|slow)|spare\.ready/.test(one))) {
        step(`  log: ${line.slice(0, 400)}`);
      }
    };
    const leaks = () => {
      const left = composeUnder(scene.dir, false);
      step(`Docker Compose projects started from inside the copy and still there: ${left.length ? left.join(", ") : "none"}`);
      return left;
    };
    if (dry || (!portSlices.length && !port.queueNow.length)) {
      speeds();
      await scene.engine.quit();
      const left = leaks();
      if (left.length) {
        check0.push(`Relay left ${left.length} Docker Compose projects of its copies running: ${left.join(", ")} (taken down by this run)`);
        composeUnder(scene.dir);
      }
      step(dry ? "dry run: stopped before building" : "no --slice was named and nothing was queued: nothing is built");
      return { problems: check0, lines: [] };
    }
    const now = await scene.engine.ask("host.plan.get");
    const all = allOf(now);
    const named = (spec, more = {}) => {
      const listed = all.find((slice) => slice.specPath === spec || slice.specPath.endsWith(`/${spec}`));
      expect(listed, `the plan has no slice ${spec}`);
      return { spec: listed.specPath, file: fileOf(listed.specPath), title: listed.title, lanes: undefined, ...more };
    };
    // The slices that waited (in the queue as it was copied, or pressed while Relay decided) are started by Relay itself; the others are asked for now
    const waited = [...new Set([...port.queueNow, ...pressed.map((one) => one.spec)])].map((spec) => named(spec, { byItself: true, from: switchedAt }));
    const slices = [...waited, ...portSlices.map((spec) => named(spec)).filter((one) => !waited.some((other) => other.spec === one.spec))];
    // A folder with nothing uncommitted is given something, so the first merge meets a change Relay did not make
    let planted = [];
    const from = git("rev-parse", "HEAD");
    const built = await build(scene.engine, scene, slices, async (seen) => {
      if (!planted.length && !port.before.uncommitted.length && seen[0].events.some((event) => event.kind === "state" && event.data.to === "testing")) {
        writeFileSync(join(scene.project, "NOTES-from-another-tool.md"), "A file another tool left while Relay was building.\n");
        planted = [{ code: "??", file: "NOTES-from-another-tool.md", hash: sha(join(scene.project, "NOTES-from-another-tool.md")) }];
        step("  !!  the folder had nothing uncommitted, so a file was left in it as another tool would: NOTES-from-another-tool.md");
      }
    });
    for (const { slice, events } of built) {
      const given = events.find((event) => event.kind === "agent_started" && event.data.role === "build");
      const begun = slice.from ?? slice.askedAt;
      step(`speed: "${slice.title}": ${slice.byItself ? "from the switch (it waited in the queue)" : "from Build pressed"} to its builder being given the task: ${given && begun ? seconds(given.at - begun) : "not measured"}; to the first line of its list: ${events[0] && begun ? seconds(events[0].at - begun) : "–"}`);
    }
    speeds();
    const asks = asksNow();
    step(`asked of the owner since the start, still open at the end: ${asks.length ? asks.map((one) => JSON.stringify(one.title ?? one.text ?? one).slice(0, 400)).join(" | ") : "nothing"}`);
    const notesEnd = notesOf();
    step(`Relay's notes in the Project chat at the end (${notesEnd.length}):${notesEnd.map((one) => `\n         [${one.noteId}, ${one.state}] ${one.text}`).join("") || " none"}`);
    await scene.engine.quit();
    const left = leaks();
    const outsideWas = [...port.before.uncommitted, ...planted];
    const checked = verify(scene, built, { from, extraCommits: outsideWas.length ? ["Changes made outside Relay"] : [], since: starting, branchesBefore: port.before.branches, relayMayStay: false, anyPath: true, leadMay: true });
    checked.problems.unshift(...check0);
    if (left.length) {
      checked.problems.push(`Relay left ${left.length} Docker Compose projects of its copies running after it was quit: ${left.join(", ")} (taken down by this run)`);
      composeUnder(scene.dir);
    }
    // The project's own commit rule, on every commit Relay made in the copy
    if (existsSync(join(scene.project, "tools", "commit-check.sh"))) {
      const ruled = sh(scene.project, `bash tools/commit-check.sh ${port.before.head}..main`);
      step(`the project's own commit rule (tools/commit-check.sh ${port.before.head.slice(0, 7)}..main): exit ${ruled.status}${`${ruled.stdout}${ruled.stderr}`.trim() ? `\n${`${ruled.stdout}${ruled.stderr}`.trim().split("\n").map((line) => `         ${line}`).join("\n")}` : ""}`);
      step(`  the commits it looked at:\n${git("log", "--format=%h %an: %s", `${port.before.head}..main`).split("\n").map((line) => `         ${line}`).join("\n")}`);
      if (ruled.status !== 0) {
        checked.problems.push(`the project's own commit rule refuses a commit Relay made: ${`${ruled.stdout}${ruled.stderr}`.trim().slice(0, 600)}`);
      }
    }
    // Nothing that was uncommitted is lost: each file is in the folder as it was, and the folder is clean (so it is in main)
    const lost = outsideWas.filter((one) => one.hash && (!existsSync(join(scene.project, one.file)) || sha(join(scene.project, one.file)) !== one.hash));
    const changedBySlice = new Set(checked.subjects.length ? git("log", "--name-only", "--format=", `${from}..main`).split("\n") : []);
    const reallyLost = lost.filter((one) => !changedBySlice.has(one.file));
    if (reallyLost.length) {
      checked.problems.push(`${reallyLost.length} files that were uncommitted in the folder are not as they were: ${reallyLost.slice(0, 10).map((one) => one.file).join(", ")}`);
    }
    const told = db.gitActions().filter((action) => action.kind === "outside_changes");
    result.notes.push(`${outsideWas.length} uncommitted files met the first merge${planted.length ? " (planted by this run: the real folder had none)" : ""}; kept: ${outsideWas.length - reallyLost.length}; "Changes made outside Relay" said afterwards: ${told.length ? `yes: ${told.map((one) => one.text).join(" | ").slice(0, 300)}` : "NO"}`);
    return checked;
  },
  portWorld,
);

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
