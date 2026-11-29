# Relay: inventory of failures, blockers and manual interventions

Written 2026-11-29, about 20:30. Read-only investigation: nothing was changed, started or stopped.

## 0. Read this first

**What was read.**

| Source | What it covers |
| --- | --- |
| `~/.relay/projects/b6d93d0cfb67` (wan-editor) store and log | Slices and chats from 2026-11-20 to 2026-11-29. The log starts 2026-11-29 17:53: the installed app had been in real use for about 2.5 hours when this was written. Everything older in this store was carried over from the extension and dev builds. |
| `~/.relay/projects/d494e1f757c4` (tiktok) store and log | 2026-11-29 18:01 to 20:26 only. The first project started from nothing on the installed app. |
| `~/.relay-dev/projects/*` (calculator, Pocket Notes, Habit Tracker) stores and logs | 2026-11-26 to 2026-11-29, sandbox use in the dev window. |
| `~/.relay/health`, `~/.relay-dev/health` | Health notes. |
| git history and reflog of `~/Development/tiktok` and `~/Development/wan-editor` | Read with `git log` / `git reflog` only. |
| Relay's own git history (635 commits since 2026-11-14, 185 of them `fix`) | What kept breaking. |
| `docs/plans/relay-app.md`, `docs/history/decisions-2026-11.md`, `docs/how-relay-works.md`, the memory notes, `~/Development/relay-monitor-2026-11-19/` | Past failures in the owner's and builders' own words. |
| Code, only to name a cause | `src/runtime/worktrees/Worktrees.ts`, `src/runtime/review/ReviewLoop.ts`, `src/runtime/slices/SliceRecords.ts`, `src/app/engine/records.ts`. |

**Limits of the evidence. These matter for every number below.**

- The stores were opened read-only and without their write-ahead log, so the last few minutes of activity may be missing. tiktok was still working while this was read (a fourth slice started at 20:26).
- The stores under-count. Logs record almost every failure at "info" level, so there are only 6 warn/error lines in all eight log files. Slice events only carry detail from 2026-11-22; wan-editor's first three slices have next to none.
- The clearest evidence of pain is the owner's own chat messages, not the slice records. A slice can read "done, no failure" while the owner was typing "are you stuck!?" in its chat.
- Nothing before 2026-11-20 is in a store. For that period there are only documents (the 2026-11-19 monitoring run, the plan's measurements on argus, the memory notes). argus has no store on this machine that I found; its numbers below are quoted from `docs/plans/relay-app.md`, not re-measured.
- The sample of real-project use on the finished app is tiny: 2 projects, 2.5 hours, 5 slices merged. Both projects' first merges failed, which is a strong signal, but it is one evening.

**The one-paragraph finding.** In the sandboxes the pipeline mostly works: 32 of 38 slices went plan → build → check → merge with no failure. On the two real projects it breaks at the points where Relay touches things the owner also touches: the owner's working folder and git index, Relay's own files inside the project, the project's commit hook, the one running copy of the product and its ports, and the build copy's missing packages. Of 201 self-inflicted failure events counted, 41% trace to that one cause. The second cause (21%) is Relay depending on agents to follow a reporting protocol. Real product faults caught by review (the system doing its job) are a separate 81 events and are not the problem. A fourth finding is not a failure count at all: for the hardest work on wan-editor the owner stopped using the pipeline and worked in one long chat for three days.

---

## 1. The numbers

### 1.1 Slices, per project

"Clean" means: merged, with no failed state, no clash, no retry, and the owner never asked for changes. It still includes slices the reviewer sent back once (that is the check working) and slices the owner had to approve. "Clean, first try" means clean and the reviewer approved the first build.

| Project | Started | Merged | Clean | Clean, first try | Failed at least once (failed states) | Sent back by review at least once | Needed the owner's approval before merge | Owner asked for changes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| wan-editor (real) | 45 | 44 | 37 (upper bound, see note) | 13 | 5 (7) | 28 | 10 (all 10 since 2026-11-24, when the outcome review began) | 3 slices |
| tiktok (real) | 4 | 2 | 0 | 0 | 2 (4) | 3 of the 3 that reached review | 3 | 0 |
| calculator (sandbox) | 3 | 3 | 2 | 2 | 1 (1) | 1 | 3 | 0 |
| Pocket Notes (sandbox) | 13 | 13 | 11 | 7 | 1 (2) | 6 | 13 | 2 slices |
| Habit Tracker (sandbox) | 22 | 22 | 19 | 19 | 3 (3) | 3 | 22 | 1 slice |
| **All** | **87** | **84** | **69 (79%)** | **41 (47%)** | **12 (17 states)** | **41** | **51** | **6 slices (8 requests)** |

Notes:

- wan-editor's 37 is an upper bound. On 2026-11-21 and 22 the git record shows 6 refused merges and 9 clashes that the slice records of those days do not mention, because they happened at the milestone step or in chat jobs.
- **No slice since 2026-11-24 went from start to merged without the owner.** All 51 slices that reached "awaiting" needed the owner's approval. The 31 wan-editor slices that needed no approval were built before the outcome review existed.
- On tiktok, the first project begun on the installed app, **zero of the first three slices were clean**: both approved slices failed to merge (4 failed states, 3 retries), and the third was blocked at the plan.

### 1.2 Time from first build to merged

| Project | Slices timed | Median | 90th percentile | Worst |
| --- | --- | --- | --- | --- |
| wan-editor | 41 | 25.9 min | 128.8 min | 5,759 min (4 days: slice "a-pose… / 01", 27 builds, 16 revisions, approved at R16) |
| tiktok | 2 | 46.8 min | n/a | 51.7 min |
| calculator | 3 | 28.0 min | n/a | 209.5 min |
| Pocket Notes | 13 | 7.9 min | 114.6 min | 196.1 min |
| Habit Tracker | 22 | 14.9 min | 19.4 min | 24.7 min |

How long a built slice waited for the owner's approval (awaiting → the owner's decision): tiktok median 7.6 min (worst 14.7); calculator median 19.0 (worst 52.6); Pocket Notes median 1.7 (worst 186.5); Habit Tracker median 11.1 (worst 20.6). wan-editor: nine ordinary waits between 0.5 min and 8 h 53 min (two were overnight), plus the one slice that waited four days. On the long-tail slices, waiting for the owner is most of the elapsed time.

### 1.3 "Failed" states, by reason (17 in all)

| Reason text (grouped) | Count | Where |
| --- | --- | --- |
| "commit first: your uncommitted changes to .relay/agents/… .relay/knowledge/… are in the way" | 4 | wan-editor 1, tiktok 3 (all 2026-11-29) |
| "it could not be merged" (no reason at all) | 1 | tiktok |
| "its builder could not finish it: …" | 5 | wan-editor 2, Pocket Notes 2, Habit Tracker 1 |
| "its builder changed nothing when asked to fix it" | 2 | wan-editor |
| "its builder stopped before finishing it" | 2 | Habit Tracker |
| "its builder could not be started" | 1 | wan-editor |
| "its job ended before it was built" | 1 | wan-editor |
| "its chat ended without building it" | 1 | calculator |

