# Performance: lean when idle, instant with agents

Status: **audit done 2026-11-29 (owner: "do all batches"); built in five batches on `feat/perf`, released as 1.0.1.**

From three read-only audits of v1.0.0 (engine, window, the path of one message) and measurements. Each item says
where, what, and the fix. Timings marked (est.) were read from code, not measured.

## Measured before

- Idle, one small project: ~310 MB over five processes (engine 70–90 MB); CPU ~0 on Home, Board, Product.
- New chat, Send → first word (Claude Code): ~6 s p50, 9–10 s p90. Warm chat: ~1.2 s.
- Spawn → `initialize`: 1.53 s p50 (Antigravity 0.34 s: ~1.2 s is `npx` + adapter boot). `session/new` 0.86 s.
- First prompt of a process is ~2.6 s slower than later ones.
- A turn: 72 stream updates at p90; ~41 item writes per assistant message.
- Dev store after 3 days: 2,345 items, 6.6 MB payload JSON (80% tool calls).

## Batch 1: background waste, store (low risk)

1. **Idle agents are never closed in the app.** `SessionManager.retireIdle` (`src/runtime/sessions/SessionManager.ts:676`)
   is only called from `src/extension.ts:60`. Fix: in `src/app/engine/main.ts`, keep the most recently used live
   sessions warm (an LRU cap, 5 per project, never one with a turn running or carried on) and close the rest; also
   close any idle for 30 min. Helpers that finished normally are closed too (`Orchestrator.ts:555,742` only close on stop).
2. **Usage and model reads spawn agents round the clock.** `src/app/engine/main.ts:300` (`usage.refresh` every 5 min,
   `force: true`), `:344` (`subs.readModels()` every 15 min), `Runtime.ts:424` (after every turn, at most once a minute),
   `UsageService.ts:149-158`, `Runtime.ts:401-420`. Fix: drop `force` on the timer; run the timers only while a session
   is working or the window is visible/focused (read on focus when stale > 15 min); prefer Claude's pushed limit
   events (`UsageService.ts:98`) during work; delay the after-reply read until no turn has run for 30 s.
