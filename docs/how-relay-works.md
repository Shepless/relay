# How Relay works

This page describes Relay as it is in the code today. It is for someone who is new to the project and wants to
know where things are and why work moves the way it does. What Relay is for, and the words it uses, are in
[what-relay-is.md](what-relay-is.md). Read that first.

Where this page and the code disagree, the code is right and this page should be corrected.

## The four parts

| Part | Where | What it is |
| --- | --- | --- |
| The engine | `src/runtime` | Everything Relay knows and does: the store, chats, jobs, tests, reviews, git, merging. It does not know VS Code exists, so it can be tested in plain Node. |
| The host | `src/host` | The thin layer between VS Code and the engine. It starts the engine, reads settings and the project's `.relay` files, and opens the screens. |
| The app | `webview/app` | One React application that draws every Relay screen inside VS Code. |
| The contracts | `src/shared/contracts` | The shapes of the data that pass between the other three, each written once as a schema. |

`src/extension.ts` is the entry point. It starts the engine through `src/host/runtimeHost.ts`, registers the
screens, and keeps the status bar item up to date. It holds no state of its own.

A lint rule (`relay/layer-boundaries`, tested in `src/runtime/layerBoundaries.test.ts`) keeps the parts apart:

- the engine may not import `vscode`, the host, or anything outside `src/runtime` and `src/shared`;
- the contracts may not import the engine, `vscode`, or Node modules (except as types);
- the app may import only itself and the contracts;
- the host is not restricted.

The host also uses a few folders that sit beside these: `src/roadmap` (reading the roadmap and plan files, and
ruling on checks), `src/team` (agent files, knowledge, choosing which AI tool an agent runs on), `src/config`
(the built-in team and the AI tools set up) and `src/workflows` (workflow files). `src/mcp/server.ts` is a small
separate program, described under "How agents talk to the engine".

The build (`webpack.config.js`) makes three bundles in `dist/`: the extension, the app, and that small program.

## The engine

`src/runtime/Runtime.ts` is the engine's one front door. It builds every part below, and answers its clients
through two things: `request(name, params)`, which never throws (a failure is an answer too), and `onChange`,
which reports each committed change to the store. Parameters are checked against the contracts first.

### The store

- One SQLite database per workspace: `relay.db` in VS Code's storage folder for that workspace. It uses Node's
  built-in `node:sqlite`.
- `src/runtime/store/StoreCore.ts` is the only connection and the only writer. It runs transactions and hands
  each committed change to listeners. Most of the engine reacts to those change events.
- **Migrations are forward-only** (`src/runtime/store/migrations.ts`). Each has a version number. A released
  migration is never edited; a change to the schema is a new entry with a higher number. There are 33 today, the
  newest numbered 40: versions are applied in the order of their numbers, so a gap is fine (33 to 39 were left for
  work under way on another branch). A database written by a newer Relay is left untouched and reported.
- `src/runtime/store/transitions.ts` lists, for chats, turns, jobs, tasks, test runs, review loops, processes
  and worktrees, which state may follow which. A move that is not listed is refused. Slices and milestones are
  not in this file: a slice's state is worked out from other facts, as described below.
- `JournalStore.ts` holds chats (sessions, turns and the items shown in a chat). `OrchestrationStore.ts` holds
  jobs and what happens in them.
- Each SQL statement is made ready once and kept (`StoreCore.statement`). A reply's text is written as it streams
  at most every 50 ms (`Timeline`, `STREAM_WRITE_MS`): its first chunk at once, the rest gathered, and whatever is
  held before a tool call, a question, a steer and the end of the turn. A gathered write is one UPDATE with nothing
  read back (`JournalStore.streamItem`).
- A chat of Relay's own (a usage reading, a question asked aside) takes no snapshot of its folder and is removed
  from the store when it has answered (`deleteInternalChats`); the newest reading of what each AI tool offers is the
  one such chat kept. What earlier versions left behind is cleared once at start, only where it is proved to be a
  reading's leftover (`pruneLeftovers` in `src/runtime/changes/leftovers.ts`).

### Words the code uses

The screens say "slice" and "merged". The code has older words underneath. A reader needs these:

| In the code | Means |
| --- | --- |
| session | One chat with one agent. |
| run | One job: a piece of work a chat is in charge of. A slice's build is a run whose `spec_path` is the slice's plan file. |
| task, dispatch | A piece of a job given to one agent, and one go at it. |
| loop (`review_loop`) | One build, test and review of a job, with its tries. |
| check (table `checks`) | One run of the project's tests by Relay. |
| slice check (table `slice_checks`) | One of the checks written in a slice's plan. |
| land, landing | Merging a job's work. |
| tree stamp | A fingerprint of a folder's files at one moment. |
| receipt | The short report written when a job or slice ends. |

### The main modules

| Module (under `src/runtime`) | What it does |
| --- | --- |
| `sessions/SessionManager.ts` | Opens chats on AI tools, runs their turns one at a time, passes questions and answers. `sessions/access.ts` holds the three access levels. |
| `acp/` | Speaks the Agent Client Protocol to each AI tool, with a small table of differences per tool. |
| `orchestration/Orchestrator.ts` | Lets one agent hand work to others without waiting. An agent creates a job and tasks, starts workers, and ends its turn. Results come back as messages that start its next turn. |
| `review/ReviewLoop.ts` | The build, test and review procedure for one job. |
| `checks/Checks.ts` | Runs the project's tests. `checks/projectCheck.ts` finds the command. |
| `worktrees/Worktrees.ts`, `RunFolders.ts` | Makes, updates, merges and removes git worktrees, and decides where each job works. |
| `slices/SliceRecords.ts` | One record per slice: where it is, its checks, evidence, revisions and history. It also starts the merge of an approved slice. |
| `slices/Milestones.ts` | One record per milestone: its branch, its worktree, and merging it when its slices are done. |
| `slices/SliceRuns.ts`, `SliceReceipt.ts` | Starting a slice's job, and the one-line result and receipt it ends with. |
| `changes/Changes.ts` | Takes tree stamps and compares them, to say what a job changed. |
| `slices/FileChanges.ts` | The record of the work: each file an agent changed in one of its turns for a job, with the task and the reason it gave in its report. Kept when a chat is deleted. |
| `git/GitActivity.ts` | A record of everything Relay did with git, for the Git screen. |
| `product/ProductRuns.ts` | Starts and stops the project's own product for the owner to try: from the project, from a milestone's work so far, or from the copy of a slice that waits for their review (it is merged nowhere yet, so this is how they look at it before deciding). A trial run works on a copy of their content. A slice's run stops when they approve it or ask for changes. |
| `health/Health.ts` | Relay watching itself. See "Restarts and health". |
| `processes/ProcessRegistry.ts` | Records every process Relay starts, so none is left behind. |
| `knowledge/Upkeep.ts`, `workflows/Workflows.ts`, `usage/UsageService.ts` | Keeping knowledge up to date, running workflows in stages, and reading each AI tool's usage limits. |

### How agents talk to the engine

Agents reach the engine through tools. Each chat's AI tool starts the small program `dist/mcp/server.js`, which
passes tool calls to `mcp/ToolServer.ts` in the engine, on the local machine only, behind a secret made fresh at
each start. The tools are listed in `orchestration/tools.ts`. The ones that matter for slices are
`review_loop_start` (build, test and review a change), `report_done` (a worker's report, with a verdict when it
is a review), `task_done` (tick a task of the plan), `evidence_record` (show something for one check) and
`ask_user` (a question for the owner).

An AI tool may ask before it calls a tool. A call of one of Relay's own tools is never the owner's to allow: Relay
answers the request itself, at every access level (`relayTool` in `sessions/access.ts`). Who may call which tool, and
what each refuses, is the tool server's own rule (`toolsFor`).

### What an agent in a chat can do with Relay

An agent the owner talks to can work the roadmap, the product and the project as the owner does from the
screens. Each of these tools is the action behind a button, called with who asked, so a chat and a button go
through one rule. The actions are named in `orchestration/relayActions.ts`; the host provides them
(`src/host/agentTools.ts`) from the same functions the screens call. An agent given a task by another agent can
read with them, not change anything.

| Tool | What it does |
|---|---|
| `roadmap_status`, `roadmap_item` | Reads the whole roadmap; reads one slice or milestone in full (its plan, where it stands and why, what failed, the folder its work is in, its history). |
| `milestone_save`, `slice_save` | Adds or changes a milestone or a slice: title, purpose, status, plan, what it needs first, the files it changes, its place. Written by `roadmap/RoadmapEdit.ts`, committed, and on the Roadmap at once. A plan changed after it was agreed is the owner's to agree again. |
| `milestone_remove`, `slice_remove` | Deletes one. The owner confirms on their screen first. |
| `slice_build`, `try_again` | Starts a build; tries a failed slice or milestone again. The same refusals as the buttons (a plan not agreed, another slice needed first, too many builds). |
| `slice_mark` | Says by hand that a slice is done (it failed, but its work is in) or not done (it is done, but does not work), with a reason. See below. |
| `slice_send_back` | Sends a slice that waits for the owner's review back to its builder with the owner's changes. |
| `product_run`, `tests_run` | Starts, stops and reads the running product (the one running state every Run button shows); runs the project's tests on a slice's work, on a milestone's combined work, or on the project as it is. |
| `show_file` | Opens a file in the middle of Relay's own window, never in a VS Code tab (a mock-up, a page, a picture), so an agent never asks the owner to run a command to see it. A web page is shown live in a sealed frame, fetched from `src/host/pageServer.ts`: a server on the loopback address only, each page behind a secret path, because Relay's window may run no script but its own and a page put into it as text would be held to that. |
| `git_status`, `knowledge_status`, `relay_health` | Read what the Git screen, the Knowledge screen and "Relay noticed about itself" show. `knowledge_status` can also have a topic brought up to date. |