Only 2 of the 17 (wan-editor slice 12 "Defect B is NOT the skin press…", and arguably slice 04) were the slice's plan or code being wrong. The other 15 were Relay's own machinery.

### 1.4 Retries and clashes

- Retry events on slices: 4 ("merging it was tried again": wan-editor 1, tiktok 3). "Lead … asked for it to be tried again": 3 (tiktok 2, Pocket Notes 1).
- Clash events on slices: 5, all wan-editor, all in `.relay/knowledge/blender-scripts/*.md`. 4 "could not be settled" (all on slice 12), 1 "was settled by its builder".
- At the git level (table `git_actions`):
  - "Tried to bring your project's latest commit into the job's copy; it clashes in N files": wan-editor 16 attempts, **every one in files under `.relay/`** (knowledge 12, milestone specs 4), plus 5 "A clash could not be settled; the merge was undone". Sandboxes: 3 clashes, all in real product files (`habits/app.js`, `notes/index.html` …), all settled by the builder automatically.

### 1.5 Merge refusals, by cause

`git_actions`, kind "refused": "Tried to add the job's work; git refused, so nothing was merged".

| Cause | Count | Dates |
| --- | --- | --- |
| Uncommitted milestone specs or knowledge under `.relay/` in the owner's folder | 7 | wan-editor, 2026-11-21 to 11-25 |
| `.relay/agents` and `.relay/knowledge` entries left staged in the owner's git index after Relay "moved its records out of the project" | 5 | wan-editor 2 (17:56, 17:59), tiktok 3 (20:02 to 20:03), all 2026-11-29 |
| The owner's real uncommitted product file | 0 named by git; 1 found by the Lead underneath (tiktok, `backend/app/collector/live_watcher.py`) | 2026-11-29 |

**12 of 12 refusals name only Relay's own files.** Not one recorded refusal was caused first by the owner's product work.

### 1.6 Test runs

| Project | Runs of the test command | Failed | Cause of the failures |
| --- | --- | --- | --- |
| wan-editor | 217 | 9 | 6: `Cannot find module @rollup/rollup-darwin-arm64` in the build copy's `frontend/node_modules` (2026-11-22 to 11-25). 1: `scripts/dev/ship-checks.sh: line 9: cd: backend: No such file or directory` (11-22). 1: exit code 127, the command could not be found (11-20). 1: exit 1 with no output kept (11-21), unknown. |
| tiktok | 0 | n/a | "Relay knows no command that runs this project's tests, so it will not test this build itself." (3 notices). The owner answered the set-up offer "not now". |
| calculator / Pocket Notes / Habit Tracker | 4 / 21 / 37 | 0 | n/a |

**Real test failures: 0 confirmed. Could not run or wrong environment: 8. Unknown: 1.** The 2026-11-20 exit-127 run was reported to the owner as "the tests fail".

On tiktok the Lead ran the project's suite by hand during the merge failure: "934 passed, 12 failed, all in auth tests"; the same files fail on the clean slice branch "a slightly different set each time". The project's own tests are flaky, and Relay has no record of it.

### 1.7 Acceptance checks ("is each promised thing met?")

| Project | Met | Not met | Not known |
| --- | --- | --- | --- |
| wan-editor | 228 | 4 (the reviewer said so) | 41 across 21 slices: "no-claim", the reviewers did not say |
| tiktok | 0 | 11 across 3 slices: "check-not-passed" | 1 "no-claim" |
| Pocket Notes | 51 | 4 | 0 |
| Habit Tracker | 99 | 0 | 1 |
| calculator | 64 | 0 | 0 |

On tiktok all three slices were approved, and two merged, showing **0 of 4**, **0 of 3** and **0 of 5** checks met. No test command means "the tests did not pass on this code", and that turns every check to "not met" (`ReviewLoop.ts` lines 882 and 896).

### 1.8 Questions put to the owner

Permission prompts: **248 recorded, all 248 answered by Relay itself** (wan-editor 62, tiktok 155, Pocket Notes 31; `"automatic": true`). The owner clicked none. This used to be a problem and is fixed.

Other questions (choice or text cards):

| Project | Answered | Cancelled |
| --- | --- | --- |
| wan-editor | 65 | 42 |
| tiktok | 9 | 0 |
| sandboxes | 4 | 0 |

wan-editor's 107, by what was asked:

| Kind | Answered | Cancelled |
| --- | --- | --- |
| "Look at this visual proof and rule" (a hand-built "Rig Lab" page at 127.0.0.1:8787, outside the pipeline) | 19 | 27 |
| "Look at this proof sheet and rule" | 9 | 2 |
| "May I restart `wan-editor-backend-dev`?" (the owner's one running product) | 13 | 0 |
| The owner is asked to run commands or operate the product for the agent | 5 | 2 |
| "Slice N did not merge / stopped: what now?" | 2 | 0 |
| Planning and ordering choices | 17 | 11 |

40% of the choice cards were cancelled: the owner typed an answer instead of picking one.

### 1.9 Sessions and agents

- Turns: wan-editor 1,264, of which 6 failed with a runner error (4 "You've hit your Fable limit · resets Nov 27 at 5pm", 1 "API Error: 529 Overloaded", 1 "The Claude Agent process exited unexpectedly"), 11 stopped by the owner, 3 steered, 1 cut off by a restart. Sandboxes: 2 turns cut off by a restart.
- Hand-offs to agents: 745 across all stores; 12 failed (7 with "no_report" or no outcome, 1 "runner_error", 4 reported failure).
- "Lead ran out of usage. Its next option is Antigravity · gemini-4-argon, on another AI tool, which cannot pick up this chat's memory. Start a new chat…": 3.
- tiktok: "setting_unavailable: model, wanted fable" 6 times in six minutes (the tool it fell to does not offer the model the agent file asks for).
- Dev health file: two jobs "still marked as under way, though nothing has worked on it for an hour and its chat is finished", repeated 17 times.

### 1.10 Work outside the pipeline

- wan-editor runs: 48 slice builds, 2 milestone plans, **80 chat jobs** (62% of runs). Only 14 of the 80 were recorded as added to the project by Relay.
- From 2026-11-26 to 11-29 wan-editor has 3 slice starts and 91 question cards, nearly all from one Lead chat. That chat built a viewer of its own, opened GitHub pull requests itself ("Slice 2 (live anatomy sliders) is built, reviewed and open as PR #304. To try it I need to merge it into local main and restart the backend"), and asked the owner for each restart.
- The plan measured the same on argus on 2026-11-26: "8 of the 10 argus build jobs never used Relay's review loop. The Lead ran the rounds by hand."
- Relay's own bookkeeping in the owner's history: of 594 commits on wan-editor `main` since 2026-11-14, **163 (27%)** are "Relay: its own files (the roadmap, knowledge, reports)", "Relay: knowledge update…" or similar.

### 1.11 Release

I found no record of Relay releasing or pushing a project: no table, no log event, no git action kind. `Worktrees.ts` has no push. A `release.md` workflow and a Release agent file exist in `~/.relay`, with no recorded use. Where the owner wanted a push, they typed it to the Lead ("merge this work into main and push (you have my direct approval)", 2026-11-24). **"Release work" is the fourth of the owner's four steps and is not part of the pipeline today.**

---

## 2. The inventory

Root-cause letters: (a) Relay shares mutable state with the owner; (b) migrations and leftovers of Relay's own redesigns; (c) Relay depends on an agent following a protocol; (d) the environment of a build copy; (e) a blocker defaults to asking the owner; (f) process and session lifecycle; (g) real product failure, the system working; (h) the owner could not tell what happened; (i) other, named.

Counts are occurrences found in the stores, logs and the owner's messages. Where a class has two causes, the deepest is given first.

### Set-up and the app itself

| # | What happened | Example, word for word | Count | Root cause |
| --- | --- | --- | --- | --- |
| U1 | Moving Relay's records out of the project left its old files staged in the owner's git index, so the first merges on the installed app were refused. | tiktok, slices 04 and 11, 2026-11-29 20:02: "commit first: your uncommitted changes to .relay/agents/Architect.agent.md .relay/agents/Frontend-UX.agent.md …". Lead, 20:05: "Relay's own failure reason names 75 `.relay/` files that were sitting staged in your project folder — leftovers from when Relay moved its records out of the project." | 5 refusals, both real projects | **(b)**, on top of (a). `records.ts` rewrites the owner's branch with `commit-tree` + `update-ref` and then tries to fix the owner's index to match (line 159, a call whose failure is ignored). The files reappeared on disk in tiktok at 20:03:26, the second of the third refusal; I could not trace what wrote them. |
| U2 | A store migration was edited after the dev window had run it; the Roadmap hung on loading. | Memory note, 2026-11-21: "no such column: detail_json". | 1 | (b). 33 store migrations exist. |
| U3 | No test command on a newly added project; Relay builds and merges untested and marks every check not met. | tiktok, 3 times: "Relay knows no command that runs this project's tests, so it will not test this build itself. Set one on the Roadmap…" | 3 notices, 3 slices | (d) set-up, then (c): a missing input silently changes what "done" means. |
| U4 | A fallback tool does not have the model the agent file names. | tiktok 19:07 to 19:12: `setting_unavailable … "wanted":"fable"` | 6 | (f) |
| U5 | A screen waited on the engine. | Health, 2026-11-29: "A screen waited 15.0 s for host.plan.fixWithLead." | 4 slow-screen notes | (i) performance |
| U6 | Jobs left marked as under way. | Dev health: "A job is still marked as under way, though nothing has worked on it for an hour and its chat is finished." | 2 jobs, 17 notes | (f) |

### Plan

| # | What happened | Example | Count | Root cause |
| --- | --- | --- | --- | --- |
| P1 | A slice's plan was written against a file that exists only in the owner's working folder, so its build copy did not have it. | tiktok, 2026-11-29 19:24: "Slice 01 (migration 0015) is blocked: its spec builds on migration 0014_instagram_post_likers, but that file is only an untracked file in your main checkout, not committed." | 1 | **(a)**: planning reads the owner's folder, building starts from the last commit. |
| P2 | The plan's stated cause or acceptance was wrong, found only in the build. | wan-editor slice 12, 2026-11-22: "its builder could not finish it: Defect B is NOT the skin press; it is the settle pass's foot turn (blender_foot_settle.py, outside this lane), so camel-clutch-mat cannot be met by changing blender_contact_squash.py" | 2 | (g), a plan error. The lane rule (c) turned a discovery into a "failed". |
| P3 | The Lead declared the plan finished. | tiktok owner, 18:48: "the roadmap is complete when I say tis complete. We haven't even discussed the UI and designs on the roadmap" | 1 | (c)/(h) |
| P4 | The same milestone was sent for planning twice in the same minute. | tiktok 19:11: "Plan the milestone "Media on disk"" twice. | 1 | (i) a double start |
| P5 | Most work never became a slice. | Section 1.10. | 80 of 128 wan-editor runs | (i) the pipeline does not fit exploratory or visual work; before 11-26 also (b) the chat-job path |

### Build

| # | What happened | Example | Count | Root cause |
| --- | --- | --- | --- | --- |
| B1 | The builder could not be started, or its job or chat ended first. | wan-editor 2026-11-22: "its builder could not be started"; "its job ended before it was built". calculator 11-26: "its chat ended without building it". | 4 (incl. 1 runner error) | (f) |
| B2 | The builder ended without the report Relay waits for. | Habit Tracker 2026-11-27, twice: "its builder stopped before finishing it" (5 hand-offs with `no_report`). wan-editor: 1. | 6 hand-offs, 2 failed states | **(c)** |
| B3 | Usage ran out mid-work; the chat cannot continue on the next tool. | wan-editor 2026-11-23, 4 times: "Internal error: You've hit your Fable limit · resets Nov 27 at 5pm (Europe/London)". 3 times: "Lead ran out of usage. Its next option is Antigravity · gemini-4-argon, on another AI tool, which cannot pick up this chat's memory. Start a new chat to carry on there". | 8 (+1 "529 Overloaded", +1 process exit) | (f) |
| B4 | A restart cut work off. | 3 turns "interrupted: host_restart"; 2 "continued after restart" notices. | 3 | (f). Seven of Relay's fix commits are about restarts. |
| B5 | An agent wrote Relay's files in the wrong place, or Relay took a legitimate edit for a rule being broken. | wan-editor 2026-11-20: "This task may only change knowledge files. It also changed .relay/knowledge/modal-worker/modal-worker.md, .relay/knowledge/modal-worker/README.md; Relay put those files back." (The task was a knowledge task; those are knowledge files.) | wan-editor 30 (11 outside its copy, 9 knowledge, 7 read-only broken, 3 put back); 28 of them name `.relay/` files. Others: 2. | **(a)**: Relay's records lived in the project, with one copy per build copy. Each is also a protocol rule (c). |
| B6 | The agent needs the running product and may not operate it, so the owner is its hands. | wan-editor Coder, 2026-11-22 13:37: "You did start it, but the physics container has no PHYSICS_DUMP setting (plain `up` doesn't use my override file), so nothing has been captured. I'm not allowed to recreate it myself. Please run this in ~/Development/wan-editor." | 7 questions in 11 minutes | **(e)**, on (a): one shared running product. |
| B7 | The owner cannot tell whether anything is happening. | "Are the two active slices build stuck?" (11-22); "are you stuck!?" (11-23); "is this stuck!?" (11-26); "so what is coder doing right now? where are we at exactly?" (11-26) | 4, plus 13 turns the owner stopped | (h) |

### Tests

| # | What happened | Example | Count | Root cause |
| --- | --- | --- | --- | --- |
| T1 | The test command could not run in the build copy: packages missing or half linked, or a folder not there. | wan-editor, 6 times, 2026-11-22 to 11-25: "Error: Cannot find module @rollup/rollup-darwin-arm64 … /Users/shepless/.relay/worktrees/wan-editor-65395b6d/slice-01-…/frontend/node_modules/rollup/dist/native.js". Once: "cd: backend: No such file or directory". Once: exit 127. | 8 (+1 unknown) of 9 failed runs | **(d)**. Build copies get `node_modules` and `.venv` as links (`.relay/worktrees.json`: `"link": [".venv", "frontend/node_modules"]`), so a copy is only as good as the owner's own install. |
| T2 | "Could not run" was reported as "the tests fail". | Owner's prompt, 2026-11-20 16:04: "…was built and checked, but once combined with what was added to the project since, the tests fail." The run had exit code 127. | 1 seen (fixed 11-25: "a test command that cannot start is not a failing test") | (h) on (d) |
| T3 | Tests in different copies share state. | tiktok, 20:26: a new slice "isolate-test-runs-per-checkout…" had to be created. | 1 | (d) |
| T4 | The project's own tests are flaky; Relay does not know. | tiktok Lead: "934 passed, 12 failed, all in auth tests… Those same three files also fail on the clean slice branch (16 failed, 39 passed, a slightly different set each time)". | 1 | (g) for the project; a gap for Relay (no baseline run on `main`) |

### Check (the review loop)

| # | What happened | Example | Count | Root cause |
| --- | --- | --- | --- | --- |
| C1 | The reviewer asked for changes and the builder fixed them. | wan-editor: 68 of 130 first reviews said "changes needed"; 60 of 104 loops took two rounds. | 69 loops (wan-editor 60, tiktok 3, Pocket Notes 5, Habit Tracker 1) | **(g): the system working.** It costs a round each time, and the rate on wan-editor (58%) is high enough to ask whether reviewers ask for too much. |
| C2 | The reviewers approved but did not say whether a promised check is met. | wan-editor: 41 checks on 21 slices, reason "no-claim" ("The reviewers did not say whether it is met"). | 43 checks, 23 slices | **(c)** |
| C3 | The loop asked the builder to fix something, the builder found nothing to fix, and that became a failure. | wan-editor 2026-11-22: "its builder could not finish it: Nothing changed: the round-3 review lists no defect in the delivered files (script, tests, docstrings and report all verified)". 11-24 and 11-25: "its builder changed nothing when asked to fix it". Gate, 3 times: "The builder reported a fix but left the files exactly as they were, so another round would give the same result. What now?" | 3 failed states, 3 loops ended "unchanged", 4 "What now?" gates | **(c)**, then (e) |
| C4 | A lane rule stopped the builder doing what was asked. | Habit Tracker 2026-11-27: "its builder could not finish it: Not changed: the owner wants to see the reminder in the UI, but my scope doesn't allow it". | 2 (with P2) | (c) |
| C5 | A tool the check needs was not there. | wan-editor evidence, twice: "Not checked in the product, because no browser tools were available." | 2 | (d) |

### Owner review (the outcome review before merge)

| # | What happened | Example | Count | Root cause |
| --- | --- | --- | --- | --- |
| O1 | Every slice stops and waits for the owner before it merges. | 54 revisions shown: 50 approved as they were, 4 sent back. Longest ordinary waits: 8 h 53 min and 7 h 38 min (overnight, wan-editor 11-25). | 51 slices waited | By design (the owner's decision 9). It is the largest owner intervention by count, and it changed the result 7% of the time. |
| O2 | When the owner does ask for changes, the slice usually ends "Failed". | Pocket Notes 2026-11-28 14:52 owner: "I run it and I get the error:" → 14:53 "its builder could not finish it: The 404 is not caused by the slice's code, so I changed no files" → 15:28 "the changes you asked for were not made" → 15:29 owner approves → "failed" again with the same text. | 4 of the 6 slices where changes were asked for | **(c)**: a request that needs no file change, or a change outside the lanes, has no path but "failed". One of the eight requests was a question ("is this an issue with our original 3d model renders?"), and one was the word "Test". |
| O3 | The owner could not try the built slice: its copy is not a running product. | wan-editor 2026-11-24 22:07: "im running the slice code (worktree) to test and verify your work, but it looks like th back end isnt working: useWebSocket.ts:61 WebSocket connection to 'ws://localhost:8000/ws' failed". 11-23: "why isn't local live reload working? are oyu working on a diff worktree?". 11-25 20:25: "ITS NOT WORKING!!!!!!!!! JUST FUCKING MAKING THIAS WORK!? WHY DOES SWITCHING RELAY WORKSPACES FUCK ME OVER EVERY TIME!?" | 3 complaints | **(a)** one set of ports, one running product, one data folder; and (d) |
| O4 | A leftover process of the owner's held the port the slice's product needed. | Pocket Notes 2026-11-28: "An old web server of yours (PID 695, `python3 -m http.server 8766`, running since 15 Nov from `~/.Trash/review/40-ltx-adapter/viewer`) still holds port 8766, so Pocket Notes cannot start" | 1 (2 failed states, 2 questions) | (a) ports |
| O5 | To see merged work the owner must allow a restart of their one running product, each time. | wan-editor, 13 times 11-25 to 11-29: "Ready to restart `wan-editor-backend-dev` …? (Warning: restarting resets any open Pose Studio live session.)" | 13 | (a), asked by default (e) |
| O6 | One slice needed 16 revisions over four days. | wan-editor "a-pose… / 01": 27 builds, 16 times awaiting, approved "R16" on 11-29. Owner, 11-26 11:20: "again - WHY do you keep missing this, I ahve said 4 times now that I want profession studio grade output". | 1 | (g) hard product work; and the pipeline has no good form for "iterate by eye until it looks right". |

### Merge

| # | What happened | Example | Count | Root cause |
| --- | --- | --- | --- | --- |
| M1 | Merging into the owner's folder was refused because Relay's own uncommitted files were there. | wan-editor 2026-11-21 18:29: "Tried to add the job's work; git refused, so nothing was merged. Your uncommitted changes to .relay/milestones/foundation-and-scrapbook/04-async-job-queue-drawer.md, …/05-scrapbook-ingest-remaster.md are in the way." | 7 (plus the 5 in U1) | **(a)**. `Worktrees.ts` runs `git merge --no-ff` inside the owner's own checkout (`this.into(worktree)`, around line 726). |
| M2 | Bringing the project's latest into a build copy clashed in Relay's own files. | wan-editor slice 12, 4 times, 2026-11-22 to 11-23: "a clash in .relay/knowledge/blender-scripts/constraints-and-ik.md, .relay/knowledge/blender-scripts/corrections-2026-11-16.md could not be settled". | 16 clashes, 5 "could not be settled; the merge was undone" | **(a)**: one knowledge file edited in every copy at once. |
| M3 | Two slices approved together: the second failed at once with no reason. | tiktok slice 11, 20:02:27, 0.2 s after "merging": "it could not be merged". | 1 | (i) two merges at once, shown as (h): the fallback text in `SliceRecords.ts` line 901. |
| M4 | The project's commit rule refused Relay's commit messages; an agent is asked to reword each one. | tiktok: "commit-check: message: "Merge your project's latest (b194f10) into slice/11-tiktok-live-watcher-fixes": not 'type(scope): subject'…" then, after the reword, "subject is 85 characters; the limit is 72". | 10 rewordings in 20 minutes, each a new agent session, seven of them shown as messages in the owner's chat | **(a)**: Relay commits in the owner's repo, under the owner's hooks. |
| M5 | The owner's real uncommitted work overlapped the slice. | tiktok Lead, 20:03: "Git refused the merge because your project folder has an uncommitted edit to `backend/app/collector/live_watcher.py` … and the slice changes that same file." | 1 | (a) |
| M6 | The repair agent got the cause wrong, then told the owner to run git commands. | Same chat, 20:05: "I also missed a second blocker last time… I wrongly dismissed those as harmless." It then gave `git add … git commit -m …` to type. Owner, 20:06: "just sort it all out for me". | 1 incident, 3 owner messages | **(e)** |
| M7 | A failed slice's card stayed on Home after its cause was cleared, until someone retried it. | Owner, 20:14: "ok so im lost here, the fuck is going off and what is "Failed safety-fixes · 04 Fixed error-code registry and templated error summaries" on my home page?" Lead: "The slice 04 card was just the same failure from 20:02 that nobody had retried yet; nothing was wrong with its code." | 1 | (h): the retry is per slice, the cause was per project. |
| M8 | Work was finished but not merged until the owner said so in chat. | wan-editor: "how come you didnt merge?", "so is it merged now?", "merge it" (11-20); "merge this work into main branch" (11-23); "merge this work into main and push (you have my direct approval)" (11-24). argus (plan): "finished about 15 minutes after it started, and added 5½ hours later". | 5 owner messages | (e)/(h), from the chat-job path (retired on 11-26) |
| M9 | Real clashes between slices built side by side. | Habit Tracker 2026-11-28: "it clashes in 2 files: habits/app.js, habits/streak.test.js", settled by the builder. | 3, all settled without the owner | (g): the system working |

### After merge, and release

| # | What happened | Example | Count | Root cause |
| --- | --- | --- | --- | --- |
| A1 | Relay's bookkeeping fills the owner's history. | wan-editor `main`: 163 of 594 commits since 11-14 are Relay's own files. | 163 commits | (a) (ended by the records move) |
| A2 | "Needs you" piled up with things only Relay could judge. | Owner, 2026-11-24: "I have a lot of Needs You notifications in relay, can you pick what needs to be kept and what goes?" then "ok but relay is still asking me to click a button...". 11-23: "what do I do with this relay notification? throw it away since its now commited and pushed to main?" | 3 | (e)/(h) |
| A3 | Nothing is pushed or released by the pipeline. | tiktok Lead, 20:15: "Nothing is pushed. `main` is local-only and ahead of `origin/main`; pushing is your call." | every merge | Missing step, (i). |

### From Relay's own history (second source)

- 185 `fix` commits of 635 since 2026-11-14 (29%). By keyword (a commit can count twice): about 38 on agents and the protocol (reports, verdicts, read-only, hand-offs); 36 on merge, copies, git and `.relay` files; 28 on tests and checks; 28 on restarts, processes, limits; 21 are "sweeps" fixing 5 to 10 bugs each; 8 on migrations. Around 110 mention a screen, so many fixes were wording and layout, not the pipeline.
- The 2026-11-19 monitoring run (20-item plan): its first item, "Two slices in one checkout fail each other's checks and corrupt each other's receipts", is cause (a). Seven more are (c) or its cost: knowledge packs sent again on every prompt (about 75,000 characters each time), a pack matched by loose words that then demanded a Security review, a loop spending "every round on a check its builder cannot fix", a receipt saying changes-needed while every reviewer approved, a receipt listing files outside the slice.
- Memory, 2026-11-20, the diagnosis agreed with the owner: "a slice's state was rebuilt from six places… Relay's own files (knowledge, reports, receipts) sat uncommitted in the user's working tree and blocked its own merges; and the whole path had never been run end to end before release." Nine days and two redesigns later, the first merge on each real project was blocked by Relay's own files in the owner's working tree.
- Memory, 2026-11-21: the owner tried building Relay with Relay and called it "a nightmare".
- `docs/how-relay-works.md` needs a 45-row table to say which single place decides each status and count. `Runtime.ts` is 2,633 lines; there are about 56,000 lines of code and 17,000 of tests.

---

## 3. Ranking

### 3.1 How the events were counted

Each row of section 2 contributes its count once, to its first-named cause. Events differ a lot in weight (a reworded commit message is not an afternoon lost), so read the shares as "where the breakage is", not as hours. Three things are kept out of the totals and shown beside them: the 50 owner approvals that changed nothing (by design), the 42 cancelled question cards (cause unclear), and the 80 chat jobs outside the pipeline.

### 3.2 By share of all failure events (282)

| Root cause | Events | Share of all | Share of the self-inflicted 201 |
| --- | --- | --- | --- |
| (g) Real product faults caught (review rounds 69, owner's real change requests 6, plan errors 2, real clashes 3, flaky project tests 1) | 81 | 29% | not self-inflicted |
| **(a) Shared state with the owner** (refusals 7, `.relay` clashes 16, commit-hook rewordings 10, files in the wrong copy 30, restart requests 13, cannot-try complaints 3, port 2, plan on an untracked file 1) | 82 | 29% | **41%** |
| **(c) Depends on an agent following a protocol** (checks not ruled 23 slices, no report 6, "changed nothing" 5, "no defect to fix" and lanes 2, no-tests cascade 3, other 3) | 42 | 15% | **21%** |
| (f) Process and session lifecycle (limits 8, starts 4, restarts 3, model missing 6, stuck jobs 2, exit 1) | 24 | 9% | 12% |
| (e) Asks the owner by default (operate the product 7, "what now?" 6, git commands to type 2, Needs-you pile 3) | 18 | 6% | 9% |
| (h) The owner could not tell (stuck? 5, merged? 5, bare reason 1, stale card 1, slow screen 1, "tests fail" 1) | 14 | 5% | 7% |
| (d) Build copy's environment (test command could not run 9, no test command 3, shared test state 1) | 13 | 5% | 6% |
| (b) Leftovers of Relay's own redesigns (records move 5, migration 1) | 6 | 2% | 3% |
| (i) Other (two merges at once, double start) | 2 | 1% | 1% |

**Plainly:**

- **(g) is the system working.** A reviewer catching a fault, a builder settling a real clash, the owner asking for a real change: this is what Relay is for. 81 events. None of them needed the owner except the 6 where the owner chose to ask.
- **Everything else, 201 events, is self-inflicted.** Two causes make up 62% of it: sharing state with the owner (a), and trusting agents to follow a protocol (c).
- (b) looks small by count, but it was 5 of the 6 merge attempts' failures on the installed app's first evening, on both real projects. And (a) is why (b) hurts: a migration can only break the owner's git because Relay works inside the owner's git.
- (d) is small by count because build copies borrow the owner's packages by link. When that works it is invisible. When it does not, the test step is dead for days: 6 failures on the same missing module over four days.

### 3.3 By share of owner interventions (73 times the owner had to act, decide or ask, apart from the 50 plain approvals)

| Root cause | Times | Share |
| --- | --- | --- |
| (a) Shared state (13 restart approvals, 3 cannot-try complaints, 2 port questions, 1 plan block, 1 "commit and push the .relay changes") | 20 | 27% |
| (h) Could not tell what happened | 14 | 19% |
| (e) Asked by default | 12 | 16% |
| (c) Protocol (4 gates, 4 change requests that ended "failed", 1 lane question) | 9 | 12% |
| (g) Real product decisions | 8 | 11% |
| (b) Leftovers (the tiktok merge incident, the wan-editor retry) | 5 | 7% |
| (f) Lifecycle ("start a new chat") | 3 | 4% |
| (d) Environment | 2 | 3% |

Only 11% of the owner's interventions were product decisions. Beside these: 50 approvals that changed nothing, and about 57 "look at this proof and rule" cards in chat, which are real product judgement but happened outside the pipeline.

---

## 4. Structural options

Each option says which rows of section 2 it removes, what it costs, and what it lets Relay delete.

### Option 1. Relay merges in a repository of its own; the owner's folder only receives finished results

Relay keeps its own clone of the project (bare, or with a working tree nobody else touches). Slices branch from it and merge into it. The owner's folder is never merged into: it is updated by a fast-forward when it is clean and on the same branch, and otherwise Relay says "3 slices are ready; your folder has changes of its own" and waits. That is a state to show, not a failure.

- **Removes:** M1, M5, U1, M7 (17 refusal and failed-state events, and the whole "commit first" idea); M3 (one queue in one place); P1 becomes a plain rule (Relay plans and builds from the same commit; what is not committed is not in the plan); A1 is already gone and stays gone. M4: Relay's clone need not run the owner's commit hook for its merge commits, and slice commits can be written once from a template that reads the project's rule up front.
- **Share addressed:** about 34 of the 82 (a) events directly, and it takes away the ground (b) breaks on.
- **Costs:** disk for one more clone per project. A decision on when the owner's folder is updated (I suggest: automatically when clean, never otherwise). The owner's uncommitted work is not seen by builders, which is already true today and should be said out loud. Work: `Worktrees.ts` (1,106 lines) is mostly this code and would shrink.
- **Deletes:** "commit first" and its button; the set-aside, stash and put-back code; "files in the way make way"; `relay_folder` carrying; the owner-only actions "switch back to the branch" and "commit first"; most of the Git screen's reason to exist.
- **Risk to check first:** the owner tries work by running the product from their folder. That is option 2's job; do the two together.

### Option 2. A build copy is a complete environment of its own

Today a copy is a git worktree plus links to the owner's `node_modules` and `.venv` and a copied `.env`. Make set-up produce a recipe once per project (install command, test command, start command, ports, data to copy), run it for every copy, and prove it before the first slice: a fresh copy of `main` must install, pass its tests and start. If that baseline fails, the project is not ready, and that is said at set-up, not on slice 5.

- **Removes:** T1, T2, T3, U3, C5 (13 events, and the "0 of 4 met" cascade); T4 becomes known (the baseline run finds flaky tests before any slice is blamed). With a port range per copy: O3, O4, O5, B6 (25 events): the owner tries a slice at its own address, Relay restarts its own copy without asking, and agents can operate the product they are testing.
- **Costs:** the largest of these options. Install time per copy (minutes for a Docker project; caches help). Projects like wan-editor need GPUs, large model files and real data, which cannot be copied per slice: for those Relay needs one honest answer per project ("this project has one running product; slices are tried in turn on it") rather than pretending. Set-up becomes a real step that can fail.
- **Deletes:** the link list in `worktrees.json`; "the cause may be the folder itself" repair prompts; the distinction between "tests fail" and "tests could not run" as something the owner ever sees.

### Option 3. The pipeline's steps are Relay's own code; agents only produce content

Today "done" depends on the builder calling `report_done` with covers, the reviewer giving a verdict and ruling each check, agents staying in lanes, and the loop reading all of it. Change the contract: an agent's turn ends, and Relay looks. Did files change (git diff)? Do the tests pass (Relay runs them)? Does the test named for each check exist and pass? The reviewer returns findings as text against a diff; no findings means approved. No report, no claim, no cover is needed for the slice to move.

- **Removes:** B2, C2, C3, C4, O2, and the cascade in U3 (42 events; every "its builder stopped before finishing", "changed nothing when asked to fix it", "no-claim"). "The builder changed nothing" stops being a failure: Relay sees no diff and asks the reviewer whether the finding still stands, or closes it.
- **Costs:** acceptance checks that cannot be proved by a test ("the arm looks natural") need another home. The evidence says the owner judges those by eye anyway (57 proof cards), so make them the owner's, shown after merge, not rulings an agent must file. Lanes become advice, with the diff shown, rather than a wall.
- **Deletes:** covers and claims; `Verification.ts` reasons; gates ("What now?"); nudges; the three-way "met / not met / not said" on every check; a good part of `ReviewLoop.ts` (1,147 lines) and of the agent tools (`report_done`, `task_done`, `evidence_record` were called about 1,080 times on wan-editor, and each call is a place to get it wrong).

### Option 4. Relay acts, then tells; a short fixed list of what truly needs the owner

The evidence for what only the owner can settle is short: a product decision (which option, does this look right); spending money or using a paid service; destroying data; and work of the owner's own that overlaps a slice. Everything else in section 2 that asked the owner was Relay not having a default.

- **Removes:** B6, M6, M8, A2, the gates in C3 (18 events), and with a per-project cause instead of a per-slice one, M7.
- **Costs:** trust. Each default needs an undo and a line in the activity record. Small in code.
- **Deletes:** "Fix it with Lead" as a chat the owner drives (the repair runs, and its result is reported); most of "Needs you"; question cards as the way to continue (40% were cancelled).

### Option 5. Merge first, review after

Of 54 revisions put in front of the owner, 50 were approved unchanged, and of the 6 slices where the owner asked for changes, 4 ended "Failed". Let a slice merge when tests and review pass. Show it under "Delivered" (the `delivered_seen` table exists). If the owner wants a change, that is a new small slice on top, which the pipeline is good at (Pocket Notes' "revert highlight" slice took 2.0 minutes).

- **Removes:** O1's waiting (51 slices; the two overnight waits; most of the four-day tail), O2 entirely.
- **Costs:** work the owner would have rejected is on `main` (in Relay's clone under option 1, so still not in their folder until they take it). Risky slices (the tier exists already) can keep the gate.
- **Deletes:** the "awaiting" state, revisions as a pre-merge concept, the "changes you asked for were not made" path.

### Option 6. Cut what the evidence shows is unused or mostly failure surface

| Part | Evidence | Suggestion |
| --- | --- | --- |
| Milestone branches and their merge | Five milestone merges on wan-editor needed 7 of the 12 refusals; the app already merges slices straight to `main` (tiktok has no milestone rows). `Milestones.ts` is 445 lines. | Finish removing: a milestone is a label. |
| Records and knowledge inside the project | 28 of 30 guard notices, 16 of 16 clashes, 12 of 12 refusals, 163 commits. | Already moved out. Remove every remaining reader and writer of `<project>/.relay` (tiktok's `.relay/worktrees.json` was still being written there at 18:49). |
| Fallback to another AI tool mid-chat | 3 "cannot pick up this chat's memory", 6 "model unavailable". | Pick the tool when a task starts; when usage runs out, pause the slice and say when it resumes. |
| Workflows (`release.md`, `research.md`, `paid-run.md`, `plan-milestone.md`) | No workflow event in any log read. | Remove, or fold "release" into the pipeline (option 8). |
| Plan agreement (spec sign-off) | 1 sign-off loop in all stores. | Remove as a step. |
| Standing answers, drafts, proposals | 0, 0 and 8 rows. | Remove the first two. |
| Chat as a way to do the work | 80 of 128 runs; the source of M8 and of work nobody merged. | Already narrowed (the Lead cannot edit). But the Lead on wan-editor still opened pull requests and restarted containers by shell. Either that is allowed and recorded as a slice, or it is prevented. |
| Knowledge upkeep | 46 planned, 3 finished in the logs read; tiktok's queue says "59 of the 101 files it points to have changed or gone". Sandboxes delivered 0 packs and did best. | Keep packs (wan-editor read them 2,080 times). Make upkeep one writer, after merge, in Relay's records. Measure whether it helps before growing it. |
| Product / Run | Used in sandboxes (21 starts). On wan-editor, 0 starts on the installed app and 13 restarts by chat instead. | Keep only as part of option 2; today it is a second, weaker way to do what the owner's own stack does. |

### Option 7. A real-project test, run nightly

The pipeline's tests use fake agents. Memory, 2026-11-20: "the whole path had never been run end to end before release", and again on v1.0.0: released "before any argus try". Both real projects then failed at the first merge.

Keep a frozen copy of a real repository (tiktok is a good one: a commit hook, Docker, a flaky suite, uncommitted work, a records migration to run). Each night: add it to a fresh Relay home, plan one small slice, build it with a real agent, merge, and compare the result against an expected list (merged, tests ran, no question asked, owner's folder untouched). Add one scripted "dirty folder" run and one "upgrade from yesterday's Relay" run.

- **Removes:** nothing directly; it finds U1, M3, M4, T1, U3 before the owner does. All five would have shown on the first night.
- **Costs:** real usage each night (one small slice), and a harness. Results vary with the agent, so the pass rule must be about the pipeline's outcome, not the code written.

### Option 8. Release as the pipeline's last step

Once merges happen in Relay's clone (option 1), "release" is: tests pass on `main`, push, run the project's release command, record it. One setting per project (never / when I press / after each milestone).

- **Removes:** A3, and the owner typing "merge this work into main and push (you have my direct approval)".
- **Costs:** small after option 1; without option 1 it would push the owner's own folder state, which is the wrong thing to automate.

### What the evidence supports most

1. **Options 1 and 2 together** (Relay's own repository; self-contained copies). They address cause (a), which is 41% of self-inflicted failures and 27% of owner interventions, and they are what cause (b) and cause (d) stand on. Every merge refusal on record was Relay's own files in the owner's folder.
2. **Option 3** (Relay decides "done" from files and tests, not from agent reports), with option 5 as its owner-side half. Cause (c) is 21%, and it produces the failures that are hardest to explain to the owner ("changed nothing when asked to fix it").
3. **Option 7** (a nightly real-project run), because the two redesigns since 2026-11-20 each passed their own tests and each failed on first contact with a real project.

Option 4 is cheap and should ride along with whichever is done first. Option 6 is mostly the clean-up that 1 to 3 make possible.

---

## 5. What I could not determine, and what to record

### Could not determine

- **What re-created `.relay/agents` and the rest in tiktok at 20:03:26**, and why the index still held 75 entries two hours after the move. `records.ts` does try to unstage them. The Lead's account and the file times agree on what happened, not on how.
- **Why "it could not be merged" had no reason** at 20:02:27. The timing says a second merge was started while the first held the turn; the log line has nothing else.
- **How many of the 2026-11-21 to 11-25 refusals the owner saw.** After 11-21 Relay commits its own files and tries again; the store does not say which refusals reached a screen.
- **Hours lost.** The stores have times for states, not for the owner's attention.
- **Whether review rounds are worth their cost.** 58% of wan-editor loops needed a second round, but `review_findings` only has 20 rows across all stores, so what the reviewers asked for is mostly unrecorded.
- **Why 42 question cards were cancelled.**
- **Why builders ended without a report** (6 times): the agent's last message was not read for this report.
- **Anything about argus** beyond what the plan quotes, and anything before 2026-11-20 beyond the documents.
- **One failed test run on 2026-11-21** kept no output.
- The counts in section 3 assign one cause per event by my reading. Another reader would move some rows between (a) and (c), and between (e) and (h). The order of the top two would not change.

### What Relay should start recording

1. **One failure record per failure**, in a table: step (plan, build, tests, check, owner review, merge, release), a cause code from a fixed list, the exact text shown, whether Relay fixed it itself, whether the owner was shown it, and what cleared it. Today this has to be rebuilt from five tables and the chat.
2. **Every time the owner is needed**: what was asked, why Relay could not decide, when it was shown, when it was answered, and whether the answer changed anything. This gives "owner interventions per slice" directly.
3. **Test runs with a kind of result**: passed, failed (which tests), could not start, timed out, and the full output kept for failures. Plus one run on `main` per day, so a slice is never blamed for a project that was already red.
4. **Failures at warn or error level** in the log, so they can be counted. Today `worktree.merge_refused` is "info".
5. **What each reviewer asked for**, per round (the `review_findings` table is new; make it complete), so the worth of review can be measured.
6. **For each slice, three clocks**: agents working, waiting for the owner, waiting for Relay (queues, retries, repairs).
7. **Git state at each merge attempt**: the owner's branch, whether the folder was clean, what was staged. The tiktok incident would have explained itself.
8. **Work outside the pipeline**: any commit, push, pull request or container restart an agent does by shell in a chat, recorded as such.
9. **Set-up results per project**: did a fresh copy install, pass and start; how long each took.
10. **Releases**: once the step exists.

---

## Appendix A. Worked example: tiktok, 2026-11-29, the first evening on the installed app

| Time | What happened | Cause |
| --- | --- | --- |
| 18:01 | Project added. Relay commits "Relay: moved its records out of the project" on the owner's `main`. | (b) |
| 18:08 to 19:06 | Roadmap written with the Lead. Owner: "the roadmap is complete when I say tis complete." | |
| 19:07 to 19:12 | Six planning sessions: "setting_unavailable: model, wanted fable". "Media on disk" planned twice. | (f), (i) |
| 19:23 | Three slices start. Three notices: "Relay knows no command that runs this project's tests". | (d) |
| 19:24 | "Slice 01 (migration 0015) is blocked: its spec builds on migration 0014…, but that file is only an untracked file in your main checkout". The owner is asked to choose. | (a) |
| 19:29 to 19:54 | Slices 11 and 04: reviewer sends each back once, then approves. Acceptance: "met 0, total 4" and "met 0, total 3". | (g), then (c) |
| 20:02:24 | The owner approves both. Slice 04 starts merging. | |
| 20:02:27 | Slice 11: "it could not be merged", 0.2 s after starting. | (i)/(h) |
| 20:02:37 | A Lead chat opens by itself to "find the cause and fix it". | |
| 20:02:40 to 20:03:00 | The commit hook refuses two of Relay's messages; an agent rewords each. | (a) |
| 20:02:44 | Slice 04: "commit first: your uncommitted changes to .relay/agents/Architect.agent.md …". | (b) |
| 20:03:01, 20:03:26 | Slice 11 retried twice by itself, refused twice, same text. | (b) |
| 20:03:18 | Lead blames the owner's edit to `live_watcher.py` and gives git commands to type. | (e) |
| 20:04 | Owner: "I think I did it?" Lead: "Not yet… I also missed a second blocker last time." | (h) |
| 20:06 | Owner: "just sort it all out for me". | |
| 20:09 | Lead runs the suite by hand: "934 passed, 12 failed, all in auth tests". | project |
| 20:10 | Lead commits the owner's file on `main`, retries; four more reworded messages; slice 11 merges. | |
| 20:14 | Owner: "ok so im lost here, the fuck is going off and what is "Failed safety-fixes · 04…" on my home page?" | (h) |
| 20:15 | Slice 04 retried and merged. "Nothing is pushed." | |
| 20:19 | Owner: "should we commit those files, fix the tests and then push main so we are working off a clean baseline?" | |
| 20:26 | A new side slice starts: "isolate test runs per checkout…". | (d) |

Two slices, each about 50 minutes from build to merged; about 13 minutes of that was the failed merge. Eleven distinct failures or blockers. One was about the code the agents wrote (the reviewer's send-backs), and that one needed nobody.

## Appendix B. Every "failed" state on a slice

| Project | Slice | When | Reason text |
| --- | --- | --- | --- |
| wan-editor | pose-studio-stencils / 04 | 11-22 13:53 | its builder could not finish it: Nothing changed: the round-3 review lists no defect in the delivered files (script, tests, docstrings and report all verified) |
| wan-editor | pose-studio-stencils / 04 | 11-22 14:00 | its builder could not be started |
| wan-editor | pose-studio-stencils / 12 | 11-22 15:23 | its builder could not finish it: Defect B is NOT the skin press; it is the settle pass's foot turn (blender_foot_settle.py, outside this lane), so camel-clutch-mat cannot be met by changing blender_contact_squash.py |
| wan-editor | pose-studio-stencils / 12 | 11-22 15:32 | its job ended before it was built |
| wan-editor | a-pose… (c01b0017) | 11-24 23:32 | its builder changed nothing when asked to fix it |
| wan-editor | a-pose… / 01 | 11-25 19:29 | its builder changed nothing when asked to fix it |
| wan-editor | side-requests / 01 | 11-29 17:59 | commit first: your uncommitted changes to .relay/agents/Coder.agent.md .relay/agents/Lead.agent.md .relay/agents/Reviewer.agent.md .relay/knowledge/backend/README.md … |
| tiktok | safety-fixes / 11 | 11-29 20:02 | it could not be merged |
| tiktok | safety-fixes / 04 | 11-29 20:02 | commit first: your uncommitted changes to .relay/agents/Architect.agent.md .relay/agents/Frontend-UX.agent.md … |
| tiktok | safety-fixes / 11 | 11-29 20:03 | commit first: (same) |
| tiktok | safety-fixes / 11 | 11-29 20:03 | commit first: (same) |
| calculator | M4 / 03 | 11-26 20:34 | its chat ended without building it |
| Pocket Notes | M2 / 02 search | 11-28 14:53 | its builder could not finish it: The 404 is not caused by the slice's code, so I changed no files |
| Pocket Notes | M2 / 02 search | 11-28 15:29 | (same, again, after the owner approved) |
| Habit Tracker | M1 / 01 | 11-27 13:07 | its builder stopped before finishing it |
| Habit Tracker | M1 / 03 | 11-27 13:18 | its builder stopped before finishing it |
| Habit Tracker | M2 / 01 | 11-27 13:52 | its builder could not finish it: Not changed: the owner wants to see the reminder in the UI, but my scope doesn't allow it |

## Appendix C. Every refused merge and every clash in Relay's own files (wan-editor and tiktok)

| When | Kind | Files named |
| --- | --- | --- |
| 11-21 18:29 | refused + clash | `.relay/milestones/foundation-and-scrapbook/04-…md`, `05-…md` |
| 11-21 21:37 | refused + clash | `.relay/knowledge/modal-worker/modal-worker.md`, `.relay/milestones/character-studio-3d/03-…md`, `06-…md` |
| 11-21 21:38 | refused + clash | `.relay/knowledge/modal-worker/modal-worker.md` |
| 11-22 16:46, 16:47 | refused ×2 + clash | `.relay/milestones/pose-studio-stencils/01, 03, 04, 05, 10, 11…` |
| 11-22 17:01 (×2), 18:36 | clash, not settled, undone | `.relay/knowledge/blender-scripts/constraints-and-ik.md`, `corrections-2026-11-16.md` |
| 11-22 19:57 | clash, settled by the builder | `.relay/knowledge/blender-scripts/corrections-2026-11-16.md` |
| 11-22 22:09 | refused + clash | `.relay/milestones/pose-studio-stencils/18-…md` |
| 11-23 11:04 | clash, not settled, undone | `.relay/knowledge/blender-scripts/` (3 files) |
| 11-24 17:20 to 17:21 | clash ×4 | `.relay/knowledge/backend/backend.md`; `stencil-for-ltx-2-5/` (7 files); `blender-scripts/` (7 files) |
| 11-25 19:40 | clash | `.relay/knowledge/pose-studio/pose-studio.md` |
| 11-25 19:42 | refused + clash | `.relay/knowledge/physics-sidecar/` (7 files) |
| 11-29 17:54 | clash | 22 files under `.relay/knowledge/` |
| 11-29 17:56, 17:59 | refused ×2 | `.relay/agents/*.agent.md`, `.relay/knowledge/…` |
| 11-29 20:02, 20:03, 20:03 (tiktok) | refused ×3 | `.relay/agents/*.agent.md`, `.relay/knowledge/…` |

No row in this table names a product file.