3. **Each internal (usage/probe) chat leaves a bare git repo** in `~/.relay/records` (5,967 repos, 466 MB):
   `Changes.recordOf` (`src/runtime/changes/Changes.ts:83-110`) for the mkdtemp folder. Fix: no change record and no
   snapshot for internal sessions (`SessionManager.ts:767` is not gated on internal); delete internal sessions' rows
   after use; prune existing orphan repos once at engine start (only repos whose folder no longer exists; never a
   project's own records).
4. **SQLite.** `StoreCore.get/all/run` (`src/runtime/store/StoreCore.ts:171-184`) prepare on every call: add a
   `Map<sql, StatementSync>` cache. No index on `items(turn_id)`: a NEW migration version adding
   `CREATE INDEX items_turn ON items(turn_id, ordinal)` (never edit an existing migration).
5. **Per-chunk writes.** `Timeline.chunk` (`src/runtime/sessions/Timeline.ts:89-94`) rewrites the whole text per chunk;
   `JournalStore.upsertItem` (`:225-275`) is a transaction with getSession + getItem + UPDATE + getItem. Fix: buffer
   chunk text and flush every 50 ms and on tool call, question, cut, turn end (`sendTurn` must flush before
   `liftSummary`, `SessionManager.ts:974`); skip the read-back for streamed writes.
6. **Log.** `engine/main.ts:67-72` does `statSync` + `appendFileSync` per line; `AcpTransport.ts:17-30` logs every
   `session/update`. Fix: keep an fd and a size counter; do not log `session/update` receives.
7. **Timing for later batches:** log each view build's ms (ViewHub) when over 20 ms, into the existing health/slow notes.

## Batch 2: the chat feels instant

8. **The owner's message waits for the runner.** New chat: `webview/app/chat/ChatView.tsx:804` awaits `session.open`
   then `:811` sends. Closed chat: `Runtime.ts:966-976` awaits `sessions.resume` before `sessions.send` writes the
   user message; `SessionManager.send` (`:436-440`) refuses when not live. Fix: write the session row, the turn and the
   user message first and return; start/resume the runner in the background; the turn is sent when it is live ("queued
   before live"); the chat shows "starting". A start that fails says so on the turn, with what was tried.
9. **The window reloads the whole transcript per frame while streaming.** `ChatView.tsx:92-102,134-152` →
   `Runtime.ts:945-948` (`session.transcript`, all turns and items parsed) → clone → contextBridge copy
   (`src/app/main/preload.ts:14,54,95-97`) → `buildTranscript` twice (`ChatView.tsx:184,188`) → every `ExchangeView`
   redraws; `Markdown.tsx:14` lexes on every render. Fix: (a) `React.memo(Markdown)` + `useMemo` on the lexer;
   (b) `React.memo(ExchangeView)` on a signature of its items' `itemId:revision` + turn state, `actions` stable via a
   ref; (c) incremental load: `session.transcript` takes `afterUpdatedAt`, the window keeps items in a Map by itemId and
   merges, unchanged items keep identity; full reload as the fallback; (d) the slim projection the app's chat needs.
10. **A lead chat waiting on helpers redraws ~10×/s.** `ChatView.tsx:105-119,137-143`: three sequential requests each
    with a setState; `job.view` fetched in the app where `JobStrip` is never drawn (`:349`). Fix: skip `job.view` when
    `inside`; one batched state update; keep previous state when deep-equal (`sameValue`, `src/shared/patch.ts`).
11. **The shell re-renders whole.** `webview/app/shell/Shell.tsx:272-944`: `useNow(true, 20_000)` at `:305`; `entriesOf`
    twice (`:316`, `acts.ts:76`), `needsOf` twice, `chatRows`, `commandsOf` per render; `inside` (`:509-525`) new each
    render and a dep of ChatView's memo; unthrottled `useWidth` (`:142-149`). Fix: `useMemo` on the view objects
    (already stable by `applyPatch`); stable `inside`; `memo(ChatView)`; `now` only in the leaves that print times;
    rAF-debounce width. `shell/Roadmap.tsx:140-179,233-264`: nodes rebuilt per shell render: pass `selected` as
    primitives, hoist constants.
12. `.k-ex` gets `content-visibility: auto; contain-intrinsic-size: auto 200px` (kit.css:2670) — check stick-to-bottom.
13. Small: `Slices.tsx:441,483` fetch the whole transcript for one question title; `kit/SlideOver.tsx:15-27` effect
    keyed on a new closure; `kit/Changes.tsx:141` note typing redraws every diff line (own component, memo per file).

## Batch 3: the engine stays cool while agents work

14. **Dashboard rebuilt from every chat's full history up to 4×/s.** `src/plan/views.ts:22` (`tables: 'all'`,
    `everyMs: 250`), always watched (`src/app/engine/needsWatch.ts:74`); `buildDashboard`
    (`src/runtime/board/dashboard.ts:114,146-147`) does `listTurns` + `listItems` for every session. Fix: streamed
    item updates do not invalidate it (item kind on the change event; only question/summary/assistant-message
    inserts and turn/session/run events do); replace `listItems` in `node()` with targeted queries (open questions,
    last summary or assistant message, first user message); skip done sessions outside `recent: 12`. The outputs
    must stay identical: test the new builder against the old on fixtures.
15. **Plan view rebuilt on every store change, uncached.** `views.ts:21`; `PlanService.get`
    (`src/plan/PlanService.ts:467`) → `load()` (`:60-63`) re-reads every roadmap, spec and report file
    (`Roadmap.ts:512-554`, `Receipts.ts:239-254`); `sliceRecords.list(root)` twice, then per milestone (`:342`); N+1
    per slice; `plannedCheck` per unstarted slice (`:412`) → `riskRules` (`runtimeDeps.ts:261`) → `projectAreas()`
    twice uncached (`Knowledge.ts:142`) + `resolveProjectCheck` (`projectCheck.ts:92`), again at `:509-510`;
    `planningNow` full `listItems` (`:92`, `:217`). Fix: cache `load()`'s file half behind the existing
    `watchRecords` → `touched` (with a 30 s safety refresh); narrow the view's tables to slices, runs, loops,
    milestones, worktrees, sessions, slice_*; hoist records, riskRules, resolveProjectCheck out of the loops.
16. `job:` (500 ms, all tables) the same narrowing. `activity:` uses `listTurnItems` per turn (helped by the index).
17. `engine/records.ts:54,12,196`: sync `execFileSync` git on records change → async. `knowledgeFor`
    (`runtimeDeps.ts:149-156`) cache by path+mtime. `getSession` parsed 3–6× per operation: a small per-tick cache.

## Batch 4: faster starts

18. **Spawn the adapter directly.** `ProcessSpawner.ts:68-74` runs `$SHELL -l -c exec npx <adapter>@<version>`
    (`src/shared/settings.ts:28`, `runtimeDeps.ts:137`). Fix: resolve the adapter's entry once (npx cache path, or
    install it into Relay's own folder at first use) and spawn `node entry` with a login-shell environment captured
    once at engine start and reused; fall back to today's command when resolution fails. Saves ~0.7–1.2 s and one
    process per agent.
19. **One warm spare per runner kind**, past `initialize`, taken by the next open and refilled after 2 s; none while
    the window is hidden and nothing works; closed with the engine. Check the adapter only uses `session/new`'s cwd.
20. **Slice build start is serial.** `SliceRuns.ts:68` awaits the Lead's cold open, then run, snapshot, worktree
    (`RunFolders.ts:82`, `Worktrees.ts:349-451`), then the Coder's cold open (`Orchestrator.ts:436`). Fix: Lead's
    row first, its runner in the background; start the pipeline at once; make the worktree while the Coder's process
    spawns.
21. **Git snapshots.** `SessionManager.ts:767,770,783-789,317-320`; `Changes.ts:147-167,292`. Fix: cache the prefix
    per folder; folder and project snapshots with `Promise.all`; a queued turn reuses the previous `after` as
    `before`; base snapshot while the runner starts; `setOption` round trips (`:418-425`) in parallel. Never send
    the prompt before the before-snapshot is done.
22. App start: `readShellEnv` (`src/app/main/main.ts:404,834`) sync with a 5 s timeout before the window: cache to
    disk, refresh async.

## Batch 5: lower priority

23. Engines of idle projects: started lazily (when shown, or when it has queued/carried work or a need to watch),
    stopped after 30 idle minutes with nothing live, queued or carried (`src/app/main/main.ts:865-867`). "Build when
    ready", notifications and the needs count must still work: the main process keeps each project's last needs count.
24. PDF viewer (`webview/app/viewer/Viewer.tsx:345-383`): pages drawn lazily with an IntersectionObserver, canvases
    released off-screen, `loadingTask.destroy()` on cleanup.
25. Text viewer (`Viewer.tsx:175-189`): `content-visibility` on chunks of 200 lines.
26. `preload.ts`: hand the MessagePort to the page's world (Electron's documented pattern) to drop the second copy.
27. `items` never pruned: tool output over 64 KB kept cut in the item, whole in a side table read on demand;
    `processes` exited rows older than 7 days deleted.