Approving, merging and committing the owner's own changes are never offered: an agent asks the owner.

Where a slice stands is still worked out from the facts of its job, in one place (`SliceRecords.where`). A mark
by hand is one more fact, kept on the slice with who said it and why, for the job it was said of: it holds until
the slice is built again. What an agent asked for (built, tried again, sent back, its plan changed) is in the
slice's History as "Asked for by an agent", with the agent and the chat.

## The plan on disk

A project's plan is plain files, read by the host (`src/host/plan.ts`, `src/roadmap/Roadmap.ts`):

- `.relay/roadmap.md`: the milestones.
- `.relay/milestones/<id>/roadmap.md`: the slices of one milestone, in order.
- `.relay/milestones/<id>/<slice>.md`: one slice's plan, with three sections Relay reads. `## Outcome` is one
  sentence. `## Acceptance` is the checks, one per line: `- [ ] A sentence (proof: tests | id: short-name)`.
  `## Tasks` is the work in order. Relay may write three more lines in a new plan's front matter, never an agent:
  `follows:` (the done slice it changes, made by Request changes), `reverts:` (the done slice it takes back out,
  made by Revert) and `restore-data:` (the backup of the owner's data a revert puts back once it is in).
- `.relay/rules.md`: may name the test command, as `check-command: npm test`. Without one, Relay guesses from
  the project's files (`Cargo.toml` → `cargo test`, `package.json` → `npm test`, …). A command that cannot even
  start on this computer (exit 127 or 126: its program is not installed) is never a failing test: its check is
  `not_started`, which is no verdict. An agent then reads the project (Makefile, scripts, AGENTS.md, CI) in a
  look-only chat of Relay's own and names the command its developers really run, and any git-ignored folders a
  copy must have inside it. Every check runs with `RELAY_PROJECT` set to the project's own folder, so a command
  run in a copy reaches the tools the project keeps there through it (argus:
  `make test-changed PYTHON=$RELAY_PROJECT/.rebuild-qa/strategy-python/bin/python3 …`); a link is the last resort,
  as it can break tests that ask git about paths inside it. Relay writes that here and into `.relay/worktrees.json`, links the folders into the
  project's copies, and runs the tests with it (`Checks.findCheck`, set in `Runtime`). If that cannot start
  either, both files go back as they were. With nothing found, the project is treated as having no tests, and
  the chat is told why.
- `.relay/reports/`: receipts.

These files say what to build. Where a slice is comes from the store, not from these files.

### One `.relay/`, kept by Relay

`.relay/` is part of the project, in git, so a fresh clone has its plans, knowledge, agents and rules. It has one
live copy: the project's own folder. Relay is its only writer and keeps it committed by itself
(`Worktrees.keepRelay`): a moment after it changes, and just before a job's copy is made, only `.relay/` is
committed, on the branch that is checked out, with a message the project's own commit rule lets through. What
the owner has staged stays staged, the project's other hooks (for code) are not run, and nothing is committed
during a merge, rebase or cherry-pick of theirs. Nobody is ever asked about it.

A job's copy also has `.relay/`, but it is never part of the job's work (`Worktrees.relayOut`). What was changed
there (a knowledge check after a build, an agent's edit by hand) goes to the project's own when the job comes to
rest, is committed, or is thrown away: a file goes over when the project's has not changed since the copy
began; one that has is left as the project has it, and the job's Git history says so. A job's merge holds
only its code.

## How a slice moves

The slice's record (`slices` table, `SliceRecord` in `src/shared/contracts/slices.ts`) is the only truth about
where a slice is. A slice with no record is planned. The states, and the phase each is shown as:

| State | Shown as | It is in this state when | What moves it on |
| --- | --- | --- | --- |
| (no record) | Plan | Nothing has been started. | The owner presses Build. The host checks that the plan is agreed (when `relay.plan.review` is `required`) and that no more than `relay.plan.buildAtOnce` builds are under way. A job is created for the plan file. |
| `building` | Build | The job exists, and its review loop is in its build step (or has not started yet). | The builder reports. |
| `checking` | Test | The loop is in its test step. | The tests finish. |
| `reviewing` | Check | The loop is in its check step, or is ruling on the checks after approval. | Every reviewer has given a verdict. |
| `awaiting` | Your Review | The loop ended approved, the owner asked to review each slice, and this revision is not yet approved by them. | The owner approves, or asks for changes. |
| `merging` | Merging | The loop ended approved and the work is still in the slice's worktree. | The merge finishes. |
| `done` | Done | The job's work is recorded as merged. | Nothing. |
| `failed` | Failed | The loop ended without approval, the merge was refused, or the job was lost. Always with one reason. | The owner tries again, or has it fixed. |

Two things are worth knowing about how this works.

**The state is derived, not set by hand.** `SliceRecords.sync()` looks at each slice that is not done and works
out its state from durable facts: its job, the latest review loop of that job and the step it saved, and how
merging went (`where()` in `SliceRecords.ts`). It runs when the store reports a change to a job, loop, test run,
task or review, every half minute, and at start. So the record is right after a restart, and it cannot drift
from what happened.

**Merging is the engine's own next step.** When `sync()` finds a slice in `merging`, it starts the merge itself,
once per approval. No screen starts it, so approved work is not left waiting for a window to be open. (When
`relay.plan.addWhenChecked` is off, it waits and says so.)

Each change of state is written to `slice_events`, which is the slice's timeline.

### The review loop

A slice's build is started by Relay itself (`SliceRuns.start`): the agent in charge's chat is opened for the job, and
the pipeline starts at once, with the Coder as builder and the reviewers the plan names (`reviewers:` in its front
matter). Nobody is asked to start it; the agent in charge is told when it ends. `ReviewLoop.start()` returns at once.
The loop then runs as tasks of the job, saving where it is at every step so a restart can pick it up. It goes like
this:

1. **Build.** The builder is given the task, with the plan's checks and tasks. For each check proved by tests it
   names the test that proves it, reusing an existing test first (`report_done` with `covers`). On a later try, the
   same builder chat is given what failed, or the points to fix, each by number, to answer fixed or disputed.
2. **Tests.** Relay runs the project's tests on what the builder left, and records the result with the tree stamp
   of the files it ran on. If they fail, the work goes straight back to the builder with the end of the output, with
   no reviewer involved; after three failed runs in a row the owner decides.
3. **Check.** One check, sized to the change by `riskOf` (`review/risk.ts`): small, one quick evidence check by the
   first reviewer on a fast model at low effort; normal, the reviewers named; ui, those and the UIDesigner, both
   waited for; risky, those, every reviewer a path rule requires, and a second opinion. Every check starts with the
   evidence: does each check have a test that really proves it, and did it pass? Each reviewer reports `approved`,
   `approved_with_fixes` or `changes_needed`, with its points as `findings` (`must` or `small`), kept in
   `review_findings`.
   - `approved_with_fixes`: the builder makes the small fixes, the tests run, and it is accepted with no second check.
   - `changes_needed`: the builder answers each point (fixed, or disputed with why); after the tests, only the
     reviewers with musts still open look again, at their own points with the builder's answers and the change since,
     and rule on each (fixed, dropped, or still open). A reviewer that approved is not asked again.
   - Musts still open after the second look: the loop ends `unsettled`, and the owner chooses between "Let Lead
     re-plan the slice" (Lead rewrites the plan; it is built again from it) and "Stop the slice".
4. **Accept.** Once the check approves, the checks are ruled on, the work is committed on the slice's branch, and the
   receipt is written. The loop ends `approved`. A check proved by tests is met only when its covering test exists
   and passed in Relay's own run on that code.

Details that matter:

- **Tries.** Failed test runs in a row are limited by the agent in charge (`maxRounds` in its file), three when it
  says nothing, never more than ten. The check has at most two looks.
- **Who checks it** is decided by the size of the change, before the build from its lanes and after it from the
  change (the higher counts), and kept on the slice (`slices.tier`). The chat's old Quick / Balanced / Thoughtful
  setting is gone.
- **Other ways it ends early:** the builder changed nothing when asked to fix it, the builder said it could not
  do the work, the tests were not allowed to run, or a reviewer kept giving no verdict.
- **A reviewer that changes files** when it is read only is not counted, whatever it said.
- **A project with no test command** is built and checked without tests, and the chat says so. Its slices are
  "not proven by tests", get at least a normal check, and the owner is offered once to have tests set up (a Side
  Request; Not now is never asked again).
- **The full test run** (`full-check-command:` in the rules, else the check command) is timed by Relay when nothing is
  being built, at most once a day and again after a milestone is done, in `test_runs`. It never holds a slice up.
  Over its budget (`tests.fullRunBudget`, 3 minutes unless the project says otherwise) Relay files one Side Request,
  "Bring the test run back under N minutes", and no second while that one is not done.

### Checks, evidence and revisions

- **A check's standing** is kept per check (`slice_checks`): met, not met, or not known, with the files that
  show it and who ruled. Every reviewer's answer is read. A check takes the firmest answer: not met if anyone
  says so, else met if anyone says so, else not known. A check is met only when the files named as evidence
  exist and the tests passed.
- **Evidence** (`slice_evidence`) is of three kinds: a run of the tests by Relay, what a reviewer ruled on one
  check, and what an agent showed for one check with `evidence_record`. Each piece carries the tree stamp it
  was recorded on. Evidence from older code is kept and marked as not current. What an agent shows does not by
  itself make a check met.
- **A revision** (`slice_revisions`) is made each time a slice's build is approved: R1, then R2, each with its
  commit and how its checks stood. The owner's verdict on a revision is stored with it.
- A slice built again by a new job starts with no check standings and no ticked tasks. Its evidence and
  revisions are kept.

### Sent back by review or tests

When a slice goes back to its builder, the screens say so and say why. This is read from records that already
exist, not stored a second time:

- Each reviewer's own words are kept with its verdict in `reviews.said` (migration 21).
- `sentBack` on a slice's view (`sentBackSchema` in the contracts) is worked out from the failed test runs and
  the `changes_needed` reviews of the job. Each entry has the try it ended, why (`review` or `tests`), who asked
  and what they said, the test command when it was the tests, and whether it is being fixed, was fixed, or was
  left.
- The view also carries `tries` (which try of how many), and the status line says it: "Build · try 2 of 3,
  fixing what the review asked for".

Reviews recorded before migration 21 have no words kept.

### The owner's own review

This applies only when `relay.review.outcome` is not `never`.

- **A slice** (setting `slice`): after approval the slice is `awaiting`. `SliceRecords.approve()` marks the
  revision approved and the slice moves to `merging`. Asking for changes records the owner's words on the
  revision and starts a new review loop on the same job, with the same builder and reviewers, given those words.
  Approved again, it is the next revision, and the owner is asked again.
- **A milestone** (setting `slice` or `milestone`): when every slice is done the milestone is `awaiting`.
  Approving it lets the merge go ahead. Asking for changes has Lead plan new slices in that milestone; it is
  open again until they are done.

## How merging works

Branches are in three levels: the owner's branch, then `milestone/<name>`, then `slice/<name>`.

### A slice into its milestone

The milestone's branch, and a worktree of Relay's own for it, are made when the milestone's first slice starts
(`Milestones.ensure`). The branch is cut from whatever the project has checked out, and that branch is
remembered as the one to merge back into (the base branch). Each slice's worktree is cut from the milestone's
branch (`RunFolders.ts`). Slices never merge into the owner's own folder.

`Runtime.land()` merges one job at a time, in turn, so each is combined with what went in before it. The steps
(`landNow`):

1. Wait until no agent is still working in the slice's worktree.
2. Hold the merge if a check asked for after approval says changes are needed. Nothing is merged over a finding.
3. Commit the slice's work on its branch.
4. Bring the milestone's branch into the slice's worktree.
5. **If they clash**, the slice's builder is given the one task of settling the clash there. If it cannot, the
   merge stops with the files named.
6. **Run the tests** on exactly what is about to be merged, unless they already passed on these same files.
7. Check the files did not change during the tests, then merge into the milestone's branch.
8. Remove the slice's worktree, and commit its receipt.

There is no second code review after a clash is settled. Only the tests must pass again.

A plain chat's job, when the owner adds it, goes the same way into the branch the project has checked out: its
builder (the one its review loop names) settles a clash, or fixes tests that fail on the combined work, before
the owner is told. A job with no builder on record stops with the files or the output named.

### A milestone into the owner's branch

`Milestones.sync()` merges a milestone when every slice its roadmap lists is done (and the owner has approved
it, if they asked to). The steps (`Milestones.merge`):

1. The project must have the milestone's base branch checked out. If not, it stops and says to switch back.
2. Bring the base branch into the milestone's worktree. A clash is settled by an agent there, or it stops.
3. Run the tests on the whole milestone.
4. Merge into the base branch. If the owner's uncommitted changes are in the way, it stops with "commit
   first". If only `.relay/` is in the way, Relay commits it (as it keeps it committed) and goes again.
5. Remove the milestone's worktree, and mark it done.

A milestone that is given more slices later is opened again, on a fresh branch.

## The new core (per project)

Relay's middle is being rebuilt ([the plan](plans/relay-core.md)), one project at a time. Everything in this
section applies only to a project the new core is **on** for; with it off, a project is built and merged exactly
as the rest of this page says. The code is in `src/runtime/core/`, beside the old path, which it does not change.

**The switch.** `NewCore` (`src/runtime/core/NewCore.ts`) is the one place that says whether it is on
(`NewCore.on`), kept in the project's store (`project_state`, key `newCore:<folder>`). It is off for a project
Relay already had and on for one added from now on (`decideDefault`, said once when the app's engine starts, from
whether the project's store was made at that start). The owner changes it in Settings › General, "Relay's new
core". The plan's view carries it as `core` (`coreViewSchema` in `src/shared/contracts/core.ts`).

**The main branch.** The project folder is kept on one branch, its main: the branch checked out when the new core
was first used on the project (`NewCore.mainOf`, decided once and kept). Copies are cut from it and slices are
merged into it, whatever the folder has checked out at that minute.

### Only the merge writes to the project folder (rule 1)

- **A chat in the project folder only looks there**, whoever it is: Lead, a helper, a chat with a builder
  (`NewCore.looksOnly`: any chat that is not in a copy of its own). Its AI tool is set to read only and its
  requests to change files are refused (`decide` in `sessions/access.ts`, as for any read-only agent). After each
  reply, a file is put back when it changed during the reply, differs from what is merged, and one of the reply's
  own steps named it (`watchFolder` in `core/seal.ts`). A file no step named is left alone, because Relay cannot
  tell it from another tool's work; the next merge commits it as a change made outside Relay. A file that a merge
  changed during the reply is never touched.
- **Builders work in their build copy**, a git worktree in Relay's own folder (`Worktrees.create`, as before),
  cut from main, on the slice's own branch.
- **None of the project's git hooks run** for anything Relay does in the project or its copies: every command goes
  with `-c core.hooksPath=/dev/null` (`hookless` in `core/folder.ts`), and commits with `--no-verify`. What a hook
  checks belongs in the project's test command. The baseline's record lists the hooks that are switched on, so
  this can be said.

**The merge** is one function, `mergeSlice` in `core/merge.ts`, called through `NewCore.merge` by
`Runtime.landCore`. Given a slice's branch it does four things, each safe to run again:

| Step | What | The git commands |
| --- | --- | --- |
| a | **The folder is put right** (`tidyFolder`). A move cut short is finished (`finishMove`). A merge, rebase, cherry-pick or revert left half way is given up, with the files as found kept first under `refs/relay/kept/…`. Another branch checked out, or no branch: the folder returns to main; what is uncommitted comes along, or is committed where it is; commits on no branch get a branch. `.relay/` entries left staged by the records' move are unstaged. Then **what was changed outside Relay is committed** as "Changes made outside Relay", in Relay's name, with the files listed. Nobody is asked; it is said afterwards. | `git merge --abort` (or `rebase`, `cherry-pick`, `revert`), `git checkout <main>`, `git rm -r -f --cached -- .relay`, `git add -A`, `git commit --no-verify -m "Changes made outside Relay"` |
| b | **The merge is worked out in a merge copy**: a worktree at main's commit, in Relay's own folder. The slice's branch is squashed onto it, so main gets **one commit per slice**, with the slice's own message (each file, who changed it and why: `FileChanges.commitMessage`). A clash is not settled here: its files are named, and the slice's builder settles it in its own copy. | `git worktree add --detach <copy> <main>`, `git merge --squash <branch>`, `git commit --no-verify -m <message>` |
| c | **The tests run on the merged result**, in the merge copy, made ready from the project's recipe first. If they fail, the folder is untouched. | the recipe's test command |
| d | **The folder moves forward in one step**, only from exactly the commit the merge was worked out on and with nothing uncommitted (changed meanwhile, it starts again at a). The move is noted first (`relay-move.json` in the git directory, and `refs/relay/moving`), so a crash during it is finished at the next go. | `git merge --ff-only <commit>` |

A squash is used, and not a merge commit or a rebase, because it gives main exactly one commit per slice whatever
the slice's own history was (its tries, a clash settled in its copy), keeps main a straight line the folder can
always be fast-forwarded along, and makes Revert a plain `git revert` of one commit.

When it does not go through (`Runtime.landCore`):

- **A clash** goes to the slice's builder, in its copy: main is brought into the copy with the clash left marked,
  the builder settles it (`settleClash`), and the merge is worked out again. Never to the owner. A clash that was
  settled is a line in the slice's list ("it changes notes/notes.js, which work merged before it changed too:
  Coder settled the clash in its own copy"; `Pipeline.mergeNoted`).
- **Tests that fail on the merged result** go to the builder with the output, in its copy brought up to date on
  main first (`repair`), twice. Then the slice says so, with the output and what was tried.
- **Both are steps of the pipeline like the build itself** (`Runtime.coreStepFor`): the builder's reply ending is
  the signal, and nothing has to be reported. Whether the clash is settled is measured (`Worktrees.settled`);
  whether the failure is fixed is the tests, run again. What the builder said is its account, nothing more.
- **Every run of the tests on the merged result is in the slice's list** (a `test` event marked `merged`;
  `Pipeline.mergeTested`), under Merging in its Activity ("Relay ran `npm test` on the merged result · 61
  passed"). It is not one of the builder's three tries.
- **Who looked when they failed there is in the list too**: a note between the run that failed and the run that
  passed, with the builder's name and the first line of what it found (`Pipeline.mergeNoted`).
- **A merge copy that cannot be made ready** (an install that fails) is the recipe's fault, not the slice's: the
  slice's work is kept, and the baseline is run again.

**Outside changes are said afterwards.** Each thing the merge did in the folder is a line in Relay's record of
git (`git_actions`: `outside_changes`, `folder_put_right`, `leftovers_unstaged`, `move_finished`). The plan's
`core.outside` gives the last few outside changes as the line a screen shows: "2 files were changed outside
Relay; they were committed as b194f10", with the files.

### A project is proven buildable before anything builds (rule 4)

**The recipe** is how a project is installed and tested in a copy of it: its install commands, its test command,
what a copy is linked and given, its ports and its data (`recipeSchema` in `src/shared/contracts/core.ts`). It
brings together what was spread over three files, which are still where the owner and agents write them:
`check-command:` in the rules, `worktrees.json` (link, copy, setup) and `run.json` (the product's address and
`content`). It is worked out in this order (`NewCore.runBaseline`):

1. **From the project's own files**, with no agent (`recipeFromManifests` in `core/recipe.ts`): the test command
   as before (`resolveProjectCheck`), else `make test` when the Makefile at its top has a `test` target
   (`makeTest`: a project whose tests are behind its Makefile is not taken for one with no tests; `check-command:
   none` in the rules still says there are none); for each part with a `package.json`, its lockfile's own install (`npm ci`,
   `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`, `bun install --frozen-lockfile`; `npm
   install` with no lockfile), after the setup command the records already keep; every other installed-packages
   folder git ignores (a Python `.venv`) lent by a link, and every env file git ignores given as a copy
   (`copiesNeeded`); each `…PORT=` line of those env files, and the port of the product's address
   (`RELAY_PRODUCT_PORT`); `content` as the data.
2. **From an agent**, only when that did not pass: Lead is asked, in a chat of Relay's own that only looks, to
   work it out in the copy and report the commands (`recipeAsk`, `recipeFoundIn`). **Relay then runs them itself
   in another fresh copy**: an agent's word is never the proof. A project whose own files name a test command is
   never made "a project with no tests" on an agent's word. What an agent worked out is tried first the next time.

A part with a `package.json` is **installed in each copy, never lent the project folder's `node_modules`**, even
where `worktrees.json` asks for that link. Nobody installs in the project folder under the new core, so its
packages fall behind what is merged; and a link is shared by every copy, so one build's install would change
another's. (This costs an install for each copy. A cache of installed packages by lockfile is not built.)

**The baseline** is that recipe run once in a fresh copy of main: installed, then tested. It is saved as the
project's ONE record (`baselines`, store migration 40; `baselineSchema`): the recipe, `passed`, `no_tests` or
`failed`, when, how long, the commit, the end of the output, what is missing in plain sentences, and the git
hooks that are switched on (Relay's commits skip them: what they check belongs in the test command).

- **It is run** when the new core is turned on for a project (so, when a project is added), when what the recipe
  is worked out from changes (`recipeInputs`: every manifest and lockfile of the project, and the three records
  files; looked at at start, every hour, and after every merge), and at most once a day otherwise (`NewCore.due`).
- **No baseline, no builds** (`NewCore.holds`). A slice of a project with no passing baseline does not start:
  `SliceRuns.start` refuses it in the engine, and the plan refuses the build with the same sentence. Why is said
  once, as the project-level need `core.need` on the plan (`kind: 'set-up'`, the text, what is missing, the
  output), for the Project page to show as a note from Relay. It offers two things (`host.plan.baseline`): run it
  again, or have it put right by a slice in Side Requests, "Make the project install and pass its tests in a
  fresh copy", which is the one slice let through while the baseline fails (`NewCore.exempt`).
- **A project with no tests** passes with "installs and has no tests" (`no_tests`). It is built; the one-time
  offer to have tests set up (`offerTests`) is made from that, not from a guess at its files.
- **A re-run that fails** stops new builds and says so. It fails nothing that is already being built.
- **A run cut short by Relay quitting** saves nothing (a command cut off says nothing of the project): the record
  stays as it was, and the baseline is run again at the next start.
- **Tests that cannot be run at all** on a merged result (their command cannot start, or the merge copy does not
  install) are the recipe's fault, never the slice's: the slice's work is kept, its builder is not asked to fix
  anything, and the baseline is run again.

**Every copy is self-contained** (`NewCore.prepare`, used for a build's copy by `Worktrees.create`, for the merge
copy and for the baseline's): what it borrows is linked and what it is given is copied (`furnish`), each install
command is run in it, and it gets **its own ports**: a range of 20 found from the copy's path, moved on while
anything listens at its start (`portsFor`). Each port the recipe names is given to everything Relay runs in the
copy under the recipe's own name for it (`PORT`, `API_PORT`, …, with `RELAY_PORT_BASE`), and written into the
copy's env files in place of the project's. The data the recipe lists is copied in. Nothing a copy was given is
ever part of a slice's work.

On the new core the test command Relay runs for a project is the recipe's (`NewCore.testCommand`, read by
`Checks.run`), wherever it runs it.

**A copy is ready at once.** How long a copy took to be made ready is measured step by step (`NewCore.prepare`:
checkout, ports, data, packages) and written to the slice's event list ("copy ready in 1.4 s: checkout 0.9,
packages 0.3 (from cache), data 0.2"; `copyLine`); over 5 seconds it is logged as `copy.slow` with the slow step.
The target, when its packages are kept, is under 2 seconds for a small project and 5 for a large one. Four things
make it so:

- **Packages by clone, never by install, when they are kept** (`InstallCache`, `src/runtime/core/installCache.ts`).
  A copy's **dependency key** is its lockfiles and manifests, the Node version and the recipe's install commands
  (`keyOf`). The first copy with a key installs, and what the install left (`node_modules`, `.venv`, `venv`, in each
  part) is kept under Relay's own folder (`<copies>/.install-cache/<project>/<key>`); every later copy with that
  key gets it by `cloneTree` (`src/runtime/core/clone.ts`): a copy-on-write clone (`cp -c -R` on APFS,
  `cp --reflink` elsewhere), else a tree of hard links, else byte by byte; what worked between two volumes is
  remembered. The baseline is the first copy, so a project's first slice never installs. The five most recently
  used keys of a project are kept. An install that fills no folder Relay knows of is not kept, and such a project
  installs in each copy as before.
- **A copy knows what its packages are for** (`relay-deps` in the copy's own git folder). Before every test run
  in a slice's copy (`NewCore.ensureInstalled`, from the pipeline's Testing), and whenever a copy is made ready
  (the merge copy, after the slice is squashed into it), the key is worked out again from the copy's files; when
  it is not the one installed, Relay installs: from the cache when that key is kept, else the recipe's commands,
  whose result is then kept. So a slice that adds a dependency has its tests run with it, whether or not its
  builder installed; it is said in the slice's Activity ("packages changed: installed in 6.2 s"). An install that
  fails for the slice's own files goes back to its builder with the output, as a failed test run does.
- **One spare copy** (`NewCore.spare`, `takeSpare`): after each baseline that passes and each merge, one copy at
  main's commit is made ready beside the others (`<copies>/<project>/spare`), with its packages. A job's copy takes
  it (`git worktree move`, then its own branch), is given its own ports, and the next spare is made behind it. A
  spare behind main is checked out at main, and its packages made to fit. A spare is made only by clone (never
  the reason a project installs), never when the disk has under 5 GB free, removed after a day unused or when the
  new core is turned off; there is never more than one.
- **The merge copy is kept** between merges (`keepCopy`): set back to main each time (`checkout -f`, `reset
  --hard`, `clean -fd`, which leaves what git ignores), so its packages stay installed. It is made afresh after a
  merge that did not go through.

After a merge that changed the key, main's key is the new one. The merge's own passing tests on the merged result
were run with it installed, so when the project's files still give the same commands the baseline's record is
moved on to that commit and nothing is run again (`adoptMerge`); otherwise the baseline is run, and while it runs
the last one stands, so no slice is held. A lockfile two slices both changed is a clash like any other: it goes to
the second slice's builder, and the packages are then installed for the lockfile as settled.

**What is never committed as an outside change** (`leftOut` in `core/folder.ts`): a new file that looks like a
secret (`.env`, `.env.*` but `.env.example`, `*.pem`, `*.key`, `id_rsa*`, `*credentials*.json`) or is larger than
20 MB. It is left where it is, named in the repository's own `.git/info/exclude` so it neither stops a merge nor
is committed by the next, and said in the record of what Relay did with git (`outside_left`). What Relay kept of a
folder before undoing something there (`refs/relay/kept/*`) is removed after 14 days, at each engine start
(`pruneKept`).

### A slice has six states, and Relay moves it (rule 3)

For a project the new core is on for, a slice's life is the pipeline in `src/runtime/core/pipeline.ts`, started by
`SliceRuns.start` in place of the review loop. Relay's code moves the slice, from what Relay measures: whether the
copy changed, an exit code, one verdict field. Agents only produce content.

**The event list.** Everything that happens to such a slice is one row of `slice_log` (store migration 41;
`SliceLog` in `src/runtime/core/sliceLog.ts`): a state entered, an agent given a step and how that ended, what the
copy's diff measured, a test run with its exit code and the end of its output, the size of the check and who was
asked, each verdict with its findings, each step of the merge, what holds it and why, a retry, a note from
outside. The list is only added to. There is no other record of where the slice is: its state (`stateOf`), what
holds it (`heldOf`), its tries (`triesOf`), its proof line (`proofOf`), its times (`timesOf`), its one-line
progress (`progressOf`) and its Activity (`activityOfLog`) are each one pure function of the list, in that file.
The slice's record keeps its old `state` column in step for the screens there are today, by one map (`shownAs`):
Building → building, Testing → checking, Checking → reviewing (merging once its check is passed), Merged → done.
The slice's view carries the new facts as `core` (`sliceViewSchema`).

**Six states and no others:** Planned (no record) → Building → Testing → Checking → Merged, and Released, which
is its milestone's (`milestoneAllMerged` says when a milestone may be released; the release itself is rule 7).
**Failed and stopped are not states.** A slice is where it is, with a note of what holds it (`Held`):

| Held as | Meaning | What happens |
| --- | --- | --- |
| `baseline` | The project's recipe does not run: its tests cannot start, they fail on main too, a copy cannot be installed | The baseline is run again; the slice carries on by itself when a run that ended after the hold passes. Nobody is asked about the slice |
| `retrying` | Something Relay tries again by itself (the folder kept changing during the merge, a backup that could not be taken) | Tried again after a minute; after five goes at a merge, the one question |
| `owner` | Relay has nothing left to try | One plain question in the slice's chat (shown in Needs you), with what Relay tried: Try again, or Stop this slice. Today's screens show the slice as failed, with what holds it as the reason |
| `stopped` | The owner stopped it | Its work is kept in its copy; building it again carries on there |

**Every move, as built:**

| In | Relay does | Next |
| --- | --- | --- |
| Building | The build copy is made when the builder first needs it (`NewCore.prepare`); the builder (Coder) is given the task, the plan's path, its lanes and the knowledge for its files. **Its reply ending is the signal**: nothing has to be reported (`CoreStep`, `Orchestrator.coreTurnEnded`). Relay then measures the copy against where it started (`Worktrees.diff`) | Changed → Testing. Nothing changed → asked again once with a plain note ("You changed nothing: …"); again nothing → Lead re-plans, once; again nothing twice → the one question |
| Testing | The recipe's test command is run in the copy with the copy's own ports (`Checks.run` with `find: false`: a command is never looked for, and the rules and `worktrees.json` are never rewritten, from inside a slice). A run that passed on exactly these files is not made twice | Exit 0 → Checking. Non-zero → the baseline is asked first whether main fails too (`recipeAtFault`: a baseline proven on main's current commit says no; an older one is run again); if so, held for the baseline. Else the end of the output goes back to the builder, **3 failed runs in all**, then the one question. A command that cannot start → held for the baseline at once |
| Checking | The size of the check is `riskOf` (unchanged) and its reviewers `reviewersFor` (the one rule, shared with the review loop). Each ends with **one call of the `verdict` tool**: `approve`, `approve_with_fixes` or `changes_needed`, with findings ({text, severity must or small, file, line}). Nothing else is read | All approve → the merge. Any `approve_with_fixes` → the findings go to the builder once, the tests run again, then the merge, with no second check. Any `changes_needed` → the findings go to the builder, the tests run again, and the reviewers that asked look again at their own findings (round 2); still changes → Lead re-plans, once; then the one question |
| (a reviewer changed files) | A check only looks: what was tested is what is merged. When the verdicts are in, the copy is measured against the state the tests passed on, and every file that differs is put back as it was then (`Pipeline.setAside`). A read-only reviewer's edits were already put back by its own chat; this is for one that is not read only | Said in the slice's list ("2 files were changed in its copy during its check (…): put back as they were when the tests passed"). Its verdict stands |
| (no verdict) | A reviewer whose reply ends without a verdict is asked once more, in the same chat, for just the verdict; then replaced once by a fallback (what it runs on next, else another model family) | Still none → no objection for a small or normal check, said in its proof ("Critic gave no verdict"); a UI or risky check is held with the one question |
| Merged | What it does now is recorded first: the builder's `doesNow` if it gave one, else the builder is asked one short question, else the plan's own Outcome (`slicePlan` gives it; its title only when the plan has no Outcome). Then the merge of rule 1 (`Runtime.land`, which is `landCore`): a clash or failing tests on the merged result go to the builder in its copy | In the project → Merged, with its commit. Could not be settled → the one question. Blocked → tried again by itself |

Lead re-plans in the slice's own chat: Relay sends it what was measured and what the reviewers still ask for, and
when that chat's reply ends the slice is built again from the new plan, in the copy it has. A re-plan starts the
tries from nothing (`planOf`); a slice is re-planned by Relay once in a go.

**`advance`.** The machine is one function, `Pipeline.advance(sliceId)`. It reads the event list and the world
as it is (does the job have a copy; how does the task of the open step stand in the store; what is the copy's
fingerprint and was it tested; is the job merged), does the next thing, and writes what happened. It keeps
nothing in memory that matters, so a step cut short is simply done again:

- it is called when a build begins, when a task, a go or a job of the slice changes, when any reply of its chats
  ends, when a baseline changes, at every engine start for each slice not merged, and every minute as a safety
  net (`timing.pipeline`);
- two advances of one slice never run at once: one asked for while another runs is one more look when that ends;
- a step given to an agent carries the pipeline's own name for it (`build#3`, kept in the task's options): a task
  started just before a crash is found again by that name, never given twice;
- an agent whose go ended badly (Relay restarted, its AI tool did not start or went away, its reply failed) is
  started again, three times in a row at most; one that ran out of allowance, or failed twice, is started in a
  new chat on what it runs on next (`nextRouteFor`), in the same copy;
- an agent sitting idle on its step (its reply was cut off by a usage limit and nothing picked it up) is given up
  on after a few seconds (`Orchestrator.giveUp`), and the step is given again;
- **an agent silent in the middle of its reply is not left there.** When nothing has been written in its chat for
  30 minutes while its reply is under way (it waits on a command of its own that hangs, or its AI tool stopped
  answering), Relay ends that go, closes its AI tool, says so in the slice's list and gives the step again like any
  other go that did not finish (`Pipeline.watch`, `timing.pipeline.silentMs`; timed by this run of Relay from when
  it last saw the chat change). A reviewer is then asked for just its verdict. An agent that waits on the owner in
  the middle of its reply (a permission, a question of its own) is never taken for a silent one, and its silence is
  counted again from the answer;
- **an agent that ended its reply to wait for an answer is not idle** (`Orchestrator.waitingOn`). One that asked
  the owner (`ask_user`) waits as long as that takes. One that asked Lead (`ask`) is answered by Lead's chat, which
  the question wakes; when that chat is at rest and two minutes have passed with no answer, Relay answers in its
  place ("Nobody could answer your question in time. Decide it yourself, the way that fits the slice's plan
  best…"; `Orchestrator.answerForLead`, `timing.pipeline.answerMs`), so nobody waits on nobody;
- **Lead's chat is never woken for a step of the pipeline.** A builder that calls `report_done` all the same, or
  whose reply fails, changes its task's record, which is all the pipeline reads; no `worker_done` or failure is
  sent to the chat in charge, whether or not this run of Relay gave the step. After a restart that chat is not
  started again for the job either, and an agent carried on from where it was cut off is told to end as it was
  first told: with its reply, or its one verdict;
- how a copy was made ready is kept with the copy (`relay-ready.json` in its own git folder), so a slice whose
  build was cut off by a restart still says it;
- the merge is stage 1's, which finds what was already done; a slice found in the project after a crash is
  recorded as merged, once.

**Act, then tell (rule 5).** Nothing in the pipeline asks the owner anything but the one question of a slice held
as `owner`. The old "Try again" on a failed slice (`slice.retry`) and the question's own button do the same thing:
`Pipeline.retry`, which carries on from where the slice is, with its tries started from nothing. Stop is
`Pipeline.stop_`.

**What an agent is asked to report: nothing.** A builder is told to simply end its reply (`workerPreamble`).
`report_done` is still accepted; only `doesNow` and each file's `why` are read from it.

**The queue** is the plan's, unchanged: slices are built side by side up to the project's limit when their lanes
do not meet, and "Build when ready" waits. A slice of the pipeline counts as being built while Relay is at work on
it, also when no agent is (its tests run, it is merged, it waits for the baseline), and not while it is held for
the owner or stopped (`Activity.core`, from `Pipeline.atWork`).

Not built yet: knowledge kept up as a step after the merge (decision 7).

**Proved with real agents.** `scripts/live-core.mjs` runs all of this with real agents on a frozen copy of a real
project, through the app's own engine bundle started outside the app (`scripts/live-core-engine.cjs`), in a
throwaway Relay home: the baseline for real, then slices built to Merged in six scenarios (the straight path with
two slices side by side, a folder changed by another tool, the engine killed mid-build, a slice that adds a
dependency, a project in the old state with staged `.relay/` leftovers, a clash with an outside change). What it
says is measured from git and the store, never taken from an agent: one commit per slice with its title, the
tests passing on a fresh clone of main, the folder clean, the slice's list reading Building → Testing → Checking
→ Merged, Lead never woken. It spends allowance, so it is not part of `npm test`. What the first runs found is
in [the plan](plans/relay-core.md#proved-with-a-real-agent-2026-11-2930).

## When something fails

The rule is that the owner should never have to work out why something failed or what to do about it.

**An agent tries first.** When the tests fail on work about to be merged, Relay does not go straight to the
owner. For a slice, its builder is given the test command and the end of the output, told the cause may be the
code or the folder itself, and asked to fix it (`Runtime.repair`). The tests are run again. For a whole
milestone the same is done in the milestone's worktree. This is tried twice (`FIX_TRIES`).

**Then the owner is told what was found.** A failure carries more than its one line (`failureSchema` in the
contracts):

- `tried`: what each agent tried, in its own words, cause first;
- `output`: the end of the output of what failed (kept in `checks.tail`, or in `milestones.detail_json` for a
  milestone);
- `again`: what trying again will run, in a sentence;
- `owner`: what only the owner can do, when it is theirs to settle.

**Buttons name what they do.**

- **Try again.** For a slice, `SliceRecords.retry()` decides: if its work is approved and still in its
  worktree, it is merged again and nothing is rebuilt; otherwise it is built again.
- **Fix it with Lead** (`fixWithLead` in `src/host/plan.ts`). Opens a chat with Lead that already has what
  failed, the folder its work is in, the output and what was tried. When that chat has finished, Relay tries
  again by itself.
- **Owner-only actions.** Four things only the owner can settle: switch the project back to the milestone's
  base branch (`switch`), commit their own uncommitted changes first (`commit`), allow the tests to run
  (`allow`), or have the slice built again because its job, chat or worktree is gone (`rebuild`).

## Restarts and health

- Work in flight when Relay quits, is updated or crashes is marked as such when the store is next opened, and is
  always carried on (the setting that turned this off was removed on 2026-11-27): chats that were working are
  continued, and a review loop is picked up from the step it saved, with the same builder and reviewers. A
  reviewer that already gave its verdict is not asked twice.
- A slice whose agent cannot be picked up again (its conversation will not resume) has failed, cut off: its job is
  stopped where it stands, its work stays in its copy, and Relay carries it on once by itself in that copy. Cut off
  a second time, it stays failed for the owner, whose Try again also carries on in the copy. Only the owner's own
  Stop makes a slice "stopped" (`SliceRecords.cutOff`, `stopBuild`).
- `health/Health.ts` reads the store for signs of trouble: work stuck in a running state, an agent silent
  mid-reply, jobs never closed, worktrees or processes left behind, warnings that keep coming back. What it
  finds is ids, counts and times only. `relay.health.watch` turns it off.
- The log holds ids, counts, states and file paths. It never holds what the owner or an agent wrote. The app's
  engine keeps its log file open (`src/app/engine/log.ts`). The stream of a reply (`session/update`) is not logged
  message by message; a view that takes over 20 ms to make is (`views.slow_build`, at most a line per view every
  ten seconds, with how many were slow and the worst).

## The host

`src/host/runtimeHost.ts` creates the engine and passes in everything that depends on VS Code or on the
project's files: where the store is, how to start each AI tool, the settings, the agents, the roadmap, and how
a plan's checks are read. `src/host/settings.ts` holds every setting's default once; a test keeps it the same
as `package.json`.

The other host files each serve one screen or job: `plan.ts` (the roadmap and everything the owner can do to a
slice or milestone), `chatPanels.ts` (opening the app's screens and wiring them to the engine), `team.ts`
(agent files), `knowledge.ts` and `knowledgeUpkeep.ts`, `subscriptions.ts` (the AI tools set up),
`projectSetup.ts` (what a project needs before Relay can build in it), `health.ts`, `viewer.ts` and
`openFile.ts` (showing files), `diffNotes.ts` (line notes sent to an agent) and `attachments.ts`.

## The app

`webview/app/index.tsx` is the one entry. The host starts it with a small piece of data that says which screen
to show, and the app checks that data against a contract before drawing anything. The main screen is the shell
in `webview/app/shell/` (the rail, the lists, a slice's page). `bridge.ts` carries requests to the host and
changes back. The app keeps no truth of its own: every screen is drawn from what the engine answers, so a
reloaded screen rebuilds itself from a query.

Every screen is built from one kit of pieces in `webview/app/kit/` (a panel, a row, a chip, a button, the page
bar and so on), styled by `kit.css`, which is sent out as part of `app.css`. A test fails the build when a screen
styles a piece of its own. The rules, and a gallery of every piece, are in
[how Relay should look and feel](look-and-feel.md).

### One rule for each fact

Every fact a screen shows is decided in one place, and every screen reads it from there. A screen never works a
status out for itself: two screens that each had their own rule are how the same thing came to be shown two ways.
A new status, or a new reason for something to wait on the owner, is a change to the one rule, never a rule
added to a screen.

| The fact | Decided in | Read by |
|---|---|---|
| What needs the owner: only decisions. A slice that failed, whose plan is theirs to agree, that waits for their review or a merge only they can start, or that its check and its builder could not settle (`settle`: let Lead re-plan it, or stop it); a milestone to review or merge; a commit to make first; the one-time offer to set up the project's tests (`set_up_tests`); what an agent asks. Never work to add (everything comes in as a slice), and never a done slice, opened or not (its dot is on Home's Done row) | `needsOf` in `src/shared/needs.ts` | Home's "Needs you", the rail counts, the chat and agent lists, milestone cards, the VS Code status bar |
| Where a slice is, and whether it waits on the owner | `slicePhase` and `sliceWaits` in `src/shared/needs.ts` | Home, the Roadmap, the slice page |
| A slice's word, colour and mark | `standingOf` and `markOf` in `webview/app/shell/model.ts`, on top of the two above | Every row and page that shows a slice |
| How far a milestone is, and how it stands | `milestoneProgress` and `milestoneStanding` in `src/shared/needs.ts` | The Roadmap, the milestone page, and the host when it builds the plan |
| How a chat stands | `chatStanding` in `src/shared/needs.ts`, from the engine's reading of the chat | The chat list and the top of the chat |
| Who in a chat asks the owner something | The engine's list of what agents ask (`buildDashboard`) | The strip above the message box, Home |
| How one go at a task stands | `nodeSays` in `src/runtime/board/says.ts` | The job's graph and its line in the chat |
| How a build, check and review stands | `LOOP_SAYS` in `webview/app/next/status.tsx` | Its card and the chat's outline |
| Whether the product is running, starting or stopping, and which target | `useRunning` and `nowOf` in `webview/app/next/RunControl.tsx`, from the engine's one record per project | Every button that starts or stops it: Home's Run, and the review box of a slice and of a milestone (`runToReview`: every box that asks for approval offers a way to look first) |
| How a usage limit stands (reached; nearly used up from 75%, shown red from 90%) | `limitStanding` and `limitTone` in `src/shared/limits.ts` | Every bar, mark and count on Subscriptions |
| Whether a test run counts as a verdict (passed, failed) or never started | `couldNotStart` in `src/runtime/checks/Checks.ts` | The check's record, the review's verdict, adding work, the job's graph |
| How adding a slice's work stands: waiting its turn, being added, or why it was not | The run's `landing`, set by `Runtime.land` (`waiting` at once; one go per job) | The slice's record (`SliceRecords`) |
| What a copy still holds that is not in the project (never `.relay/`; with its branch already merged, only what was left after) | `unmerged` in `src/runtime/worktrees/Worktrees.ts` | Removing a copy, Library › Git's leftovers, bringing in a job copy left by an older version (`bringInJobCopies`) |
| `.relay/`: where it lives, who writes and commits it | `keepRelay` and `relayOut` in `src/runtime/worktrees/Worktrees.ts` | Every write of a plan, knowledge, receipt or agent file; a job's commit and merge; making a copy |
| Which chats are at work, for Home | `chatsAtWork` in `src/shared/needs.ts` (a slice's own chat is shown as its slice) | Home's Active |
| What happened to a slice, in order, under which step and try, and who did it | `activityOf` in `src/runtime/board/activity.ts`, from the engine's records (the slice's events, its jobs' tasks, goes, reviews and what each check found, test runs, evidence and `file_changes`); a check's step is headed with its size ("Check: Small", "Check: Normal · round 2") | The slice's Activity tab |
| Which slices and agents changed a file, when and why | `fileHistory` in `src/runtime/board/activity.ts`, from `file_changes` | The file viewer's History tab |
| What a slice's agent at work is doing this minute | `liveStep` in `src/runtime/board/activity.ts`, given on the slice's record as `live` | `sliceProgress` (below) |
| How a slice at work is going: its stage (its builder fixing the check's findings is still the check, fixing failing tests still the tests), what is being done in it, and when its build began; no "usually takes" | `sliceProgress` in `src/runtime/board/progress.ts`, given on the slice's record as `progress`; said by `progressOf` in `webview/app/shell/model.ts` (the stage in `standingOf`'s word, the elapsed time) | Home's Working rows ("Check · Coder: fixing 2 findings · 4 min"), the Board's cards (what is being done) |
| A done slice as the owner is shown it: what it does now (its builder's `doesNow`, kept on the record), its proof in a line, where it is ("Live in your running product" while the product runs from the project, else "In your project"), whether the owner has opened it since, and the backup of their data taken just before it was added | `Runtime.delivered`; the proof by `proofOf` in `src/runtime/board/delivered.ts` (covering tests, the run on the final code, the checks as ruled, who checked it and what was fixed); opened by `SliceRecords.seen`, in `delivered_seen`, when its page is opened. Given on the plan's slice as `delivered` | Home's Done rows (the sentence, the dot), the done card on its Overview, Revert's data question |
| How slices are linked: the done slice one follows (Request changes) or reverts (Revert), and those that follow or revert it | `linksOf` in `webview/app/shell/model.ts`, from the plans' `follows:` and `reverts:` (on the plan's slice as `follows` and `reverts`) | A quiet link each on the line under both slices' page bar ("Follows 01 · …", "Followed by 04 · …", "Reverted by 05 · …"); a done slice with a revert has no Revert |
| What a Revert does in its copy | `Runtime.revertIfAsked`, as the copy is made (`RunFolders`' `prepared`): `revertIn` in `src/runtime/git/revert.ts`, `git revert --no-commit` of the commit recorded when the slice was added, with `-m 1` for a merge; a clash is left marked for its builder. The owner's data goes back (`restore-data:`) in `Runtime.sliceEnded`, once, when the revert is in | The revert slice's build ("Revert <title>", its one check that the project's tests pass) |
| Who changed a file of a slice and why | `FileChanges.reasons` in `src/runtime/slices/FileChanges.ts` | The slice's one commit, its Changes tab |
| How big a check a slice gets (small, normal, ui, risky) | `riskOf` in `src/runtime/review/risk.ts`, before the build from its lanes and after it from the change (the higher counts); a slice not built yet is sized from its lanes by `Runtime.plannedCheck`, and the plan gives each slice one `checkSize` | The review loop (who checks it), the slice's record (`tier`), the `CheckBadge` on the Board's cards, the Roadmap's boxes and the slice's page |
| Whether a check says the project's whole suite passes ("The project's tests pass", id `suite-green`), and so is proved by Relay's own passing run, not by one covering test | `isWholeSuite` in `src/runtime/review/ReviewLoop.ts`, applied by `ReviewLoop.proven` | The builder's task (it names no covering test for it), the check's ruling, the slice's Evidence and its proof line |
| Where each point a check raised stands (open, fixed, disputed, dropped) | `ReviewLoop` (`answered`, `raised`), in `review_findings`; `loopVerdict` counts a reviewer whose musts are all settled as approving | The loop, the receipt, the slice's failure (`sides`), its Activity |
| When the full test run is timed (idle, at most once a day, again after a milestone is done), and whether it is over its budget | `FullRuns` in `src/runtime/checks/FullRuns.ts`, in `test_runs`; the command is `full-check-command:` in the rules (`resolveFullCheck`), else the check command | Settings › Tests; over budget, the one Side Request it files |
| Whether a project is offered, once, to have its tests set up | `offerTests` on the plan (no test command found, or on the new core a baseline of "installs and has no tests"; not yet answered), a need of its own in `needsOf` | Home's Actions required |
| Which idle chats are closed to free their AI tools' memory: a helper whose job is over; a chat idle for 30 minutes; past the 5 most recently used, the rest. Never one with a reply running, a message waiting or a question open, one in charge of an open job, or a helper on its task | `idleToClose` in `src/runtime/sessions/idle.ts`; who is spared by `SessionManager.trimIdle` and `Runtime.trimIdle` | The app's engine, every minute. A closed chat keeps its history; a message or mail starts it again |
| When usage and models are read without being asked: on the timers (5 and 15 minutes) only by the project that reads for all, while the window shows or an agent works, and at once on coming back to the window when over 15 minutes old; after a reply, once no reply has ended for 30 s and nothing works; at once when a reply is cut off by a limit | The timers: `watchReadings` in `src/app/engine/readings.ts` (the main process says whether the window shows, `tellAttended`). After a reply and on a cut-off: `Runtime.readUsageWhenQuiet` and `onUsageLimit`. How often a tool is really asked: `UsageService.refresh` (once a minute; on the timer not within 5 minutes of the tool saying its own figures, unless its full reading is 15 minutes old) | The app's engine; routing and Subscriptions read `UsageService.list` |
| Whether an exchange of a chat is drawn again: only when it was made from other items or revisions (`Exchange.sig`, written by `exchangesOf`), its agent or folder changed, or (only where it shows them) its helpers, builds or slice cards changed. Never because another reply grew | `sameExchange` in `webview/app/chat/Exchange.tsx`; the chat hands each exchange actions that always do the latest thing (`exchangeActions` in `ChatView.tsx`) | `ExchangeView` (the app's chat) |
| Who helps in a chat, as the chat holds it: read in one go, one change of state, and none when it says what it said; the job only for a chat in a tab of its own | `readHelping` and `keptHelping` in `webview/app/chat/model.ts` | `ChatView` |
| The time now, for what prints "4 min ago" on Relay's own pages: one clock, read again every 20 seconds, handed to the pages that print a time. The window itself reads no clock, so a tick draws those pages only | `ClockProvider` and `useClock` in `webview/app/ui.tsx` (a page given a `now` uses that one: a test, a mock-up) | Home, the slice and milestone pages, the chat list, Product, Git, Subscriptions, a slice's card in a chat |
| What an open chat reads as a reply streams: only the items written at or since its newest one (`afterUpdatedAt`), put onto what it holds, where an item, a turn or the session that did not change stays the same object. The whole chat when it is opened, and again whenever what it holds does not add up to the engine's count of items and sum of revisions (`total`): every write of an item raises one of the two | The engine: `session.transcript` (`JournalStore.listItemsSince`, `itemTotals`). The window: `mergeTranscript` in `webview/app/chat/transcript.ts` | `ChatView` |
| What the app's chat is sent of a step (a tool call): its title, kind, state, where, and the few words of its input a line is drawn from; never what the tool was given in full or gave back | `slimItem` in `src/shared/slim.ts`, asked for with `slim` on `session.transcript` | `ChatView` inside Relay's window (a chat in a tab of its own reads steps whole) |
| When the owner's message is in the chat, and when it is sent: written at once (the turn `queued`, the chat `starting`) whether or not its agent is running; sent the moment the agent is live and set up (its model chosen), in the order written. A new chat with a first message is made the same way (`session.start`). A chat that failed or was cut off is the owner's to resume: a message to it is refused | `SessionManager.sendWhenLive` and `openWith` (`record` writes, `wake` starts, `sendWaiting` sends); `startRunner` sends what waited when it is live | `session.send` and `session.start`; the chat shows the message as "Waiting to send", and no "queued message is waiting" while it starts (`chatStatus.held`) |
| A start that fails while a message waits for it: tried once more by Relay first (not a sign-in, not a conversation still in use); then said on the waiting turn, with how often it was tried and why (`unsent`, `tried` on the notice), and the message is kept. Put away once the message has gone | `SessionManager.startRunner` (the notice), `sendWaiting` (put away); the words by `noticeSaid` in `webview/app/chat/Exchange.tsx` | The line under the waiting message; the message box's Resume starts the agent again and the message goes |
| The chat to show for a slice ("Open its work"): the chat of whoever is in the middle of a reply for its job (the builder while it builds or fixes, a reviewer while it is checked, else the agent in charge); else the one that last wrote something the owner can see; else none, and then there is no button. Relay runs a slice's build itself, so the agent in charge's chat is offered only once it holds something | `workChat` in `src/runtime/board/workChat.ts`, given on the slice's record as `workChat` | The slice's page: its bar, and its "Waiting on you" box |
| Whether a chat holds anything the owner can see: a message, a reply, a step, changed files or a question that was asked. Never a notice alone, a hidden item, or a permission Relay settled by itself | `JournalStore.lastShown`; said on each chat of `sessions.list` as `shows` | The Chats list (`chatRows`: a chat with nothing to show is not listed), `workChat` |
| What becomes of an AI tool's permission request: one of Relay's own tools (however the AI tool names it: "relay: roadmap_status", "mcp__relay__roadmap_status", "Run mcp_relay_roadmap_status") is allowed at every level, for the rest of the chat where that is offered, and is never a question for the owner; otherwise Read only is refused what changes files and allowed the rest this once, Auto is allowed, Asks is a card | `decide` and `relayTool` in `src/runtime/sessions/access.ts`, applied where requests arrive (`SessionManager.sinkFor`) | Every chat, on every AI tool |
| A milestone's short tag ("M5"; "Side" for Side Requests, never numbered): given once, the first time the milestone is seen, as the next number after every number ever given in the project (a project seen for the first time is numbered in its roadmap's order), and kept. Never changed or given again when milestones are reordered, added or removed. An id that is already a short tag ("M1") is the tag, and its number is taken | `MilestoneTags` in `src/runtime/slices/MilestoneTags.ts` (table `milestone_tags`); the plan gives each milestone its `tag`, read by `tagOf` in `webview/app/shell/model.ts` | Home, the Board, the Roadmap, a slice's row and a file's History |
| Which milestones the Roadmap draws as one line: a finished one (`milestoneDone`) the owner has not unfolded, and one with no slices yet. What is unfolded is the window's own memory, by project, for the session | `mapLayout` in `webview/app/shell/Roadmap.tsx` (the kind of each band); the shell keeps what is unfolded (`UNFOLDED` in `Shell.tsx`) | The Roadmap's canvas |
| Where the Roadmap opens: at 100% on the milestone under way (the first with slices not all in; else the next to plan; else the last), what is above it in view when both fit | `openedOn` and `readingAt` in `webview/app/shell/Roadmap.tsx` | The Roadmap as it opens, and "Milestone" beside the zoom |
| Whether Relay's new core is on for a project, and its main branch | `NewCore.on` and `NewCore.mainOf` in `src/runtime/core/NewCore.ts` (`project_state`, key `newCore:<folder>`); first said by `decideDefault` | Everything below; Settings › General ("Relay's new core"); the plan's `core` |
| Whether a chat may change files in the project folder (new core: never) | `NewCore.looksOnly`; what is put back after a reply by `watchFolder` in `src/runtime/core/seal.ts` | `SessionManager` (the chat's access level, the check after each reply), the AI tool's own mode, Relay's tools (`readOnly`) |
| How a slice's work reaches the project folder (new core): the folder put right, outside changes committed, the merge worked out and tested in a merge copy, the folder moved forward in one step | `mergeSlice` in `src/runtime/core/merge.ts`; who is asked when it does not go through, `Runtime.landCore` | `Runtime.land` (the run's `landing`, as before) |
| What was changed in the project folder outside Relay, and what Relay did about it | `tidyFolder` in `src/runtime/core/merge.ts` (`commitOutside`, `putRight`, `unstageRelay` in `core/folder.ts`), recorded in `git_actions` | The plan's `core.outside` (the Project page's quiet line), Library › Git |
| Whether a project's git hooks run for Relay's own commits (new core: never) | `hookless` in `src/runtime/core/folder.ts`; `Worktrees.hookless` for a build copy | Every commit, merge and checkout Relay makes in the project and its copies |
| Whether `.relay/` entries left in a project's index are Relay's leftovers (the commit checked out no longer holds `.relay/`) | `unstageRelay` in `src/runtime/core/folder.ts` | The app's engine at every start (`NewCore.unstageLeftovers`), the merge's step a |
| Whether a `.relay/` folder found in a project may be taken off the disk (every file in it is in the records, the same or older) | `removeLeftoverRecords` in `src/app/engine/records.ts` | The records' move, at every start |
| A project's recipe (new core): how it is installed and tested in a copy, what a copy is given, its ports and data | `recipeFromManifests` in `src/runtime/core/recipe.ts`, else an agent's, confirmed by Relay's own run (`NewCore.runBaseline`); kept on the baseline's record | Every copy (`NewCore.prepare`), every test run (`NewCore.testCommand` in `Checks.run`), the merge copy |
| Whether a project is proven buildable (new core): its one baseline record | `NewCore.runBaseline`, in `baselines`; when it is run again by `NewCore.due` (`recipeInputs`) | `NewCore.holds`, the plan's `core.baseline` |
| Why a slice does not start for want of a baseline, and the project-level need that says so once (`set-up`) | `NewCore.holds` and `NewCore.view` (`core.need`); the slice let through to put it right by `NewCore.exempt` | `SliceRuns.start` (the engine's refusal), the plan's `buildOne`, the Project page's note (to be wired) |
| Where a slice of the new core is: one of six states, read from its event list | `stateOf` in `src/runtime/core/sliceLog.ts` (table `slice_log`); the old `state` column by `shownAs` | The slice's view (`core.state`), `SliceRecords.where`, every screen through the record |
| What holds a slice of the new core where it is, and what Relay will do or needs | `heldOf` in `src/runtime/core/sliceLog.ts` | The slice's view (`core.held`, its `detail` and `progress`), the Board's Failed column (held as `owner`), Needs you (the one question) |
| A slice's tries (new core): times nothing was changed, failed test runs, the round of its check, re-plans | `triesOf`, with `LIMITS`, in `src/runtime/core/sliceLog.ts` | The pipeline's moves (`afterNoChange`, `afterTestsFailed`, `afterChanges`, `nextAsk`, `noVerdictIs`), the slice's view |
| A slice's proof line, its times and its one-line progress (new core) | `proofOf`, `timesOf`, `progressOf` in `src/runtime/core/sliceLog.ts` | The slice's view (`core.proof`, `core.times`, `core.line`) |
| A slice's Activity (new core) | `activityOfLog` in `src/runtime/core/sliceLog.ts`, from the event list alone | `slice.activity` (`Runtime.coreActivity`) |
| What moves a slice of the new core, and when | `Pipeline.advance` in `src/runtime/core/pipeline.ts` | The engine's start, every change to the slice's job, a one-minute safety net |
| How an agent's step in the pipeline ends: a builder's reply ending, a reviewer's one verdict | `CoreStep` and `coreTurnEnded` / `giveVerdict` in `src/runtime/orchestration/Orchestrator.ts`; the `verdict` tool | The pipeline (`watch`), `workerPreamble` |
| Whether a failed test run is the recipe's fault and not a slice's (new core) | `Pipeline.recipeAtFault`: the baseline on main's current commit | Testing, and the merge's failing tests |
| Who checks a change of a given size | `reviewersFor` in `src/runtime/review/verdict.ts` | The review loop and the pipeline |
| Whether a milestone may be released (every slice merged) | `milestoneAllMerged` in `src/runtime/core/sliceLog.ts` | Stage 5's release (not built yet) |
| A copy's dependency key, whether its packages are kept, and what is installed in a copy | `InstallCache` in `src/runtime/core/installCache.ts` (`keyOf`, `has`, `installedIn`) | `NewCore.prepare` and `ensureInstalled` (every copy; before every test run of a slice) |
| How a folder is copied: clone, hard links, or bytes | `cloneTree` in `src/runtime/core/clone.ts` | The install cache, a copy's data (`furnish`: never hard links) |
| How long a copy took to be ready, by step | `NewCore.prepare` (`readiness`), said by `copyLine` | The slice's event list (`copy`), the log (`copy.ready`, `copy.slow` over 5 s) |
| Whether a project has a spare copy, and when it is made, taken and removed | `NewCore.spare`, `takeSpare`, `removeSpare` | `Worktrees.create` (a job's copy), after each merge and baseline |
| Whether a merge's own passing tests stand as the baseline for main's new commit | `NewCore.adoptMerge` (the same install and test commands) | `NewCore.merge` |
| Which new files are never committed as an outside change | `leftOut` in `src/runtime/core/folder.ts`, applied by `commitOutside` | The merge's step a (`tidyFolder`), recorded as `outside_left` |
| A copy's own ports | `portsFor` in `src/runtime/core/recipe.ts`, given by `NewCore.envFor` | Everything Relay runs in a copy (`Checks.run`, the installs), the copy's env files (`furnish`) |
| How hard a check's agents think | `effortFor` in `src/runtime/review/risk.ts`, applied by `routeFor` while `review.effortFollowsSize` is on and the owner has not chosen the agent's model | Every reviewer's chat |

What needs the owner is one list. `needsOf(plan, dashboard)` gives each slice that waits on them (it failed, its
plan is theirs to agree, it waits for their review, or its own job asks them something), each milestone that
waits on them, and what agents ask that belongs to no slice. Work reaches the project only as a slice: there is
nothing in a job's copy for the owner to add or throw away (a copy left by an older version is made a slice
in Side Requests when Relay starts, `bringInJobCopies`). Each thing is in it once. Facts the rules lean on
are fields the engine sets (`mergeWaits` on a slice, `failure.owner` on a milestone), never the wording of a
line of text.

Tests hold this. Home as it is drawn must equal the list thing for thing. An agent the engine shows as waiting,
in a chat that is not done, must be in the engine's list of what agents ask. The app also writes to the error
log if what it draws ever differs from the list.

## Build, test and release

All commands are `npm` scripts in `package.json`.

| Command | What it does |
| --- | --- |
| `npm run compile` | Clears `dist/` and builds the three bundles with webpack. |
| `npm run watch` | Rebuilds as files change. |
| `npm run lint` | ESLint over `src` and `webview/app`, with no warnings allowed. |
| `npm run test:runtime` | Compiles the tests, then runs the engine's, the contracts' and the app's tests in plain Node. |
| `npm test` | The full check. Its `pretest` step compiles the tests, builds, and lints. Then it runs the plain Node tests and a small suite inside VS Code. |
| `npm run test:soak` | A long run of the soak test: builds cut off by restarts at awkward moments, then checked for anything stuck, doubled or lost. |
| `npm run inspect` | A read-only summary of a workspace's store: ids, states and counts, never content. |
| `npm run package` | A production build. |
| `npm run release` | Runs `scripts/release.mjs`. |

`scripts/runtime-test.mjs` runs the plain Node tests with mocha. They need a Node that has `node:sqlite`. It
uses the Node on the path when that has it, else the one named in `RELAY_TEST_NODE`, else VS Code's own binary
run as Node.

`scripts/dev-window.sh [--reset] [folder]` opens Relay from source in a separate VS Code instance with its own
user data. It points Relay at `~/.relay-dev`, which starts as a copy of `~/.relay`, so trying a change never
touches the agents, workflows and knowledge the installed Relay uses. After `npm run compile`, reload only that
window.

`scripts/release.mjs` does a release in one go. It stops unless it is on `main` with nothing uncommitted and
nothing new on the remote. It then runs the type check, lint and `npm test`; raises the version (patch unless
`minor` or `major` is given); builds the `.vsix` package; commits, tags and pushes; publishes a GitHub release
with the package attached; and installs it into VS Code unless `--no-install` is given.