## Rules for every batch

One rule per fact (update `docs/how-relay-works.md` where a rule moves); never edit a run migration; no formatter;
tests for each change; targeted tests while working, one full `npm test` before each commit, commit only on exit 0;
measure before and after where a number is claimed, and write the numbers under "Measured after" below.

## Measured after

(filled in by each batch)

### Batch 1 (built 2026-11-29)

Measured in tests on the fake runner, not yet in the running app:

- Item writes per assistant message: 41 chunks sent back to back are 2 writes (the first chunk, then the rest
  together), where they were 41. 41 chunks 25 ms apart (a one-second message) are 21 writes: the 50 ms window halves
  them, no more. Each gathered write is one UPDATE; before, each was a transaction with three reads.
- Statements made ready for one such turn (a message in, 41 chunks out, the turn ended): 13, with 42 uses of one
  already made; before, all 55 were made afresh.
- Not measured yet (needs the app run for a day): idle memory with chats closed, the count of agents started by
  readings, and `~/.relay/records` after the one-time clearing (5,972 repos on 2026-11-29 before it).

As built, where it differs from the list above:

- Item 1: the five warm places are counted among idle chats only; a chat at work, waiting on the owner, in charge of
  an open job or on a task is neither counted nor closed. A helper is "finished" when no open job has a task of its.
- Item 2: on the timer, a tool that said its own figures in the last 5 minutes is not asked unless its full reading
  is 15 minutes old (what Claude Code pushes is one limit at a time). The main process now tells the engines whether
  the window shows or any project works (`attended`).
- Item 3: the newest reading of what each AI tool offers is a chat of Relay's own that is kept on purpose
  (`runners.probe`); only usage readings and questions asked aside are removed after use. The one-time clearing
  removes a record only when a row of Relay's own names a `relay-usage-XXXXXX` folder directly in the temporary
  folder that is gone, and the record pins nothing. Records with no such row (from another store) are left.
- Item 5: the first chunk of each message is written at once, so the item is in its place in the transcript before
  anything that follows it; only the chunks after it are gathered.
- Item 7: slow builds go to the log (`views.slow_build`), not to Health: a Health note per slow build would put a
  warning in front of the owner several times a second.

### Batch 2 (built 2026-11-29)

Measured in tests and on the fake runner, not yet in the running app:

- Exchanges drawn when the reply under way grows, in a chat of 150 exchanges: 1 (the one that grew), where every
  one of the 150 was drawn before (chat.test, `sameExchange`). A text is read into tokens once however often it is
  drawn, where it was read on every draw.
- A transcript answer, for a made-up chat sized after the store measured above (30 turns, 420 items, 12 commands of
  2.6 KB output a turn): 1,209 KB whole as before; 167 KB as the app's chat now first reads it (steps slim); 7.6 KB
  for each reading while a reply streams (the items written since, plus the session and its 30 turns), where each
  frame carried the whole 1,209 KB.
- A message to a closed chat, on the fake runner (5 runs, the machine busy with a test run): the request answered in
  7 ms (median; 7 to 23) with the turn and the message in the chat, while its agent took 237 ms (202 to 303) to be
  live. A new chat with a first message: answered in 14 ms (11 to 23), live at 250 ms (204 to 373). Before, both
  answered only when the agent was live; with Claude Code that is the 1.5 s + 0.9 s measured above.
- Who helps in a chat: 2 requests a reading inside the app (the helpers and the work, asked together), where there
  were 3 one after another with a change of state each; no change of state when the reading says what it said.
- Not measured (needs the running app): frames while a long reply streams, and how often the window is drawn at rest.

As built, where it differs from the list above:

- Item 8: a new chat started with no message still waits for its agent before it opens (there is nothing to show
  yet, and a start that fails is said on the start page as before). Relay tries a failed start once more itself
  before saying anything, when a message is waiting. A chat that failed or was cut off still refuses a message until
  the owner resumes it. A chat cut off by a restart while it was still starting for its first message is started
  again and the message sent, without being told "you were cut off".
- Item 9c: the key is `afterUpdatedAt`, at or since (two writes can share a millisecond); batch 1's gathered
  `streamItem` writes raise both `updated_at` and the revision. The doubt check is the chat's count of items and the
  sum of their revisions, sent with every answer; a part that does not add up reads the whole chat. No item is ever
  removed from a chat that still exists; a hidden one comes as changed, with `hidden`.
- Item 9d: slim is asked for only by the app's chat; a chat in a tab of its own reads steps whole.
- Item 11: the clock is one context (`ClockProvider`); the pages that print times read it (`useClock`), and so do the
  rail's buttons (the Subscriptions count changes with time alone). Roadmap: the boxes are made again when the plan
  or the pick changes, not on each draw; the canvas is handed the same options and functions each time.
- Item 12 (`content-visibility` on `.k-ex`) is not built. It puts paint containment on each exchange, which would
  clip the full-size picture a message opens (a `position: fixed` box inside the exchange) to that exchange, and
  it makes the height of exchanges not yet drawn a guess, which the scroll to the end on opening a chat and "Show
  earlier messages" both lean on. Neither can be checked without the running app. To build it: draw the picture
  through a portal on the page's body first, then check the scroll in the dev window.

### Build copies (the new core, stage 3; built 2026-11-29)

How long a build copy takes to be ready to work in. Measured on this Mac (APFS), while another test run was using
the machine, on a scratch repository of 2,000 source files with a stand-in for installed packages of 30,000 files
in 1,500 folders (60 MB); `cloneTree` and git as Relay calls them. Not yet measured on a real project with a real
install.

| How the copy gets its packages | Checkout | Packages | Ready in |
| --- | --- | --- | --- |
| Cold: installed in the copy (as before; every copy paid this) | 0.2 s | the project's own install: tens of seconds to minutes | install time |
| Kept, copied byte by byte (a volume that cannot clone or link) | 0.19 s | 7.73 s | 7.9 s |
| Kept, as hard links (a volume that cannot clone) | 0.22 s | 9.16 s | 9.4 s |
| Kept, cloned copy-on-write (`cp -c -R`, APFS) | 0.21 s | 4.03 s | 4.2 s |
| The spare copy taken (`git worktree move`, its own branch) | (done before) | (done before) | 0.08 s |

In the engine tests (a small project, fake runner): a copy that took the spare was ready in well under 2 seconds,
with "packages: already there"; one made without a spare got its packages "from cache", with no install command
run. The baseline is the only install of a key.

What this says: with the spare, pressing Build does not wait on a copy at all. Without one (two builds started
together), a large project's packages are cloned in about 4 seconds: inside the 5-second target, not by much.
Hard links made one file at a time from Node are slower here than a plain copy; that fallback wants batching
before it is relied on.

### The Dashboard read (item 14; built 2026-11-30)

What the real run found on wan-editor's store (507 MB): the Dashboard view made 58 times in a run, 37 s each at the
median, 2,082 of the run's 2,700 seconds; the engine answered nothing else meanwhile.

- `buildDashboard` reads no chat. Of a chat's items it takes its open questions, its last summary, what was first
  asked and the last thing done in a running reply, each by an index (`items_kind`, store migration 62, and
  `items_turn`); what a chat last said is read only for a chat that is the owner's turn and asks nothing. The same
  whole-chat read for "is a question open" is gone from the plan (`planningNow`), the pipeline, the orchestrator
  and the workflows (`JournalStore.openQuestions`).
- The Dashboard view is made again only for the tables it is read from, and not for a word more of a reply or a
  thought (the item's kind is on the change event). The plan view counts only questions among a chat's items.
- No view is made again sooner after it was made than three times what making it took (`REST` in `ViewHub`): at
  most a quarter of the engine's time goes to any one view, however slow it is.

Measured on a made-up store of the same size (578 MB, 510,000 items in 600 chats, 75 jobs with three helpers each), on this Mac
while a full test run was using it: the old builder 1,147 ms, the new one 19 ms (the first, with nothing read yet,
207 ms); what the two return is identical. In the tests: 24,000 items of 1.5 KB, every read of `items` asked of
`EXPLAIN QUERY PLAN` (an index, one row or a chat's questions, no scan), a chat read whole fails the test. Not yet
measured on the owner's real store. Not done of item 14: skipping done chats outside the twelve shown.

### A copy made ready (the real run, 2026-11-30)

wan-editor's kept packages (12,326 files, 274 MB) clone in 4.3 s alone and were logged at 39 s and 235 s in the
engine. The step is two child processes and what Node does between them; each time it came back to the engine it
waited behind a Dashboard build (above), and Node's own removal of a folder comes back once for every folder
inside it. Changed: installed folders are taken out by one `rm -rf` (`removeTree`), the parts' folders and the
data files are cloned side by side, and the Dashboard no longer holds the engine. Not measured again on the real
project.

## Owner's morning, 2026-11-30

The owner's batch (approved 2026-11-30), on `feat/v2-feedback` after the audit fixes.

**How it was measured.** `scripts/morning.mjs` (`src/app/morningBench.ts`): a real engine with scripted agents on a
real repository, the plan in the store and the new core on. A fixed morning: 40 chats, each first asked with a
300 KB message (a pasted picture's worth) and answering with 60 tool calls; half then marked done; one slice built
by the pipeline from start to merge; a few more replies; then the engine's minute's trim. The plan and the Dashboard
are watched throughout, as the window watches them. Run on VS Code's Electron as Node, the commit before the batch
(`d5e837e`, built in a scratch worktree) and the batch, alternately, twice each, on a machine that was also running
another test suite (so the absolute numbers move; the pairs are what to compare).

| | before (`d5e837e`) | after |
|---|---|---|
| Engine CPU time | 4,634 ms; 4,907 ms | 3,850 ms; 2,995 ms |
| Dashboard builds (count / total ms) | 91 / 2,073; 93 / 2,260 | 91 / 302; 68 / 164 |
| Plan builds (count / total ms) | 93 / 167; 95 / 209 | 91 / 162; 67 / 308 |
| Agent processes alive at the end | 5; 5 | 5; 5 |
| Store size | 17,681 KB | 17,717 KB |

What the numbers say, and what they do not:
- The Dashboard costs a seventh to a tenth of what it did: it no longer opens each chat's first message, nor reads the
  chats marked done that it does not show. Its count of builds is still driven by turns and chats' states.
- The plan's builds are as many: its triggers in this morning are slices, jobs and chats, which it does read.
- Agents alive is 5 at the end either way here: one engine, and its 20 open chats fill the five warm places. The
  savings are elsewhere and not in this count: no Lead started for the slice build, the knowledge check's chat closed
  as it ends, the reviewer closed once its step ended (each proven by its own test), and one limit of five across all
  open projects instead of five each.
- The store did not shrink: item 6 (big payloads out of the rows) was not done in this batch.

What was done, each with its test:
1. **Finished chats closed.** A knowledge check's chat when it ends (`Upkeep.begin`); a helper whose step has ended at
   the next trim (`Runtime.trimRules`); no Lead started for a slice built by the new core (`SliceRuns.start`,
   `quietLead`; it starts for a re-plan or a question). Test: `src/app/morning.test.ts`.
2. **The plan and the Dashboard.** The plan view reads only `PLAN_TABLES`; the Dashboard is not made again for tool
   calls; a chat's first line is kept on it once (migration 64: `first_line`, `first_at`, backfilled), and of the chats
   marked done only the 12 most recent and any that asks are read. Test: 600 chats with 200 KB first messages, a tool
   call makes no build, and a build reads nothing of the done chats it does not show and no first message.
   (The baselines' minute tick still makes the plan again while a baseline runs: the plan shows "N min so far".)
3. **One warm-chat limit for the app** (`warmToClose`, `Runtime.warmChats`, `closeWarm` between the engines and the
   main process).
4. **No model reading on a timer.** Read when Subscriptions or the Agents page is opened and the last reading is over
   15 minutes old, when a tool is added or moved to another version, and on request; the card says when they were read.
5. **Claude's agent without npx**, when npx already has the exact pinned version (`directLaunch`); any other command
   as set; npx otherwise.
7. Small ones: the working count is one SQL count, told when a chat's state changes; the git views (`git`,
   `gitGraph`, `gitJob:`) are told by a watch on `.git` (HEAD, refs, stash) with a 30 s backstop; what an agent
   started outside its process group is ended with it (`strays`); copies finished jobs left that no record stands for
   are removed a while after start (`removeLeftoverCopies`).
- Also: Relay never asks for the macOS keychain (`use-mock-keychain`, `keepOffKeychain`); no agent or tool starts in
  the home folder, a guarded folder or none (`workingFolder`).

Not done in that batch, and why:
- **6, big payloads out of the chat rows.** Left for a batch of its own; built on `feat/payloads` (below).
- The `changes:` view still looks again every 5 s while shown: it follows a build copy's files, which change with no
  word to git, so a watch on `.git` does not cover it.

### Item 6: big payloads out of the chat rows (built 2026-11-30, `feat/payloads`)

What wan-editor's store held (read only, 2026-11-30): 524 MB, of which `items.payload_json` 471 MB; steps 390 MB,
the owner's messages 90 MB. Of the characters in steps and messages: pictures 234 MB (the owner's pasted ones, and
pictures a tool read, each held twice: the chat's copy and the tool's own); texts of over 64 KB that are not pictures
only 6.5 MB; and most of the rest steps of 4 to 64 KB each, whose output is held twice (9,076 rows, 180 MB).

As built: a picture of over 4 KB in a message or a step, and any one text of a step of over 64 KB, is written to
`<project home>/blobs/<sha256>` (synced) before its row, which keeps a reference and the first 2,000 characters of a
text. `JournalStore.full` is the one way back, for the chat's transcript (pictures; a chat read whole also its steps'
outputs), `session.item`, and a message sent again to its agent. Lists, the Dashboard and the plan never read a file
(tested: no read while they are made). Message words, replies, thoughts and summaries are never moved, so Copy reply,
`chat_history` and the hand-over notes read exactly what they read before. Rows written before are moved 5 s after the
engine starts, 200 rows or 16 MB a batch, the engine free between batches; the place reached is kept, so a move cut
short carries on. Then files no row names (a deleted chat, a cut-off move), an hour old, are removed. "Delete Relay's
data too" removes the project's folder, its blobs with it. Relay keeps no backups of its own store.

**Giving the room back.** Relay's stores have `auto_vacuum` none, so `PRAGMA incremental_vacuum` does nothing on them.
Chosen: one `PRAGMA auto_vacuum = INCREMENTAL; VACUUM` in place, on Relay's one connection, when nothing has been
written for 30 s and no chat is at work; after it, `incremental_vacuum` gives room back cheaply whenever there is 8 MB
or more of it. Why not `VACUUM INTO` and a swap: swapping the file under the engine's open connection, with its WAL,
is the risky step; an in-place VACUUM is SQLite's own transaction (all or nothing on a crash) and needs no swap. Its
cost is that it holds the engine while it runs: 1.2 s on the made-up store below, once.

Measured on a made-up store of wan-editor's shape (38,280 items: its counts and sizes by kind and band, pictures of
random bytes, 600 chats; `scripts/payloads-bench.mjs`), on this Mac, VS Code's Electron as Node:

| | before | after the move |
|---|---|---|
| Store (`relay.db` + WAL) | 500.8 MB | 256.3 MB (49% smaller) |
| Files in `blobs/` | none | 450, 122.9 MB |
| Engine start (open + `start`), median of 3 | 111 ms | 98 ms |
| The move, the sweep and the VACUUM, in the background | | 5.9 s, of which the VACUUM 1.2 s |

The same with the text limit at 16 KB: 54% smaller. **The store does not shrink by 80% with this rule**: on this
shape what is left in the rows is mostly steps of 4 to 64 KB, each output held twice (the chat's copy, `content`, and
the tool's, `rawOutput`). Read on the real store, moving every text of a step over 4 KB would take out about 83%
(424 of 471 MB, before JSON's escaping). Done in the second pass below; first left for the owner to decide: a lower limit, or keeping a step's
output once (one file for both copies already happens when both are moved: they are the same bytes). In the tests, a
store of 4 MB pictures, 1 MB outputs and many small items shrinks by more than 80%.

The first start of each run of the bench is slower (1.4 to 2.2 s), the first after the store was made: most likely
naming the chats from before chats had titles, which is done once; the medians are of all three.

Not yet measured on the owner's real store, or in the running app.

**Second pass, the same day** (the coordinator, for the owner: "the store to shrink dramatically"):
- A step's output is kept once. Where `rawOutput` is the text `content` shows (as it is, inside a fence the tool put
  round it, or as text blocks of its own), the row keeps a mark of how to make it again, checked exactly when it is
  written; `JournalStore.full` makes it. Rows written before are gone through again (`payloads.moved.2`).
- The limit for a step's texts is 4 KB (64 KB before). Message, reply, thought and summary words still never move;
  the preview is still a text's first 2,000 characters, so lists and the app's chat look the same.
- Opening a chat reads no step's file. The transcript sends a step as its row keeps it (the preview of each long
  text) and reads only its pictures; a step is read whole (`session.item`) when the owner unfolds it (`ToolRow`).
  The Dashboard, lists and the plan read none (tested, with a chat of 360 steps in files: no read on opening it,
  one on unfolding a step).

The same made-up store of wan-editor's shape (plus one chat of 360 steps of its usual size), the same Mac:

| | before | after the move |
|---|---|---|
| Store (`relay.db` + WAL) | 508.0 MB | 80.2 MB (84% smaller) |
| Files in `blobs/` | none | 9,886, 220.8 MB |
| Engine start (open + `start`), median of 3 | 89 ms | 37 ms |
| Opening the 360-step chat as the app does (slim), median of 7 | 8.1 ms, 156 KB | 1.6 ms, 156 KB |
| Opening it read whole (a chat in a tab of its own) | 10.1 ms, 7,313 KB | 1.5 ms, 980 KB |
| Step files read on opening it | 0 | 0 |
| The move, the sweep and the VACUUM, in the background | | 70 s (26,038 rows in batches, the engine free between), of which the VACUUM 0.45 s |
