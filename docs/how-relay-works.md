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
  migration is never edited; a change to the schema is a new entry with a higher number. Versions are applied in the
  order of their numbers, so a gap is fine (36 to 39 and 41 to 59 were left for work under way on other branches; the
  plan's tables are 60). A database written by a newer Relay is left untouched and reported.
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
| `sessions/SessionManager.ts` | Opens chats on AI tools, runs their turns one at a time, passes questions and answers (an agent's own questions are answered together), and starts an agent fresh in its chat. `sessions/access.ts` holds the three access levels. |
| `sessions/ProjectChats.ts` | The project's own chat with the agent in charge (which chat it is), and Relay's notes in it. `sessions/history.ts` is what an agent reads back of its own chat. |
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
| `knowledge/Upkeep.ts` | Keeps knowledge up to date by itself: after a slice is merged, the topics that cover what it changed are checked and corrected. See "Knowledge keeps itself up to date". |
| `release/Releases.ts`, `release/recipe.ts`, `release/notes.ts` | Release, the last step: how a project is released (its recipe, found or asked once, with a dry run), a milestone's release prepared when its last slice is merged, and running it. See "Release". |
| `release/PullRequests.ts` | Pull-request mode: a slice's work pushed and put up with `gh` in place of being merged, then watched. |
| `plan/PlanRows.ts` | A project's plan as rows of the store, once it was moved there: the only code that reads or writes the `plan_*` tables. What the rows mean is the host's `src/plan/PlanStore.ts`. See "The plan in Relay's store". |
| `core/update.ts` | Bringing the project folder up to date from the remote when a slice's pull request was merged there. |
| `usage/UsageService.ts`, `usage/stopped.ts` | Reading each AI tool's usage limits; and which limits have stopped work (`stoppedByLimit`). |
| `workflows/Workflows.ts` | What is left of workflows: nothing the owner can reach starts one (the slice pipeline is the only workflow). Kept for the spec sign-off tool and for a workflow that was under way when Relay was updated. |

### How agents talk to the engine

Agents reach the engine through tools. Each chat's AI tool starts the small program `dist/mcp/server.js`, which
passes tool calls to `mcp/ToolServer.ts` in the engine, on the local machine only, behind a secret made fresh at
each start. The tools are listed in `orchestration/tools.ts`. The ones that matter for slices are
`review_loop_start` (build, test and review a change), `report_done` (a worker's report, with a verdict when it
is a review), `task_done` (tick a task of the plan), `evidence_record` (show something for one check; the old path
only: a builder on the new core is not offered it, `OLD_CORE_TOOLS`) and
`ask_user` (a question for the owner; several asked before the turn ends are answered together) and `chat_history`
(an agent reads back earlier messages of its own chat: by words, or the latest before it was started fresh).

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
| `roadmap_status`, `roadmap_item` | Reads the whole roadmap; reads one slice or milestone in full (its plan, where it stands and why, what failed, the folder its work is in, its history). Both are written from the plan the screens are drawn from (`planStatusText` and `sliceStands` in `src/shared/planStatus.ts`), so they say of every slice what the Board says: its one status line, what is done (merged), and under "Can start now" only planned slices whose needs are merged. |
| `milestone_save`, `slice_save` | Adds or changes a milestone or a slice: title, purpose, status, plan, what it needs first, the files it changes, its place. Written by `roadmap/RoadmapEdit.ts`, committed, and on the Roadmap at once. Nothing is agreed first: a plan with its checks written is ready to build. |
| `milestone_remove`, `slice_remove` | Deletes one, on the owner's click: a card in the agent's chat ("Delete", "Keep"), never the app's dialog (see "What an agent asks of the owner" below). One being worked on is refused at once, with the reason, by the same rule the delete itself asks again at the click (`deleteSliceProblem`, `deleteMilestoneProblem` in `PlanService`). |
| `slice_build`, `try_again` | Starts a build; tries a failed slice or milestone again. The same refusals as the buttons (another slice needed first, too many builds). |
| `slice_mark` | Says by hand that a slice is done (it failed, but its work is in) or not done (it is done, but does not work), with a reason. See below. |
| `product_run`, `tests_run` | Starts, stops and reads the running product (the one running state every Run button shows); runs the project's tests on a slice's work, on a milestone's combined work, or on the project as it is. Commands the owner has not allowed Relay to run yet (the first time, and when they change) are a card in the chat ("Allow and start it"); the click allows them as shown and runs it. Relay keeps the last five pairs allowed, so a recipe put back runs again without asking. |
| `show_file` | Opens a file in the middle of Relay's own window, never in a VS Code tab (a mock-up, a page, a picture), so an agent never asks the owner to run a command to see it. A web page is shown live in a sealed frame, fetched from `src/host/pageServer.ts`: a server on the loopback address only, each page behind a secret path, because Relay's window may run no script but its own and a page put into it as text would be held to that. |
| `git_status`, `knowledge_status`, `relay_health` | Read what the Git screen, the Knowledge screen and "Relay noticed about itself" show. `knowledge_status` can also have a topic brought up to date. |

The agent in charge (the team's default agent, Lead), in a chat of its own, is also given tools no other agent
has (`leads` in the engine's tool context; the tools note `LEAD_TOOLS_NOTE` is said to it alone, and names exactly
them). **Lead manages the project it runs in fully**: every action the owner can take in Relay is in one table,
`OWNER_ACTIONS` (`src/runtime/orchestration/ownerActions.ts`: `HOST_ACTIONS`, `RUNTIME_ACTIONS`, `APP_ACTIONS`), each
with the Lead tool that does it, the card of a tool the owner clicks, or why it is the owner's alone. A test reads every
request the window can send (`hostRequests`, `runtimeRequests`, and the preload's messages) and fails on one the table
does not name, so a new button cannot leave Lead behind. The owner's alone: signing in to an AI tool or adding one, the
AI tools' commands (where keys are kept), the owner's own answers to questions and their waiting message, checking a
folder they just picked, adding a project, restarting Relay. Each tool refuses with a plain reason when it cannot act,
acts through the path its button takes (the screens' own hosts, `leadPartsOf` in `src/plan/leadActions.ts`, and the
window's handlers), and says what changed in ONE line in the chat (`changeSaid` in `src/shared/relayChanged.ts`, a
`relay_changed` notice):

| Tool | What it does |
|---|---|
| `run_recipe_save` | Changes how the product runs (`run.json` in Relay's records): checked first (the files it names are there, then for Docker Compose `docker compose config -q` with the command's own `-f`, `-p` and `--env-file`), then saved with the previous one kept as `run.previous.json` (`ProductRuns.saveRecipe`). With `prove`, the product is stopped with the commands that started it and started with the new ones through the Run path; a start that fails puts the previous recipe back (`putBackRecipe`) and starts that. Its `refresh` (what is done to the running product after a merge) is checked too: a command's files are in the project, a service restarted is one of the product's Docker Compose services. |
| `build_recipe_save` | Changes how the project is built and tested in copies (the new core's recipe): the baseline is run at once with it alone, and waited for (`NewCore.saveRecipe`). Passed, it is kept (`source: set`, tried first by later baselines); failed, the baseline's record is put back and the answer says what failed. A `check-command:` in the project's rules still names the test command (`ruled`). Refused while the new core is off. |
| `slice_stop`, `slice_revert` | The Board's Stop (a slice in the queue is taken out of it) and a merged slice's Revert, as the buttons do (`PlanService.stopSlice`, `revertDone`). |
| `project_setting_set` | Any setting the Settings pages set, by its key, from the settings' own schema (`DEFAULTS`, with `SETTING_LIMITS` for ranges and words and `SETTING_LABELS` for the line), the app's own (theme, start at log-in, notifications), Relay's new core (refused while a slice is between Building and Merged, `sliceInFlight`), and an agent's access for this project (an agent has no model or fallbacks of its own: the model tiers' pools, `modelTiers.fast`, `.standard` and `.deep`, and each tier's effort, are set here instead). Each value checked; pull requests refused while they cannot be opened. The AI tools' commands are never reached. |
| `slice_move` | A slice that was never built, moved to another milestone (saved there, taken out of the first without asking again: `PlanService.deleteSlice` with `asked`). Reordering, dependencies and renaming are `slice_save` and `milestone_save` (`after`, `depends`, `title`). |
| `agent_read`, `agent_save` | The Agents page: every agent, or one in full; make one (this project's, or every project's), change any of its fields (instructions, model tier, effort, access, hand-offs, knowledge, tries, default), or this project's changes over a shared one; rename one (never a built-in). Through `teamHost`, so the page shows it at once. |
| `topic_save`, `topic_write`, `topic_merge`, `topic_split` | The Knowledge page: make a topic or change it (its name, what it covers, the files it points at, who gets it, how often it is confirmed, its least effort and reviewers: `saveTopicSettings`); write one of its files; merge one into another (its files and notes move, what it covered is added, the emptied one goes to the bin); split files out into a new one. |
| `house_rules` | Reads this project's or every project's house rules, or writes them with a one-line note that is the line in the chat. |
| `release_recipe_save` | How the project is released, as Settings › Approvals and Relay's note settle it (what Relay found, a tag, a command, or not released), saved with its dry run. |
| `chat_manage` | The project's other chats, as the chat's own controls: list, read, stop, steer, tell, start fresh, move to another AI tool or model, a picker option, rename, done or reopen, close, resume, continue, keep its changes, stop a job. Never Lead's own chat; never the owner's answers. |
| `ai_tools` | Subscriptions: list, update a version (moved only if it starts), read models, read usage, carry on the chats a usage limit stopped. |
| `project_setup`, `git_tidy` | What is left to set up and Relay's notes in the project's chat (fix, press a button, not now, hide; what the window asks in a dialog is given as `value`); forget an allowance. Git: remove a copy that holds nothing unadded. |
| `backup_restore`, `release_go`, `agent_remove`, `agent_reset`, `topic_remove`, `failure_settle`, `project_remove`, `command_run`, and `chat_manage`'s, `ai_tools`' and `git_tidy`'s deletes | Put the question to the owner as a card and return at once: restore, release, remove agents (one card for several: "Remove the agents TikTok, Instagram from tiktok?"; Lead, Coder and Reviewer are never removed, a built-in is reset not removed), put a built-in back to the file Relay ships, delete topics, settle the owner's part of a failure, take the project out of Relay, run a one-off operational shell command (such as data cleanup, Docker maintenance or a repair script — never for code changes, which still go through slices; shows the plain-English summary and exact command and returns the output to Lead once the owner clicks "Run it"), delete chats or undo a chat's file changes, remove an AI tool, drop put-aside changes, throw away a copy with unadded work, commit the owner's uncommitted changes. Only the owner's click acts (`OwnerCard` in `leadActions.ts`; the restore and release ones in `agentTools.ts`), through the path its button takes and never with a second dialog; what came of it is said in the chat and told to Lead as a message. |

**What an agent asks of the owner is a card, never a dialog.** Every confirmation an agent's action needs (a delete,
a restore, a release, letting Relay run the product's commands) is a card in the agent's chat (`OwnerCard`, put up by
`card` in `src/plan/leadActions.ts`; `runCard` in `agentTools.ts` for the run's commands). It is kept in the store, so
it waits with no window connected, through a reload and a restart, and shows in Needs you until the owner clicks. The
tool's answer says, in one line, that it is waiting for the owner's click (`cardWaits`), never that the owner said no.
The app's own dialogs (`Questions` in `src/app/engine/questions.ts`, which answers "no" at once when no window is
connected and logs `app.question_unasked`) are only for what the owner starts in the window themselves; the functions
an agent reaches take `asked` or `byAgent` and never ask. `src/plan/ownerDialogs.test.ts` lists every dialog in Relay
with the button that starts it, and fails on a new one, or on an agent's path that could reach one.

Nothing waits for the owner before a merge, so there is nothing for an agent to approve or send back: a slice that
is merged is changed by a new slice that follows it. Releasing is never an agent's: it is the owner's go.

Where a slice stands is still worked out from the facts of its job, in one place (`SliceRecords.where`). A mark
by hand is one more fact, kept on the slice with who said it and why, for the job it was said of: it holds until
the slice is built again. What an agent asked for (built, tried again, sent back, its plan changed) is in the
slice's History as "Asked for by an agent", with the agent and the chat.

## The plan on disk

A project's plan is plain files, read by the host (`src/host/plan.ts`, `src/roadmap/Roadmap.ts`), until it is moved
into Relay's store (below):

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

### The plan in Relay's store

Rule 2 of [the core's plan](plans/relay-core.md): the plan is rows in the store, and its pages are written from it
and never read back. This is so for a project that has been **moved**; any other is read from its files, exactly as
above. One function reads a plan either way, `loadWorkspaceRoadmap` (and `readSliceSpec` for one slice): everything
that shows or uses a plan calls it and gets the same shape.

- **The rows** (store migration 60, `src/runtime/store/planMigrations.ts`; read and written only by
  `PlanRows`, `src/runtime/plan/PlanRows.ts`): `plan_projects` (one row for a moved project; `moved_at` is the
  flag), `plan_milestones` (the roadmap's milestones, in order: title, status, what it is for), `plan_lists` (a
  milestone's list, by its path), `plan_slices` (the lines of a list, in order: a `slice_id` given once and kept,
  the `spec_path` every other record of a slice already uses, title, ticked, what it needs first, the files it
  changes), `plan_specs` (a slice's plan: outcome, reviewers, what it follows or reverts, its words as written, a
  revision raised when they change), `plan_checks` and `plan_tasks` (its checks and tasks, in order) and
  `plan_exports` (the fingerprint of each page as Relay last wrote it). A milestone's short tag stays in
  `milestone_tags`. Each row keeps the facts readers use and its own words as written, so a page can be written
  again without losing a word; both are written together, in one transaction.
- **The one module** is `src/plan/PlanStore.ts`: the move, a change, the pages, switching back.
- **Bringing a project over, once** (`move`). Its files are read with the files' reader (`roadmapFromFiles`); the
  rows are written; they are read back from the store and read with the store's reader (`roadmapFromStore`); the two
  readings are compared field by field (with and without the job reports), and every page put together from the
  rows must be its file, word for word. Only when nothing differs is the project switched. The files as they were
  are kept in the records, in `plan-files-before-move/`. Otherwise nothing is switched: every difference is in the
  log (`plan.move_difference`), and a note in the project's chat says "Relay could not move this project's plan into
  its store: 2 slices read differently (…). It keeps using the plan files." Asked again of a moved project, nothing
  is done.
- **When.** By itself for a project the new core is on for: when the app's engine starts, and when the new core is
  turned on (`plan.movePlan`; switched by the constant `MOVE_PLANS`). A project on the old core keeps its files.
  Turning the new core off again leaves a moved plan where it is.
- **A change** goes through `planFiles(project)` (`src/roadmap/PlanFiles.ts`): for a moved project a page's text
  is put together from the rows, changed by the same functions with the same refusals as for files, and becomes
  rows again. So every writer writes one way: an agent's `milestone_save` and `slice_save` and everything of
  Relay's own that saves a slice (`RoadmapEdit`: `saveMilestoneFiles`, `saveSliceFiles`, `ensureSideRequests`),
  a plan marked as agreed (`agreeSpec`), a slice ticked by the owner or by Relay (`tickSliceChecklistItem`), and a
  slice or a milestone deleted (`PlanService.deleteSlice`, `deleteMilestone`). A test does the same things to a
  project that keeps files and to a moved one, and they must read the same after each.
- **Pages** are written from the rows after every change (`writePages`), where they always were in the records and
  in the same layout, each under the first line `<!-- Written by Relay from its store. Changes made here are not
  read. -->`. Agents are told the plan is changed only through the tools (`slicePlanFormat`, and the planning
  prompts of a moved project). A page changed as a file all the same is written over at the next change, or within
  half a minute, and a note says so (once a day).
- **Switching back** (`back`, `plan.movePlanBack`; no button): the files kept at the move are put in place, the
  pages as they stood (with what was planned since) are kept in `plan-pages-before-switching-back/`, the rows are
  taken out, and the project is not moved again by itself.
- **A proof on real data:** `node scripts/prove-plan-move.mjs <records dir>` copies a project's records to a
  temporary folder, runs the move there against a temporary store, and prints "identical: N milestones, M slices,
  K checks" or every difference. It only reads the records it is given.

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
| (no record) | Plan | Nothing has been started. | The owner presses Build (or Lead, asked in the Project chat, starts it). Its plan is taken as it is written: nothing is agreed first. The host checks that no more than `relay.plan.buildAtOnce` builds are under way. A job is created for the plan file. |
| `building` | Build | The job exists, and its review loop is in its build step (or has not started yet). | The builder reports. |
| `checking` | Test | The loop is in its test step. | The tests finish. |
| `reviewing` | Check | The loop is in its check step, or is ruling on the checks after approval. | Every reviewer has given a verdict. |
| `merging` | Merging (the last step of its row, "Merged" once it is in) | The loop ended approved and the work is still in the slice's worktree. In a project that opens pull requests instead, its pull request is open ("Pull request open"). | The merge finishes; or its pull request is merged. |
| `done` | Done | The job's work is recorded as merged. | Nothing. |
| `failed` | Failed | The loop ended without approval, the merge was refused, the job was lost, or its pull request was closed without being merged. Always with one reason. | The owner tries again, or has it fixed. |

No state is the owner's. `awaiting` (waiting for their review before the merge) existed until 2026-11-29: a store
that still holds it is brought over by migration 33, and the slice is merged when Relay starts.

Two things are worth knowing about how this works.

**The state is derived, not set by hand.** `SliceRecords.sync()` looks at each slice that is not done and works
out its state from durable facts: its job, the latest review loop of that job and the step it saved, and how
merging went (`where()` in `SliceRecords.ts`). It runs when the store reports a change to a job, loop, test run,
task or review, every half minute, and at start. So the record is right after a restart, and it cannot drift
from what happened.

**Merging is the engine's own next step.** When `sync()` finds a slice in `merging`, it starts the merge itself,
once per approval. No screen starts it, so approved work is not left waiting for a window to be open. It cannot be turned off.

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
  itself make a check met. This is the old path's: on the new core a check stands by its reviewers' verdict
  (`reviewOf`), Relay's runs of the tests are on the slice's Steps, nothing is recorded by hand, and a slice has no
  Evidence tab (its checks are on its Overview).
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

### Merge first, review after

A slice that passes its tests and its check is merged (docs/plans/relay-core.md, rule 6). The owner reviews it from
Done: the done card on its Overview says what was asked, what it does now and its proof, with **Request changes**
(a new slice that follows it, built at once) and **Revert** (a new slice that takes it back out). There is no
approval before a merge, no plan to agree before a build, and no setting for either.

### Knowledge keeps itself up to date

After a slice is merged, `Runtime.sliceEnded` hands what the merge changed (and renamed) to `Upkeep.afterMerged`.
The host says which topics cover those files (`upkeepHost.afterJob`: paths that were only renamed are corrected with
no AI); each is checked by the quick-check agent in a chat of its own and corrected where it is out of date. The
topics are Relay's records, so nobody is asked. It starts once the merge is in and holds nothing up; one check runs
at a time in a project; one that fails is tried once more ten minutes later and then only logged. How it went is a
line of the slice's Activity, under Merged ("kept the knowledge up to date · 2 topics checked, 1 updated"), and the
topic's page says when it was last confirmed. A topic can still be checked or researched by itself from its page.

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

`Milestones.sync()` brings in a milestone branch an earlier version left, once nothing is being built into it. (Since
stage 2 a milestone is a group of slices: each slice is merged straight into the project.) The steps (`Milestones.merge`):

1. The project must have the milestone's base branch checked out. If not, it stops and says to switch back.
2. Bring the base branch into the milestone's worktree. A clash is settled by an agent there, or it stops.
3. Run the tests on the whole milestone.
4. Merge into the base branch. If the owner's uncommitted changes are in the way, it stops with "commit
   first". If only `.relay/` is in the way, Relay commits it (as it keeps it committed) and goes again.
5. Remove the milestone's worktree, and mark it done.

A milestone that is given more slices later is opened again, on a fresh branch.

## Release

Release is the last step of the same pipeline (docs/plans/relay-core.md, rule 7).

- **The recipe.** Each project has one way of being released, kept once (`Releases.recipe`): a command
  (`npm run release`, `./scripts/release.sh`), "tag and push" (the version from the project's manifest while no tag
  has it, else the latest `vX.Y.Z` tag raised by one; tagged, then the branch and the tag pushed), or "not
  released". Relay looks without asking (`findRecipe`: package.json's `release` script, a release script, a Makefile
  target, else version tags in the history) and asks once, as a note in the project's chat, when a milestone is
  finished: what it found, "Something else…", or "This project is not released". Saving it makes a **dry run**
  (`dryRun`): the command is there, the remote answers (`git ls-remote --exit-code`, 15 seconds), the tag is free;
  what cannot be proven without running it is said. Nothing is published by a dry run.
- **Ready to release.** When a milestone's last slice is merged, `Releases.sync` prepares its release: the notes (a
  title, then a line for each slice from its "what it does now" sentence, grouped New, Changed, Fixed by its title's
  words, or one flat list when any is unsure), the version it would be, and what the recipe will run in one plain
  line. A project that is not released, or whose owner has not said how, has none. Side Requests is never released.
- **The owner's go** is the final approval: a card in "Needs you" with **Release** and **Not yet** (which keeps it
  ready on the milestone's page, and asks nothing more). With "Release by itself" on (Settings › Approvals, per
  project, off by default) Relay releases at once and says so afterwards in a note.
- **Releasing** runs the recipe in the project's folder, at what is merged. Exit 0: Released, with its version (for
  a command, the version tag it made). Otherwise an agent reads the end of the output in a chat of Relay's own
  (`diagnose`) and the card says what it found and whether it is safe to try again. What was already done is looked
  for before any second try: a tagged release does only what is left (the tag is there: only the push), and a command
  that already made its tag is not run again.

## Pull requests instead of merging

Per project, off by default (Settings › Approvals; it cannot be turned on while `gh` is missing or not signed in,
or the project has no remote: `PullRequests.cannot`). With it on, the merge step of a slice that passed its tests
and its check is `PullRequests.open`: its branch is pushed and `gh pr create` opens a pull request whose body is
what was asked, what it does now, its proof and its files with their reasons (it ends with the "Generated with
Claude Code" line only where the project's own history has it). The slice says "Pull request open" and waits on
nobody. `PullRequests.check` looks at each open one every few minutes (`gh pr view --json
state,mergedAt,mergeCommit`): closed without being merged, the slice fails with that reason, and offers "Build it
again" or "Drop the slice". Merged, the commit that holds its work was made on the remote, so **the project folder is
brought up to date from the remote and the slice's branch is not merged here a second time**
(`Runtime.landFromRemote`, `src/runtime/core/update.ts`). The slice is merged at the remote's merge commit.

- **On the new core** (`moveToRemote`): the remote's branch is fetched; the folder is put right and what was changed
  in it outside Relay is committed, by the merge's own `tidyFolder`; then main is fast-forwarded to the remote's
  commit in one step, noted first as the merge notes its own move, so a crash during it is finished at the next go
  (`finishMove`). Where the folder holds commits the remote does not (outside changes Relay committed), the two are
  brought together in a copy first and the folder moves to that.
- **Otherwise** (`pullForward`): `git pull --ff-only`, and only when nothing in the folder is uncommitted.
- **When it cannot be done** (uncommitted changes on the old core, a clash with outside changes, merged into another
  branch than the project's, the remote not reachable) the folder is left as it is, and why is said in plain words on
  the slice and in a note of Relay's in the project's chat.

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
  requests to change files, or to run a shell command that is not plainly one that only reads, are refused
  (`decide` and `readsOnly` in `sessions/access.ts`, as for any read-only agent); it is never run on an AI tool
  that cannot be held to that (`SessionManager.holdToReadOnly`). After each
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

**The merge lock and the merge queue.** One merge at a time per project (`Runtime.land`, the `landing` chain), in an
explicit queue (`mergeQueue`, `inTurn`): first come, first served, a milestone's merge in the same line. A slice
takes its place only once no agent works in its copy and its one commit message is worded (`quietCopy`,
`subjectFirst`): **a slice never holds the merge lock while an agent works.** Under the lock, merging is Relay's
code only (`Runtime.landPipeline`): bring main in, test the merged result, fast-forward. tiktok, 2026-11-30: a
slice whose merged result failed one test held the lock for 17 minutes while its builder looked into it, and the
next approved slice sat frozen behind it.

When it does not go through, for a slice of the pipeline (`Runtime.landPipeline`, `Pipeline.giveWay`):

- **Tests that fail on the merged result are run once more on the same tree** before anyone is called (a test
  event marked `merged` and `rerun`). It is a different tree from the slice's own passing run, so a failure there
  is often another heavy run on the same cores. Passing then, it is merged, with the one flaky note
  (`flakyNote`: "flaky: "test_x" failed, then passed when run again on the same files (on the merged result)").
- **Failing twice, it gives way**: the lock is given back at once (`gaveWay: 'tests'`; nothing is recorded against
  its merge), the next slice in the queue merges straight away, and the slice goes back to Building in its own
  copy (`state` with `from: 'merge'`). Relay brings main into the copy first (`Pipeline.backInCopy`,
  `Worktrees.sync`), and its builder is given the failing tests by name, as the merged result's, run twice
  (`buildBrief`). Its own tests pass again (on the copy as it now is): its check stands, and it joins the **back**
  of the queue (unless it is the only one).
- **A clash gives way the same way** (`gaveWay: 'clash'`): the lock is given back first, main is brought into its
  copy with the clash left marked (`sync` with `keep`), and its builder settles it there as a step of its own
  (`clash`). Whether it is settled is measured (`Worktrees.settled`), never taken from what it said; settled, it is
  a line in the slice's list ("it changes notes/notes.js, which work merged before it changed too: Coder settled
  the clash in its own copy"), then its tests, then the queue. Not settled: the one question.
- **Said in the list**: "merge: gave way (its merged result failed) · back to building" (a `merge` event, step
  `gave_way`, under Merged in its Activity). After `LIMITS.gaveWay` (3) goes in one go, the one question. A
  failure main shows without it is the recipe's (`recipeAtFault`), not the slice's.
- A job of the new core that is no slice of the pipeline keeps the older way (`Runtime.landCore`): its builder
  settles a clash (`settleClash`) or fixes a failure (`repair`) in its copy while the merge waits, twice.
- **A merged result that passed is not tested again** when a later go works out exactly the same result (the
  merge was held for a backup, and nothing moved meanwhile): the pass stands (`MergeInput.passed`), and only the
  backup is tried again.
- **Every run of the tests on the merged result is in the slice's list** (a `test` event marked `merged`;
  `Pipeline.mergeTested`), under Merging in its Activity ("Relay ran `npm test` on the merged result · 61
  passed"), with the failing tests read from the whole output as for the builder's runs (`failures`, and the
  report with them first). It is not one of the builder's three tries.
- **The merge says what it is doing as it does it** (`Pipeline.mergeLogged`, the one way `landCore` writes to a
  slice's list), so the slice's "Now:" line and its timeline say it while it is under way: as the merge begins,
  `merge` `behind` when main moved on since its copy started (its base, how many commits, and the slices merged
  since by their numbers and commits: `Runtime.mergedSince`); a clash as it is found (`merge` `clash` with its files
  and the slices merged since that changed them; one with `text` is a clash that could not be settled); the
  builder's go at it (`agent_started` and `agent_ended`, role `merge`, reason `clash`, step `clash#n`); `merge`
  `settled`; `merge` `testing` as the tests begin on the merged result; and when they failed, the builder's go at
  the failure (role `merge`, reason `repair`, step `repair#n`), its `agent_ended` carrying the first sentence of
  what it found (`said`). Its waits for its turn (`waiting_lock`, `waiting_slot`, `gave_way`) are worded in the
  same one place, `mergeSaid`.
- **Where the time went is in the list**: a wait for the merge lock (a `merge` event, step `waiting_lock`, with whom it waits
  after) and for a test slot (step `waiting_slot`), each written when it begins and again with its length when it ends;
  and each of the merge's own steps with how long it took (`merge_step`: tidied, combined, tested, moved). While a
  wait lasts it is the slice's line ("waiting for the tests of M2 11 to finish", "waiting to merge after M2 11"),
  once over a line of its Activity ("waited 3 min for the tests of M2 11 to finish"), and its times count it
  (`timesOf`: `waitingMerge`, `waitingTests`).

**Heavy test runs take turns on this computer** (`TestSlots`, `src/runtime/core/testSlots.ts`). Relay runs at most N
of its own test runs at once across every project the app has open: a slice's tests in its copy
(`Pipeline.testing`), the tests of a merged result, and a baseline's (`NewCore`). The others wait their turn, first
asked first served, and the waiting slice's line says what for ("waiting for the tests of M2 11 to finish", with
the project's name when the run is another project's; a baseline's step line says the same). The limit is the
app's, kept by the main process as the warm-chat limit is (`SlotQueue`; each engine asks through `EngineTestSlots`
in `src/app/engine/testSlots.ts`, and an engine that stops lets go of its own). N is the setting
`tests.runsAtOnce`; 0, the default, is decided by the computer (`runsAtOnce`: one on 12 cores or fewer, two above).
An agent's own test commands are not counted.
- **A merge copy that cannot be made ready** (an install that fails) is the recipe's fault, not the slice's: the
  slice's work is kept, and the baseline is run again.

**Outside changes are said afterwards.** Each thing the merge did in the folder is a line in Relay's record of
git (`git_actions`: `outside_changes`, `folder_put_right`, `leftovers_unstaged`, `move_finished`). The plan's
`core.outside` gives the last few outside changes. Each is said once, as a note of Relay's in the project's chat
with no buttons (`sayFolder` in `src/plan/screenRequests.ts`, worded by `outsideSaid` in `src/shared/core.ts`): "2
files were changed outside Relay and committed as b194f10: backend/app/x.py, y.py" (the first five, then "and 3
more"). So is the folder being put right (`putRightSaid`): what Relay gave up or returned, and where the files as
they were found are kept. Only what happened in the last two days is said.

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
hooks that are switched on (Relay's commits skip them: what they check belongs in the test command). While it
runs, what it is doing (`doing`: making the copy, installing, testing) is said with how long it has been at it
(`checkingSaid`), on the project's row and on every slice that waits for it.

**A copy's containers are its own.** What Relay runs in a copy (`NewCore.envFor`) and every agent started in one
(`agentEnv`) is given `COMPOSE_PROJECT_NAME`, a name worked out from the copy's path (`composeNameOf` in
`src/runtime/core/compose.ts`). It wins over a compose file's own `name:`, so nothing run in a copy reaches the
owner's containers or another copy's. That Compose project is taken down with its volumes (`containersDown`) when
a command of Relay's is ended for running too long, when a silent agent's go is ended, when the owner stops the
slice and when the copy is removed: only for a project with a compose file, only when Docker has a project of
that name. A project's own commands may name their Compose project themselves, which no setting changes (tiktok's
`make test` runs `docker compose -p tiktok-tests-<a sum of the folder>`, and leaves its database container up):
so with it goes every Compose project Docker itself says was started from inside the copy's folder
(`com.docker.compose.project.working_dir`), whatever it is called. Never one started from anywhere else.

**Relay's commits in a project are Conventional Commits** (`src/runtime/core/commitMessage.ts`): the slice's one
commit, "Changes made outside Relay", a Revert. The type is from what the slice is (`typeOf`), the subject is its
title shaped as one (`subjectOf`). The project's own commit-msg hook is asked about the message on a file of the
message alone (`fitMessage`); refused, the message is reshaped once from what the rule said; refused twice, it is
committed all the same and the slice's list says so. The hook is never run by a commit.

- **It is run** when the new core is turned on for a project (so, when a project is added), when what the recipe
  is worked out from changes (`recipeInputs`: every manifest and lockfile of the project, and the three records
  files; looked at at start, every hour, and after every merge), and at most once a day otherwise (`NewCore.due`).
- **No baseline, no builds** (`NewCore.holds`). A slice of a project with no passing baseline does not start:
  `SliceRuns.start` refuses it in the engine, and the plan holds the build with the same sentence. Why is the
  project-level need `core.need` on the plan (`kind: 'set-up'`, the text, what is missing, the output).
- **How it is said** is one set of sentences, in `src/shared/core.ts`, and no screen words its own:
  - **Settings › General, under "Relay's new core"** (`ReadyRow`, from `readySaid`): "Ready to build · checked 2h ago
    · installs and its tests pass in 23 s", "Checking it can be built…" with a spinner, or "Not ready" with what is
    missing, and the buttons "Ask Lead to fix it" and "Check again". (The baseline keeps one time for the whole run
    and no count of tests, so neither is said separately.)
  - **A note of Relay's in the project's chat** (`notReadyNote`, left by `suggested` in
    `src/plan/screenRequests.ts`), once for each thing found missing, never a card in "Needs you": "Ask Lead to fix
    it" (`host.plan.baseline`, `fix`: the slice in Side Requests "Make the project install and pass its tests in a
    fresh copy", made once, started at once, and the one slice let through while the baseline fails,
    `NewCore.exempt`), "Check again" (`run`; the note stays while the same thing is missing) and "Not now". It closes
    by itself when the baseline passes, saying how things stand.
  - **A slice the owner asked to build** is not refused and does not fail: it is queued (Build when ready), and its
    own line says "Plan · waiting until the project can be built: see Relay's note" (`waitsToBuild`, on the plan's
    slice as `line`). It starts by itself when the baseline passes (the plan drains its queue on a change to
    `baselines`).
- **Turning the new core on or off** (Settings › General) says what will happen in one plain sentence first, in the
  app's own dialog (`CORE_ON`, `CORE_OFF` in `src/app/engine/windowRequests.ts`); cancelled, nothing changes.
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
`Checks.run`), wherever it runs it. Whether a project has tests at all is asked in one place too
(`Runtime.testCommandOf`): a project whose tests only the recipe finds (tiktok's `make test`) is never asked how it
is tested, and its slices are not sized as those of a project with none.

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
progress (`progressOf`), its Activity (`activityOfLog`), its timeline by steps (`stepsOf`), how many times the step
it is in has gone round (`stepCountOf`) and where it is now in one line (`nowSaid`) are each one pure function of
the list, in that file. Its times count merging on its own, from `merge` `started` until it is merged, not as
checking.
The slice's record keeps its old `state` column in step for the screens there are today, by one map (`shownAs`):
Building → building, Testing → checking, Checking → reviewing (merging once its check is passed), Merged → done.
The slice's view carries the new facts as `core` (`sliceViewSchema`).

**Six states and no others:** Planned (no record) → Building → Testing → Checking → Merged, and Released, which
is its milestone's (`milestoneAllMerged` says when a milestone may be released: the one rule `Releases.sync` asks,
however its slices were built).
**Failed and stopped are not states.** A slice is where it is, with a note of what holds it (`Held`):

| Held as | Meaning | What happens |
| --- | --- | --- |
| `baseline` | The project's recipe does not run: its tests cannot start, they fail on main too, a copy cannot be installed | The baseline is run again; the slice carries on by itself when a run that ended after the hold passes. Nobody is asked about the slice |
| `retrying` | Something Relay tries again by itself (the folder kept changing during the merge, a backup that could not be taken while the product runs) | Tried again after a minute; after five goes at a merge, the one question. A backup is different: three goes, then merged with a loud note in its list; and with the product not running it holds nothing (`ProductRuns.backupBeforeMerge`) |
| `owner` | Relay has nothing left to try | One plain question in the slice's chat (shown in Needs you), with what Relay tried: Try again, or Stop this slice. Where its check was still not satisfied after its rounds and a re-plan, the go-ahead is "Build it again from a new plan" (the hold's `again: 'replan'`), on the question and on the slice's card alike. Today's screens show the slice as failed, with what holds it as the reason |
| `stopped` | The owner stopped it | Its work is kept in its copy; building it again carries on there |
| `usage` | Its agent ran out of usage and has nothing else set to run on | It waits where it is, not failed; the limit is the one thing in Needs you (`stoppedByLimit`); when usage is back (`Runtime.carryOnAfterLimit`, by itself when the limit starts again or on "Carry on now") the step is given again in the same chat (`Pipeline.carryOn`) |

**Every move, as built:**

| In | Relay does | Next |
| --- | --- | --- |
| Building | The build copy is made when the builder first needs it (`NewCore.prepare`); the builder (Coder) is given the task, the plan's path, its lanes and the knowledge for its files. **Its reply ending is the signal**: nothing has to be reported (`CoreStep`, `Orchestrator.coreTurnEnded`). Relay then measures the copy against where it started (`Worktrees.diff`) | Changed → Testing. Nothing changed → asked again once with a plain note ("You changed nothing: …"); again nothing → Lead re-plans, once; again nothing twice → the one question |
| Testing | The recipe's test command is run in the copy with the copy's own ports (`Checks.run` with `find: false`: a command is never looked for, and the rules and `worktrees.json` are never rewritten, from inside a slice). A run that passed on exactly these files is not made twice | Exit 0 → Checking. Non-zero → the baseline is asked first whether main fails too (`recipeAtFault`: a baseline proven on main's current commit says no; an older one is run again); if so, held for the baseline. Else the end of the output goes back to the builder, **3 failed runs in all**, then the one question. A command that cannot start → held for the baseline at once |
| Checking | The size of the check is `riskOf` (unchanged) and its reviewers `reviewersFor` (the one rule, shared with the review loop). Each ends with **one call of the `verdict` tool**: `approve`, `approve_with_fixes` or `changes_needed`, with findings ({text, severity must or small, file, line}) and, when it does not simply approve, `plain`: one sentence for the owner of what is still wrong, with no code in it. Nothing else is read | All approve → the merge. Any `approve_with_fixes` → the findings go to the builder once, the tests run again, then the merge, with no second check. Any `changes_needed` → the findings go to the builder, the tests run again, and the reviewers that asked look again at their own findings (round 2); still changes → Lead re-plans, once; then the one question, worded in one place (`checkQuestion` in `core/sliceLog.ts`): what was built, how often it was checked and re-planned, which check is not satisfied by its role ("its Security check"), and one plain sentence of what is still wrong: the reviewer's `plain` when it is one (`plainSentence` refuses any that names a file, a function, a variable or a line), else "it still finds problems it wants fixed". A finding is never quoted to the owner: it stays in the slice's list. The buttons: "Build it again from a new plan" (Lead re-plans it first, with the last check's points; then it is built and checked again) and "Stop this slice" |
| (a reviewer changed files) | A check only looks: what was tested is what is merged. When the verdicts are in, the copy is measured against the state the tests passed on, and every file that differs is put back as it was then (`Pipeline.setAside`). A read-only reviewer's edits were already put back by its own chat; this is for one that is not read only | Said in the slice's list ("2 files were changed in its copy during its check (…): put back as they were when the tests passed"). Its verdict stands |
| (no verdict) | A reviewer whose reply ends without a verdict is asked once more, in the same chat, for just the verdict; then replaced once by what it runs on next in its tier's pool (else another model family) | Still none → no objection for a small or normal check, said in its proof ("Critic gave no verdict"); a UI or risky check is held with the one question |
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
`Pipeline.retry`, which carries on from where the slice is, with its tries started from nothing; for a slice held
with `again: 'replan'` it asks Lead for a new plan first, and both buttons say so. Stop is `Pipeline.stop_`.

**What an agent is asked to report: nothing.** A builder is told to simply end its reply (`workerPreamble`).
`report_done` is still accepted; only `doesNow` and each file's `why` are read from it.

**The queue** is the plan's, unchanged: slices are built side by side up to the project's limit when their lanes
do not meet, and "Build when ready" waits. A slice of the pipeline counts as being built while Relay is at work on
it, also when no agent is (its tests run, it is merged, it waits for the baseline), and not while it is held for
the owner or stopped (`Activity.core`, from `Pipeline.atWork`).

**Proved with real agents.** `scripts/live-core.mjs` runs all of this with real agents on a frozen copy of a real
project, through the app's own engine bundle started outside the app (`scripts/live-core-engine.cjs`), in a
throwaway Relay home: the baseline for real, then slices built to Merged in six scenarios (the straight path with
two slices side by side, a folder changed by another tool, the engine killed mid-build, a slice that adds a
dependency, a project in the old state with staged `.relay/` leftovers, a clash with an outside change). What it
says is measured from git and the store, never taken from an agent: one commit per slice with its title, the
tests passing on a fresh clone of main, the folder clean, the slice's list reading Building → Testing → Checking
→ Merged, Lead never woken. It spends allowance, so it is not part of `npm test`. What the first runs found is
in [the plan](plans/relay-core.md#proved-with-a-real-agent-2026-11-2930).

### The pipeline joined to the rest

The pipeline was built apart from the Project page, the removed gates, release, pull requests and the plan in the
store. For a project the new core is on for they are one system, each connection decided in one place:

- **The screens there are.** A slice of the pipeline is shown through its record's `state` column (`shownAs`), which
  only ever holds a state the screens still have: building, checking, reviewing, merging, done, failed, stopped.
  Never the review before a merge that went on 2026-11-29. Held, its line is: for `baseline`, the sentence a slice
  waiting to start has, "waiting until the project can be built: see Relay's note" (`heldToBuild` in
  `src/shared/core.ts`; what holds it, whole, stays in its event list and its Activity), and the project's own need
  leaves Relay's note once; for `retrying` and `usage`, what holds it, in progress; for `owner`, Failed, with the
  pipeline's one question as its card in Needs you (tied to the slice by its job, answered on the card: "Try
  again", "Stop this slice"); for `stopped`, the one word a stopped slice has.
- **Knowledge keeps itself.** `Runtime.sliceEnded` hands what the merge changed to `Upkeep.afterMerged` for a slice
  the pipeline merged as for any other. How it went is a `note` of the slice's event list (`Pipeline.said`), which
  is all its Activity is read from; it is not also written to `slice_events`.
- **Release.** "A milestone's last slice is merged" is `milestoneAllMerged`, asked by `Releases.sync` for every
  project. A slice counts as merged when its record says done, which for a slice of the pipeline is its event
  list's Merged.
- **Pull requests instead of merging.** The pipeline's merge step asks `Runtime.landOrPutUp`. With the setting on,
  the slice's work is committed in its copy and put up once (`PullRequests.open`): the list says `merge: put_up`,
  the slice stays in Checking, approved (shown as merging, "Pull request open"), and nothing more is said while it
  is open. Merged on the remote, `PullRequests.check` has the pipeline look again: the folder is brought up to date
  from the remote (`landFromRemote`) and the list says Merged at the remote's commit. Closed without being merged,
  the list says `merge: pr_closed` and the slice is held as `owner` with no question: its card is "Pull request
  closed", with "Build it again" (`slice.retry` closes its job and answers `build`, and whoever asked builds it from
  its plan, which puts up a new one) and "Drop the slice". A pull request that cannot be opened is a blocked merge:
  tried again, then the one question.
- **The plan.** What the pipeline knows of a slice's plan is `slicePlanOf` in `src/plan/runtimeDeps.ts`, through
  the one reader (`readSliceSpec`): from the store for a moved project. "What it does now" falls back to the plan's
  outcome. Deleting a slice takes its plan rows (`planFiles(...).remove`) and its event list (`SliceRecords.forget`)
  with its record. "Changes to …", "Revert …" and Side Requests are started by `SliceRuns.start` like any slice, so
  they go through the six states; a Revert's copy has the commit reverted in it as it is made (`revertIfAsked`, the
  same hook as on the old path), which is what the pipeline then measures, tests, checks and merges.
- **A usage limit.** A step cut off by a limit is given again on what its agent runs on next (`nextRouteFor`). With
  nothing left to run on, the slice is held as `usage` (above): it is not failed, and no question is asked about
  it. Ten waits in one go, and Relay asks.
- **Activity and Steps.** `slice.activity` for such a slice is `activityOfLog` of its event list, after the plan's
  own first line (`planTaken` in `src/runtime/board/activity.ts`, shared with the old path, with the files it may
  change and who checks it), in the entry shape and step words there are: Plan, Build, Test, Check, Merged. Each
  entry also carries the step of the timeline it belongs to and its go there, how long it took, and whether it is
  under way or what comes next. `slice.steps` (the drawer's Steps tab) is that Activity grouped by `stepsOf`; for a
  slice of the old path, its Activity grouped by its own step names. What Relay did in the project folder for the slice's merge
  (outside changes committed, the folder put right) is added to the list as notes when the merge ends
  (`folderNotes`, in the sentences of `outsideSaid` and `putRightSaid`).

### Adding an existing project

The owner, 2026-11-30 (`docs/design/mockups/add-project.html`). `addingHost` in `src/plan/adding.ts`, started by the
engine of a folder the owner has just picked (the main process starts it with `RELAY_APP_ADDING=1` when the folder is
new to Relay and no data is kept for it). What it found and the owner's choices are kept in the project's state
(`relay.adding`), never in the folder.

1. **The look** (`lookAt` in `src/plan/look.ts`): one pass that only reads. Compose files (their `name:`, services,
   published ports with the setting they come from, the files their secrets are read from, a database service), the
   Makefile's targets with their help text, each part's package scripts; the test command by the one rule
   (`testFromFiles` in `core/recipe.ts`, which the recipe uses too), the test configs; what a build copy is given
   (`copiesNeeded`) and installs (`installsOf`); git, asked with `GIT_OPTIONAL_LOCKS=0` (branch, uncommitted, remote,
   ahead and behind); CI workflows and the commands they run; the docs and the plan file (`planDocument`); the AI
   tools and the team. An env file is named, never read. Each part is a row that reports as it finishes.
2. **How it runs** is decided from the files (`runOf`): one start and its stop are Found; two Makefile targets put
   together (`make dev && make migrate`, from a line of the Makefile that says to migrate first) is Guessed, with why.
   Only when the files say nothing is Lead asked, in a chat of Relay's own that only looks (`runAsk`,
   `Runtime.askLead`); its answer is Guessed too. A project may be added with a guess: it is saved marked `guessed`
   (`ProductRuns.markGuessed`), and its first Run proves it. A start that works is a guess no longer; one that fails
   says so on the Run page ("Relay guessed how it starts, and that did not work: …") and Lead is asked to correct it
   (`plan.runSetup`), once for each failed start.
3. **What I found** is one list (`foundOf` in `src/shared/adding.ts`): each item Found, Guessed or Needs you. A change
   the owner types is checked and saved by the one save of a recipe (`ProductRuns.saveRecipe`, in Relay's records).
4. **Add** saves how it runs, brings in the plan's milestones (titles and goals, `planFileOf`; never a slice per task:
   slicing is Lead's, when asked; a part of the file that says it was superseded is left out), starts the first build
   of its knowledge in the background (one topic for the project, one for each folder of `docs/`, made in the records
   and built one after another by the upkeep path, each chat closed when it has ended), and lets its baseline run:
   until then `NewCore.adding` holds it (not run at start, not due, `holds` says so).
5. **Proving it** is the baseline, which now keeps its steps (`steps`: copy, give, install, test), each with its own
   time and the latest line of its output (`CommandRunner.run`'s `onOutput`), said by `provingSteps`.
6. **Done**: a note of Relay's in the project's chat, "What Relay did" (`didLines`), whose knowledge line moves on as
   topics are built (`ProjectChats.revise`), with one button, the next step (`nextStepOf`): "Start the first slice"
   when the first milestone has slices, else "Plan with Lead".
7. **Its tests fail**: Lead reads the output first, read only, and says what it found in one sentence. "Let Lead fix it
   as a first slice" is the existing Side Request let through while the baseline fails (`plan.baseline('fix')`,
   `NewCore.exempt`); "Add it anyway, without tests" writes `check-command: none` into the rules and runs the check
   again; "Open the output" shows the end of it.

Cancel, while it looks or waits on the owner, takes the project off Relay's list with its data deleted: nothing was
written in the folder.

### A project Relay already has, switched over by itself

`switchExisting` in `src/plan/switchOver.ts`, asked once at engine start (`plan.switchOver`). It does nothing while
`SWITCH_EXISTING` in `src/runtime/core/NewCore.ts` is false. It is true since 2026-11-30, when the switch had
been run on copies of tiktok and wan-editor as they really are. A project the new core is off for is switched
once, when both of these hold:

1. its baseline passes, run with the flag still off (so a failed one holds nothing up). It is run once: turning
   the new core on (`NewCore.set`) does not run a check again that has just passed, it only makes the spare copy;
2. its plan moves into the store reading exactly as its files do (`PlanStore.move`, which switches the plan only
   then).

Slices being built on the old path are left to finish there: it waits until none of the project's slices is
between Building and Merged, looking every minute. From the moment it looks until it has decided, nothing new is
started in the project (`NewCore.switching`, asked in `plan.buildOne`): a build started on the old path would hold
the switch up until it was merged, and a project with slices waiting in its queue would never be switched. A
slice asked for meanwhile is answered `SWITCHING_HOLDS` and waits in the queue; its line says "Plan · waiting:
Relay is moving this project to its new core: checking it can be built: running its tests, 2 min so far"
(`waitsForSwitch` in `src/shared/core.ts`). That is THE sentence for a project being moved (`movingSaid`): while
it is, the plan's `core` says `switching` with `on` still false (`NewCore.view`), and the line at the top of the
Project page (`projectLine`) and the row in Settings (`readySaid`, "Moving to the new core…") say the same. Once it is decided the queue is looked at again, so what waited
starts by itself: on the new core, or as before when the project was not switched. Either way a note of Relay's with no buttons says what
happened in the project's chat: "Relay switched this project to its new core: it builds and merges every slice in
copies of its own. Ready to build: … You can turn it off in Settings.", or why not, in plain words, with nothing
changed. What was decided is kept (`core.switch:<folder>`), so it is never tried twice and a project the owner
turns back off stays off. A project whose folder's name holds one of `NEVER_SWITCH` (`argus`) is never switched
by itself, whatever the constant says.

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
- An agent whose chat is started again but whose conversation its tool could not pick up (it starts afresh, and
  remembers nothing) is sent its task again, as it was first given (`workerPreamble`), and told to check what is
  already in its files before it changes anything; only an agent that kept its conversation is told just "carry
  on" (`Runtime.continueAfterRestart`, from `SessionManager.startedFresh`).
- A slice whose agent cannot be picked up again (its conversation will not resume) has failed, cut off: its job is
  stopped where it stands, its work stays in its copy, and Relay carries it on once by itself in that copy. Cut off
  a second time, it stays failed for the owner, whose Try again also carries on in the copy. Only the owner's own
  Stop makes a slice "stopped" (`SliceRecords.cutOff`, `stopBuild`).
- `health/Health.ts` reads the store for signs of trouble: work stuck in a running state, an agent silent
  mid-reply, jobs never closed, worktrees or processes left behind, warnings that keep coming back. What it
  finds is ids, counts and times only. `relay.health.watch` turns it off.
- The log holds ids, counts, states and file paths. It never holds what the owner or an agent wrote. The app's
  engine keeps its log file open (`src/app/engine/log.ts`). The stream of a reply (`session/update`) is not logged
  message by message; a view that takes over 250 ms to make is (`views.slow_build`, at most a line per view a
  minute, with how many were slow and the worst).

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
in `webview/app/shell/` (the rail, the Project page, the lists, a slice's page). The rail's sections are Project,
Run (the code's `product`), Roadmap, Board, Knowledge, Git, Agents and Subscriptions; there is no Chats. `bridge.ts` carries requests to the host and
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
| The roadmap as an agent is told it whole: each slice's one status line (its record's; "queued" when asked for and not started), how many slices are done (merged) in the plan and in each milestone, a milestone's word, and "Can start now": planned slices, not queued, with a plan, whose needs are merged. Written from the plan the screens are drawn from, never from plan files, ticks or job reports | `planStatusText`, `sliceStands`, `canStartNow` and `planProgress` in `src/shared/planStatus.ts`, on `PlanService.get()`; set as the engine's one text by `agentTools` (`Runtime.roadmapText`). Whether a slice a slice needs is in: its record says done, or, never started, it was ticked (`isIn` in `PlanService`, as `slicePhase` reads it; the same rule is `shipped` in `deriveSliceStatus`, which `unblocked` and `isFinished` read: a job report never makes a slice done). A slice whose record says done is ticked in its plan by itself (the settle loop) | `roadmap_status`; a fresh start's `<project-state>`; `roadmap_item`'s "Stands:"; the plan's own `done` and `total`, and each slice's `blockedOn` |
| What needs the owner, exactly: what an agent asks (a slice's question once, on the slice, never on one that is done or stopped: `asksOfSlices`); a milestone ready to release (or whose release failed); a usage limit that has stopped work; a failure Relay could not settle after its own tries (a failed slice; one its check and its builder could not settle, `settle`; a milestone branch an earlier version left that cannot be merged). Never a plan to agree, a review or approval before a merge, a merge to start, or a commit to make first; never work to add (everything comes in as a slice), never a done slice, never a suggestion of Relay's own (a note in the project's chat), and never what the agent in charge asks in the project's chat (answered there) | `needsOf` in `src/shared/needs.ts` | The Project page's "Needs you", Home across projects, the agent list, the menu bar and notifications (`watchNeeds`) |
| Which kind each thing that needs the owner is, and so its colour and word wherever it is shown: a failure (red) for a failed slice, a milestone that cannot be merged, and a chat that was cut off or has a problem; a usage limit; a question (yellow) for what an agent asks (a question or a decision) and a slice its check and its builder could not settle; a release | `needKindOf` in `src/shared/needs.ts` (a chat's by `chatNeedKind`) | Needs you's cards (`homeActions`: a chat's row is a problem, `prob`, by `chatNeedKind` in `chatNeeds`), the counts and the dots of the project switcher and the menu bar (`needKinds`) |
| Which usage limits have stopped work: a chat whose last reply a limit cut off with nothing in its tier's pool that has room, until its next reply or a model the owner picks for it; one thing for each AI tool, with who stopped and when the limit that is reached starts again | `stoppedByLimit` in `src/runtime/usage/stopped.ts` (the chat is marked by `SessionManager.afterUsageLimit`); given on the Dashboard as `limits`. Carried on by `Runtime.carryOnAfterLimit`: by itself once a limit seen reached has started again (`carryOnWhenLimitsReset`, every minute), or at once from the card (`usage.carryOn`) | `needsOf`; the card (`limitRow` in `webview/app/shell/acts.ts`); such a chat is not also listed as cut off or having a problem (`buildDashboard`) |
| How a project is released: a command of its own, a tag that is pushed with its branch, or not at all; kept once, with the dry run made when it was saved | `Releases.recipe` and `saveRecipe` in `src/runtime/release/Releases.ts` (in the project's state); found without asking by `findRecipe`, proved by `dryRun` (`release/recipe.ts`); asked once, as a note in the project's chat, when a milestone is finished and nobody has said (`suggested` and `setRelease` in `src/plan/screenRequests.ts`) | The note; Settings › Approvals ("How this project is released") |
| A milestone's release: prepared when its last slice is merged (its notes, the version it would be, what the recipe runs), ready until the owner's go, then released or failed; again when a slice is merged into it after a release | `Releases.sync`, `release` and `notYet` (table `releases`); the notes by `releaseNotes` in `release/notes.ts`; given on the plan's milestone as `release` | `needsOf` (`releaseWaits`), its card (`releaseRow`), the milestone's page (`ReleaseBox`), `milestoneStanding` |
| What a failed release says: what an agent found in plain words and whether it is safe to try again; what was already done (the tag here, the tag on the remote). A command that already made its tag is not run a second time | `Releases.release`, `diagnose` and `halfDone`; `tagStands` in `release/recipe.ts` | The card and the milestone's page: "Try the release again" only where it is not known to be unsafe, "Ask Lead to fix the release", "Not yet" |
| Whether a slice is merged by Relay or put up as a pull request, and how its pull request stands (open, merged, closed) | `Runtime.mergeOrPutUp` (the setting `merge.pullRequests`, per project); `PullRequests` in `src/runtime/release/PullRequests.ts` (table `slice_prs`), looked at every few minutes; given on the slice's record as `pullRequest`; closed without being merged is a failure whose `owner` is `closed` (`SliceRecords.where`, `failureOf`) | The slice's word ("Pull request open", `standingOf`), its page, its card ("Build it again", "Drop the slice") |
| Whether and how the running product is brought up to date after a merge: never when it is not running, never while Relay starts or stops it or backs up or restores its data; the recipe's `refresh` rules the merge's files match, in order, once after the last of the merges that land close together; then its address must answer again. A rule's command that refuses because the product is busy (exit code 75, or its own words: "generation job(s) still running … retry", `refusedAsBusy`) is not a failure: one quiet line, "Refresh waits: generation jobs are running", and the refresh is tried again every 2 minutes for up to an hour, then the failure box. No rules: nothing for a dev server that reloads by itself (`reloadsByItself`), else Lead is asked once to write them (never the owner) | `ProductRefresh` in `src/runtime/product/ProductRefresh.ts`, told by `Runtime.land` when a merge is added; the words and the rules' matching in `src/shared/refresh.ts` (`rulesMatching`, `refreshLine`, `refusedAsBusy`); kept by `ProductRuns.keepRefresh`, shown on `ProductView.refresh` while the run it was made on lasts | One quiet line in the Project chat and on the Run page, or the Run page's failure box (`RefreshFailed`, Lead's reading first); the slice's events as `refreshed` ("product refreshed: …", `activityOfLog`), so under Merged in its Steps tab (`stepsOf`) |
| A failed start of the product when a merge lands after it: started again by itself through the same start path (its steps replace the old box), said in one line ("Started again after 09 merged: running", "…: still fails at step 2"); unless the merge changed nothing the failure involved (its files against the start's commands, its failure and its output, and what runs the product; when unsure, started again), then the box stays with "From before 09 merged at 21:24; nothing in that change touches this." When a start failed is said in its box ("at step 2 of 4 · at 20:56") | `ProductRefresh.afterFailedStart` and `touchesFailure` in `src/runtime/product/ProductRefresh.ts`; `failedWhen`, `staleSaid` in `src/shared/runStart.ts`; `ProductRuns.markFailureBefore` | The Run page's failure box (`StartFailed`), the Project chat's line |
| Which topics are checked after a merge, and how that went | `upkeepHost.afterJob` (the topics that cover what the merge changed) and `Upkeep.afterMerged`; said by `upkeepLine`, kept as a slice event of kind `knowledge` (for a slice of the new core's pipeline: as a note of its event list, `Pipeline.said`) | The slice's Activity (`activityOf`, `activityOfLog`), the topic's page |
| How many things wait on the owner in a project: the cards of "Needs you", and one more while the agent in charge itself asks in the project's chat | `needsCount` (with `projectAsks`) in `src/shared/needs.ts` | The count on the rail's Project, the project switcher, the menu bar (`watchNeeds`, whose notification for such a question opens the Project page) |
| Whether a question is a slice's ("M1 · 02", "Open the slice") or a chat's ("Chat", "Open the chat"): one asked in a chat that builds a slice (the chat's latest job with a plan, said on each thing asked as `specPath`) is that slice's, by whichever agent of the chat it was asked; else one asked in a slice's own job; else one in its own chat no other open slice shares | `asksOfSlices` in `src/shared/needs.ts`; `specPath` set by `buildDashboard` in `src/runtime/board/dashboard.ts` | `needsOf`, the question card and its drawer (`questionOf` in `webview/app/shell/Home.tsx`, `Questions.tsx`), on the Project page and Home across every project |
| What a question card says and how its drawer answers: who, where, how long ago (`at`, when it was asked), two lines of it; the whole of it, its answers, the owner's own words; several at once as one deck sent together | `QuestionCard`, `QuestionDrawer` and `wholeQuestion` in `webview/app/shell/Questions.tsx`; the deck's steps are the chat's (`deckPick`, `deckNext`, `deckSent` in `webview/app/chat/Deck.tsx`, `KEPT` shared); sent by `session.answer` and `session.answers` | Needs you on the Project page and Home across every project (`ActionCards`) |
| What one of Relay's own tools touched when a call to it went through (a slice acted on, an item read, the roadmap, a milestone planned or changed, a release, a topic, the product, how it runs or is built, the owner's data, Settings); a refused call touches nothing | `TOUCHES` in `src/runtime/orchestration/tools.ts`, applied by `callTool`; kept with the caller's reply under way as one `touched` notice for the turn (`touched` in `Runtime`'s tool context) | `exchangesOf` (`Exchange.touched`) |
| The one line in a chat saying what the agent in charge changed through its own tools (how the product runs or is built, a slice stopped or reverted, a setting, a card put to the owner and what came of it) | `changeSaid` in `src/shared/relayChanged.ts`, written by `tell` in `src/plan/agentTools.ts` as a `relay_changed` notice of the reply under way | The chat (`Notice`) |
| Which agent is given the agent in charge's own tools (audience `lead` in `src/runtime/orchestration/tools.ts`): the team's default agent, in a chat of its own, never a helper or a look-only agent | `leads` in `Runtime`'s tool context, read by `toolsFor` (audience `lead`); the note said to it alone, `LEAD_TOOLS_NOTE` in `src/plan/runtimeDeps.ts` | The tools an agent is offered; its first message |
| How Lead takes each action the owner can take in Relay: its tool, a card of a tool's the owner clicks, or the owner's alone with why | `OWNER_ACTIONS` (`HOST_ACTIONS`, `RUNTIME_ACTIONS`, `APP_ACTIONS`) in `src/runtime/orchestration/ownerActions.ts`; kept whole by `leadParity.test.ts` against every request the window can send | Lead's tools and `LEAD_TOOLS_NOTE`; the cards Lead puts up |
| A build recipe the agent in charge sets: kept only once the baseline passed with it alone, else the record put back; the owner's `check-command:` still names the test command | `NewCore.saveRecipe` (`source: set`) and `ruled` in `src/runtime/core/NewCore.ts` | `build_recipe_save`; the readiness line |
| When the owner is told before an agent starts an installed app (macOS may then ask about Relay using it): `open -a`/`-b` or a web address, a program from an app's bundle in /Applications, `osascript` driving an app, Playwright or puppeteer launching an installed browser (`channel: 'chrome'`, an `executablePath` in /Applications); never a plain command that only looks. Seen in its permission request, or in its step's command or input; said once per app per chat, before the step; nothing waits and nothing is held | `installedAppOf` and THE wording `headsUpSaid` in `src/runtime/sessions/appHeadsUp.ts`; put in the chat by `SessionManager.headsUp` (a notice `app_heads_up`), told to the window through `Runtime.onHeadsUp` (`say`) | The card in the chat (`NoteLine`), the window's toast |
| When an agent's browsers end: every agent is started with a profile root of its own (`RELAY_BROWSER_PROFILES`, `<relay home>/agent-profiles/<chat>`); when its chat or job closes, its process group is ended, then every browser whose `--user-data-dir` is under that root or whose environment carries it (`ps -E` shows it for a browser that is not hardened: Playwright's Chromium and headless shell), and every browser left to launchd (its parent gone) that runs in the chat's copy of the project when no other live chat works there, and the root is removed; at the next start, any this project's agents left: by root, or left to launchd inside one of its copies. An installed Google Chrome shows no environment, so one of an agent's is known by its profile or where it runs. A browser the owner opened has no such root and runs in `/`, and is never touched. One still running after its agent ended is said in Relay's health (`agent_browser`) | `profileEnv`, `browsersIn` and `orphanBrowsersIn` in `src/runtime/browser/agentBrowser.ts`; `Runtime.agentEnv` (THE agent environment); `ProcessRegistry.endBrowsers`; `Runtime.copyOnlyOf` and `inOwnCopy` | Every agent's process; Relay's health |
| Whose processes, copies and chats a Relay acts on: only what its own home started (`RELAY_HOME`, else ~/.relay). Everything it starts is given its home in its environment as `RELAY_STARTED_BY` (never `RELAY_HOME`: a Relay an agent starts with only `HOME` moved would take the owner's home for its own), and every process and chat it records is marked with its home. At start a recorded process still alive is ended only when its pid and start time match, its record is this home's (or from before homes were recorded), and the live process carries this home in its environment (macOS `ps -E`, Linux `/proc/<pid>/environ`); any other, or one whose environment cannot be read, is never signalled, and is said in Relay's health (`stray_process`). A copy of a project is removed only when it is in this home's folder for copies. A chat marked with another home continues no conversation of that home's: it starts from Relay's notes, and one that works in another home's copy is not started. A store marked with another home, or from before that records only copies outside this home's, is held as a quiet start is, for the whole run, even once the owner writes (`startsNothing`): nothing is carried on, built, merged or released by itself, and no baseline, spare copy, full test run, knowledge upkeep, Lead asked aside, carry-on after a usage limit or commit of Relay's folder is started there; it is said in health (`other_home_store`). (2026-12-01: a throwaway Relay on a copy of wan-editor's store ended the owner's live agents by their pids) | `ProcessRegistry.reconcile` and `notOurs`, `carriesHome` and `homedSpawner` in `src/runtime/processes/ProcessSpawner.ts` (the `processes.home` column, store 66); `Worktrees.ours`; `SessionManager.startRunner` (`home.owns`, `notOwnConversation`); `Runtime.ownStore`, `ownsChat`, `inOthersCopy`, `startsNothing` (and `NewCore.runBaseline`, `spare`, `saveRecipe` by its `quiet`) | Every start of Relay; every process, copy and chat |
| Whether a slice is in flight (between Building and Merged, or its job under way): what the new core may not be switched over | `sliceInFlight` in `src/plan/switchOver.ts` | The switch by itself; `project_setting_set` (`new_core`) |
| What waits for the owner's click on a card an agent put up (a restore of their data, a release's go, a delete, the run's commands, the rest of Lead's cards), and that nothing else acts on it; never the app's dialog, which a missing window loses | The card's `ownerGo` (`askRestore`, `askRelease` and the answer listener in `src/plan/agentTools.ts`; `OwnerCard`, `card` and its answer listener in `src/plan/leadActions.ts`); never an agent's own question (`ownQuestion`), never a plain answer to the agent (`Orchestrator.userAnswered`) | The card in the chat |
| The links under a reply, and in which order (never what the reply already shows, the owner 2026-11-30): one slice acted on, it and Board, but no link to a slice whose card the reply shows; several, Board; a milestone only when it was planned, changed or tried again (one only read, or one a slice of was started, is none); slices read (three shown, then "+N"); a release, a topic, Run, Your data, Settings; Roadmap only when the reply only read (the whole roadmap or a milestone) and nothing single is linked; each once; what no longer exists left out | `linksOf` and `LINKS_SHOWN` in `src/shared/touched.ts` | The reply's foot (`ReplyFoot` in `webview/app/chat/Exchange.tsx`) in every chat |
| How a link under a reply reads now: a slice's tag and its word from `standingOf`; a milestone's tag, title and how far it is; a release with `milestoneStanding`; gone, none | `replyLinkSaid` in `webview/app/shell/model.ts`, given to the chat as `linkOf` by the shell | The reply's foot |
| How the owner's message reads while it waits to be sent, and taking it back: "Waiting to send · sends when <agent> finishes"; Edit (its words back in the message box) and Cancel take it out of the queue; one already sent cannot be taken back | `queuedSaid` in `webview/app/chat/model.ts`; `session.takeBack` (`JournalStore.dropQueued`: the turn and its items go, only while the turn is `queued`) | The owner's message in every chat (`OpeningView` in `webview/app/chat/Exchange.tsx`), the message box (`Composer`'s `put`) |
| Which parts of a chat's items are kept out of their rows, and how they are read back: a picture (base64 under `data` beside a `mimeType`, `media_type` or an image or base64 `type`) of over 4 KB in a message or a step, and any one text of a step of over 4 KB, are written first (synced) to `<project home>/blobs/<sha256>` (a picture as its bytes; the same one twice is one file); the row keeps `{ $relayBlob, size, kind, preview }` (`preview`: a text's first 2,000 characters). A step's own output (`rawOutput`) that is the text the chat shows of it (`content`) again, as it is, in a fence, or as blocks of its own, is kept once: a mark (`$relaySame`) of how to make it again, checked exactly when it is written (`sameOutputOf`, `outputFrom`). The words of a message, a reply, a thought or a summary are never moved. Rows written before are moved a moment after the engine starts, a batch at a time, from where the last move got to (`payloads.moved.2`); files no row names, an hour old, are removed; the room is given back once, at a quiet moment (`VACUUM` once with `auto_vacuum` set to incremental, then `incremental_vacuum`). A list, the Dashboard and the plan read rows as they are and never a file; a moved text is shown in a list by its preview (`previewOf`). Opening a chat reads its pictures and no step's file: a step comes with the start of each long text, and is read whole (`session.item`) only when the owner unfolds it | `Blobs`, `splitPayload` and `joinPayload` in `src/runtime/store/Blobs.ts`; `JournalStore.stored` on every write; THE reading back: `JournalStore.full`; the move, sweep and reclaim in `src/runtime/store/payloadMove.ts`, run by `Runtime.tidyPayloads` | The chat's transcript (`full`, `steps: false`: its pictures) and `session.item` (`full`: a step unfolded, `ToolRow`); a message sent again to its agent (`promptFor`, a reply carried on after a limit); the slim step (`slimItem`) and the Activity's command line (previews); "Delete Relay's data too" (the project's folder, blobs with it); the removal drawer's store size |
| What "Copy reply" copies: every part of the agent's message in the turn, in order, as written; never steps, links or what changed | `replyText` in `webview/app/chat/model.ts` | `CopyReply` in `webview/app/chat/Exchange.tsx` |
| What removing a project would do, as its drawer says it: its folder, the branch it has checked out, what is merged, which slices are unfinished and how (being built, built and not merged, stopped), Relay's data for it and the copies, with their sizes | `removalOf` and `unfinishedOf` in `src/app/engine/removal.ts` (`slicePhase`; a slice's tag by `whereOf` in `src/shared/sliceTag.ts`); sizes said by `sizeSaid` in `src/shared/removal.ts` | The drawer (`RemoveChoices` in `webview/app/shell/Remove.tsx`), from the project menu's "…" and Settings › General |
| What removing a project does: the finished merged first when asked (through its normal merge: `Pipeline.mergeNow`, else `Runtime.land`; one that fails removes nothing); what builds stops; unfinished work kept for later (each copy's branch and what it held uncommitted, in a git bundle in `<home>/projects/<id>/kept`), or sent back to Planned (its record forgotten); every copy, its containers, git's record of it, Relay's branches (`relay/*` and the copies') and refs (`refs/relay/*`) gone; never a file of the folder. Then the engine stops, the project leaves the list, and its data is kept (listed under "Removed · data kept") or deleted | `takeOut` and `keepCopy` in `src/app/engine/removal.ts` (`Worktrees.letGo`, `Runtime.freeze`); the main process's `takeOut` with `rememberRemoved` and `forgetProjectData` in `src/app/projectList.ts`; the line after by `removedSaid` in `src/shared/removal.ts` | `host.project.removal`, `host.project.remove` (`windowRequests`); the project menu |
| What Relay found in a project being added, each Found, Guessed or Needs you, and how it is said | `foundOf` and `countsSaid` in `src/shared/adding.ts`, from the look (`lookAt` in `src/plan/look.ts`) and the run worked out from its files (`runOf`) | The adding screen (`AddingPage` in `webview/app/shell/Adding.tsx`) |
| How a project being added runs, and whether it is a guess its first Run must prove | `runOf` (files), else `runFoundIn` (Lead, asked only then); saved by `ProductRuns.saveRecipe`, marked by `markGuessed`; a failed first Run of a guess says `GUESS_FAILED` and asks Lead (`addingHost`'s `afterRun`) | The adding screen, Run's page |
| Which milestones a plan file brings in: its phases' headings with their goals and task counts; never a slice per task; superseded parts left out | `planFileOf` in `src/plan/look.ts`; saved by `addingHost`'s `add` through `plan.saveMilestone` | The adding screen, the Roadmap |
| Whether a project's baseline waits for the owner's "Add" | `NewCore.adding` and `addingDone` (`newCore.adding:<folder>` in the project's state), set by `decideDefault` for a folder being added | `NewCore.set`, `due`, `holds` |
| The steps of a baseline: each one's state, own time and latest line | `NewCore.at`, `stepEnded`, `stepLine` (kept as `newCore.steps:<folder>`); said by `provingSteps` and `stepTime` in `src/shared/adding.ts` | The adding screen (proving, failed) |
| How far adding a project has got (looking, found, proving, done, failed, ended), and whether its screen is shown in place of the Project page | `addingHost` in `src/plan/adding.ts` (`relay.adding`); `addingShown` in `src/shared/adding.ts` | The shell (`host.adding.get`, view `adding`) |
| What the note "What Relay did" says, and its one next step | `didLines` and `nextStepOf` in `src/shared/adding.ts`; left and kept up by `addingHost` (`ProjectChats.post`, `revise`); its button by `host.note.act` (`ADDED_NOTE`) | The note in the project's chat (`DidNote`) |
| What adding a removed project's folder again brings back: its data, found by the folder (its id is the folder's); each kept copy put back where it was, on its branch, with what it held uncommitted, before the engine starts, so its slice carries on from where it stood | `addProject` (and `forgetRemoved`) in `src/app/projectList.ts`; `restoreKept` in `src/app/engine/removal.ts`, at the engine's start | "Add it again" in the project menu (`relay-add-again`), "Add a project…" |
| Which questions are one thing to answer: several of one agent's own (`ask_user`; not a card that guards something) open at once are one deck, under one key | `asksOf` in `src/shared/needs.ts`; which questions are an agent's own by `ownQuestion` in `src/shared/questions.ts`, said on each as `own` by the engine's list | `needsOf`, the rows and cards (`chatNeeds`), the chat (`Deck`) |
| When an agent is told the owner's answers to its own questions: together, once none of them is still open, in the order asked, in one message that starts one reply; one the owner skipped is said as skipped. A message written in the chat answers a question only when it is the one question open | `SessionManager.answer`, `answerAll` and `deliverOwn` (kept on each question as `undelivered`); worded by `Orchestrator.ownAnswered` | `session.answer` (one card), `session.answers` (the deck's Send); the chat shows the message as the owner's, a line per answer |
| Which chat is the project's own (the one permanent conversation with the agent in charge): made on first need, closed; never renamed, marked done, deleted or listed | `ProjectChats` in `src/runtime/sessions/ProjectChats.ts` (table `project_chats`); said as `project` on `sessions.list`, `projectChats` on the dashboard, and the view `projectChat` | The Project page's conversation, Earlier chats (which leaves it out), "Fix it with Lead" (which carries on in it) |
| What Relay suggests about a project's set-up, as notes in the project's chat: which there are (each thing the set-up check marks to do; with no tests at all, the one-time offer to have them set up), each left once, what a button does, and when one closes by itself | `suggested`, `syncNotes` and `host.note.act` in `src/plan/screenRequests.ts`, from the one reading of the set-up (`inspectProject`); kept by `ProjectChats.post` and `settle`; read with `noteOf` in `src/shared/notes.ts` | The note in the conversation (`RelayNote`); the agent in charge is told of them when it starts and at the start of the owner's next message (`ProjectChats.told`, `untold`) |
| Where a slice is, and whether it waits on the owner (only when it failed) | `slicePhase` and `sliceWaits` in `src/shared/needs.ts` | The Project page, the Roadmap, the slice page. A slice of the new core: its record's state in its view is `shownAs` of its event list, read at the same moment as its line, its proof and how its checks stand (`SliceRecords.view`), so its chip and steps never say it is under way once its checks say done |
| The steps of a slice's row (Plan → Build → Test → Check → Merged, the last said as "Merging" while Relay adds it), and the Board's columns (To do, In progress, Failed, Done) and what a drag does | `PHASES`, `stepOf` and `stepName`; `BOARD_COLUMNS`, `boardColumnOf` and `boardMove` in `webview/app/shell/model.ts` | The slice's page (`Steps`), a slice's card in a chat, the Board |
| What "Start all", at the top of the Board's To do, starts: every planned slice the column shows (one milestone's, when the Board shows one) whose plan is written and that is not queued already, in the order they can be built; never one the owner stopped. Each is started as its own Build is (`host.plan.buildWhenReady`: built now, or queued). No button when it would start nothing | `startAllOf` in `webview/app/shell/model.ts` | The Board (`Board.tsx`) |
| A slice's word, colour and mark | `standingOf` and `markOf` in `webview/app/shell/model.ts`, on top of the two above | Every row and page that shows a slice |
| How far a milestone is, and how it stands (with its release, once every slice is in: "Ready to release", "Releasing", "Released v1.4.0", "Release failed") | `milestoneProgress` and `milestoneStanding` in `src/shared/needs.ts` | The Roadmap, the milestone page, and the host when it builds the plan |
| How a chat stands | `chatStanding` in `src/shared/needs.ts`, from the engine's reading of the chat | The chat list and the top of the chat |
| Who in a chat asks the owner something | The engine's list of what agents ask (`buildDashboard`) | The strip above the message box, the Project page |
| How one go at a task stands | `nodeSays` in `src/runtime/board/says.ts` | The job's graph and its line in the chat |
| How a build, check and review stands | `LOOP_SAYS` in `webview/app/next/status.tsx` | Its card and the chat's outline |
| Whether the product is up, and whether it was started outside Relay: a start of this engine's own under way is up; Relay's own run that says running passes the same look as one started outside (something listens at its address, or, with Docker Compose, one of its services runs), and when it does not it is stopped, with `goneAt` (when it was last seen up: said "it was stopped outside Relay at about 11:32", with Start and no failure box); else it is up when that look finds it. Started outside Relay: up, Relay is not stopping it, and (after a failed start of Relay's own, which can leave services up) its address answers | `ProductRuns.standing` in `src/runtime/product/ProductRuns.ts`, looked at again whenever Run or the Project page's pill is shown and at the engine's start (`lookAgainAll`); `view` and `seen` give the run every screen and tool reads (`run.outside`, `run.goneAt`), looked at again every 10 s while shown (the `product` view) and told when it changes; `isRunning` is its `up` | Run's page, the Project page's pill, the agents' `product_run`, a done slice's "Live in your running product"; the backup before a merge (`backupBeforeMerge`) |
| Whether the product is running, starting or stopping as a button shows it, and which target: the engine's word (above), with a click said the moment it is made | `useRunning` and `nowOf` in `webview/app/next/RunControl.tsx` | Every button that starts or stops it (Run). Running, however it was started: Open, Restart and Stop, never Start |
| What Stop does to a product Relay did not start: the project's own stop command, from the project's folder, allowed first as a start is; then it is looked at again, and one that is still up is said, with the command that was run | `ProductRuns.stop`; `runStop` and `allowRun` in `src/plan/PlanService.ts` | Stop and Restart on Run's page, `product_run` |
| The word for whether the product runs ("Running", "Starting", "Stopping", "Could not start", "Not running"; "Stopped" for Relay's own run found stopped outside Relay), and its note: "started outside Relay", or "it was stopped outside Relay at about …" | `runSaid` in `webview/app/shell/model.ts` | The pill on the Project page's top line, the name of Run's page |
| How one service of the product stands: Waiting (not started yet, an open dot), Starting, Running (a healthy one just runs: never "healthy"), Unhealthy (red: its health check fails), Stopped; one that ended by itself with exit code 0 is "Finished", quietly (a one-shot: an `-init`, a migration), and only one that ended any other way went wrong ("Stopped · exit code 1", red, with the box that says a service stopped). Its state, health and latest line are read with one `docker compose ps` and one `docker compose logs --tail 1` for them all (with the start command's own `-f` and `-p`), every 2 s while a start of Relay's own is under way and every 5 s otherwise while Run is shown; what a waiting one waits on is from `docker compose config` | `serviceSaid` in `webview/app/shell/model.ts`; `servicesOf`, `composeConfig` and `lastLines` in `src/runtime/product/startSteps.ts`, read by `ProductRuns.services` | Run's Services, a service's own page |
| The steps of a start of the product: its start command split at each top-level `&&` (never inside quotes, brackets or `$( )`), each part named once: by the recipe's `steps` (Lead writes them with the recipe), else from its command ("Update the database" for `alembic upgrade`, "Install what it needs", "Build it", "Wait 2 s", "Run …"); Docker Compose's `up --build` is two rows, "Build its images" then "Start its services" (the services are shown under the step that starts them); a short command is shown beside its name (what a `docker compose run` runs). Relay adds "Wait for <address> to answer" when it has an address, "Check <address> is free" when its port was taken, and "Stop its own containers left from an earlier start" when it freed its port. Each step's state and times come from the output as it is printed (a marker before each part, Docker Compose's own lines) | `stepsOf`, `splitTop`, `markedCommand` in `src/runtime/product/startSteps.ts`; `stepNames` in `src/shared/runStart.ts`; kept on the run as `start.steps` by `ProductRuns.start` | Run while it starts and after it failed |
| What happens before a start: its port is looked at first. Held by the project's own containers (the same Docker Compose project as its start command, publishing that port): they are stopped with its stop command, it starts, and that is said (`leftoversNote`). Held by another program: nothing is started; the program and its process are named, and the owner decides ("Let Lead free the port, then start", "Start it again") | `ProductRuns.start`; `portFound`, `leftoversNote` in `src/shared/runStart.ts` | Run |
| When the product is running after a start of Relay's own: only once its address answers (any HTTP answer, asked every second, for `waitS` seconds of the recipe, 3 minutes when not said); until then it is Starting, on the step "Wait for … to answer" | `ProductRuns.start` (`answers`) | Run, the Project page's pill, `product_run` |
| When a start began and how long the last good start took (from its first step to its address answering); when it began running is kept from the moment it did, never overwritten by a later change | `ProductRuns.start` and `save` (`began_at`, `good_ms`, `started_at`; store version 63) | Run's clock ("0:42", "last start took 46 s"), "since 11:32 · started in 46 s" |
| Every word of a start on the Run page: the clock, "last start took", what it is doing now ("Now: updating the database"), "It is running once … answers", each step's time ("30 s" once done, "0:02" under way, "not reached"), what a quiet service says ("Printed nothing yet", "Not started: waits for native-signer to be healthy"), when it is slow and what it still waits for (past the last good start's time half as long again, and at least 20 s more; 2 minutes with none known: the step under way and the service it waits on, the one serving the address while it waits for that, with how long it has printed nothing), what failed and where ("native-signer never became healthy, so backend and frontend did not start", "at step 2 of 4", "before anything started"), which is also the run's `reason` | `src/shared/runStart.ts` (`startIntro`, `stepTime`, `slowOf`, `slowRest`, `failureWhat`, `failureWhere`, `serviceQuiet`) | Run; the engine's `reason`, which `product_run` and the Project page read |
| What a start that failed says, and what its buttons do: Lead (in a chat of Relay's own that only looks) reads its output and the failing service's last lines before the owner is asked, and its one or two plain sentences are "What Lead found" (while it reads, no buttons); then "Let Lead fix it, then start again" (Lead is given it in the project's chat: a change to the project goes through a slice in Side Requests, and Lead starts it again with `product_run` once it is in), "Start it again as it is", "Open the full output". Never a bare Retry. Stop stays at the top while it left services running | `ProductRuns.start` and `diagnose`; `runFix` in `src/plan/PlanService.ts`; `StartFailed` in `webview/app/shell/Product.tsx` | Run |
| How the product runs is changed, and checked before it is saved: Start, Stop and the address, Backup and Restore; every file a command names must be in the project (a Docker Compose call's `-f`, `--file` and `--env-file`; any other's script or path, `namedFiles`), then a command that runs Docker Compose must be read by `docker compose config -q` under its own `-f` and `-p`, the address must be a web address; refused, why in one line under its field. The recipe it replaces is kept (`run.previous.json`); "Restart it with the new command" puts it back when that start fails, and the failure box says so (`recipeBackNote`) | `ProductRuns.saveRecipe` (what is typed by `recipeProblem`, which adding a project's Change asks too; then `commandProblem`, with `composeOf` over `composeOptions`, the one Compose parser in `src/runtime/product/startSteps.ts`), `putBackRecipe` and `startNew` (the one path for the owner's How it runs › Edit and for Lead's `run_recipe_save`) | Run › How it runs |
| How a usage limit stands (reached; nearly used up from 75%, shown red from 90%) | `limitStanding` and `limitTone` in `src/shared/limits.ts` | Every bar, mark and count on Subscriptions |
| How full an agent's memory is, and the colour of its bar (plain, amber from 75%, red from 90%: the usage bars' rule) | What its AI tool reports, kept on the chat as `context` (`used`, `size`); `memoryPercent` in `webview/app/kit/Memory.tsx`, coloured by `fullnessTone` in `src/shared/limits.ts` (which `limitTone` uses too) | The meter in every chat's message box (`MemoryMeter`); none where the tool reports nothing |
| When Relay starts a chat's agent fresh by itself: its memory at 80% (`FRESH_PERCENT`) or more, its reply just ended by itself, no question of its own open; never a helper on a task or a chat of Relay's own; not tried again by itself once it could not be done | `SessionManager.freshDue` | The end of every reply |
| What a fresh start is: the agent is asked, in a reply the owner is not shown, for a hand-over note; its session with the AI tool is closed; a new one is started for the same chat, told what every agent is told first, the note and the project as it stands (`briefFor`), ahead of the first thing it reads. The chat and every item in it stay. Refused mid-reply and while a question of the agent's is open | `SessionManager.startFresh` and `handOver` (the note kept on the chat as `handover`) | "Start fresh" (`session.fresh`); the line in the thread (`fresh_start`) |
| A hand-over request never stays in a conversation the owner carries on with: when the note cannot be had (the reply failed, was stopped, gave nothing, or a usage limit cut it off), the session that was asked is not continued. Relay writes the note from its own records (the chat's messages and summaries, newest kept, and what the owner asked last; never what it keeps unseen) and starts the agent fresh from it, said in one line ("Started fresh from Relay's notes"). A chat whose last reply a limit stopped is not asked at all: its note is Relay's, on the next option with room. A fresh start is never left half done, and "could not be started fresh" is not an outcome | `SessionManager.handOver`, `freshFromRecords`, `noteFromRecords`, `restart` | The line in the thread (`fresh_start` with `fromRecords` and its text) |
| Which usage limits are current: a full reading of an AI tool (Claude Code's `/usage`, Codex's own record, Antigravity's `/usage`) replaces that tool's limits, so a limit it no longer reports is removed; a limit said by itself (Claude Code's limit event, as when a reply is cut off: not a reading) is kept until its reset passes or a newer full reading does not report it, whichever comes first. One read in full whose reset has passed shows as reset until the next reading. Limits that are not current are removed after each reading and when the engine starts (a rejection kept from 12:59 made the owner's whole Claude Code look out after only Fable ran out, 2026-11-30) | `limitIsCurrent` in `src/runtime/usage/UsageService.ts` (when a full reading last reported each limit: `read_at`, store version 65); `UsageService.note` (`full`), `prune`, `list` | Everything that reads `UsageService.list`: routing, Subscriptions, `stoppedByLimit`; readings shared with Relay's other projects say whether they are full |
| Whether an option (an AI tool and a model) has room, for the option a chat starts on and the one it carries on on: a limit that names a model ("Weekly Fable limit": Fable, Opus, Sonnet, Haiku, Gemini and the like) holds back only that model; one that names none ("Weekly limit", "Weekly limit (incl. extra usage)") holds back the whole tool. Held back from the switch point (`fallbacks.switchAtPercent`, 95%) or when refused, until its reset. The step's tier's model is the one asked about. The line says it once, after the agent's name: "Coder runs on Antigravity · gemini-4-neon: Claude Code's weekly limit is used up until Fri 5 pm.", "Lead runs on Antigravity · gemini-4-neon: Fable on Claude Code is used up until Fri 5 pm." | `blockerOf` and `limitsSaid` in `src/team/RoutePick.ts` (the model a label names: `limitModels` in `src/team/ModelRouting.ts`); `pickTierRoute`, `nextTierRoute` in `src/team/ModelTiers.ts` | The chat's route line (`route` notice; `routeSaid` in `webview/app/chat/Exchange.tsx` only drops the agent's name shown beside it); the agent's card (`tag`) |
| Where a chat carries on when a usage limit cuts its reply off: the model tiers decide, not the agent (an agent file names no AI tool, model or fallbacks). The step's tier (`tierForStep`: the agent's own tier by `defaultTierOf`, Standard for Coder, Reviewer, Writer and UIDesigner, Deep for Lead, Architect, Security and Researcher; Fast for a small check, a round 2 re-check or the small fixes after an approval; Deep for a risky check) has an ordered pool of options (`relay.modelTiers`); the next in that pool after the one it was on that has room, passing over what was already cut off for that message. On the same AI tool its model is switched in the same conversation and it carries on. On another AI tool the same chat carries on there: a new session of that tool, primed with a note Relay writes from its records (the model that ran out never writes it), and sent the message that was cut off. It stays there until the owner picks another; it does not move back by itself. One line says what Relay did ("Fable 5.2 ran out · Lead carries on on Antigravity · gemini-4-neon."); with nothing that has room, the line says so, until when, and where to pick another ("Pick another model below, or add one to its tier in the model tiers (Global Settings)."), and the chat is stopped by the limit (`stoppedByLimit`). The AI tool's own error for it is not said again | `nextTierRoute` in `src/team/ModelTiers.ts` (asked through `nextRouteFor`); `SessionManager.afterUsageLimit` | The chat's line (`usage_limit`, `moved` when Relay carried it on; `limit` in `exchangesOf`); `stoppedByLimit` |
| What a chat runs on, as its picker shows it: the model and effort its AI tool says it is on now. The owner's pick applies to the running chat at once, is kept on the chat (`chosen`) and applied whenever its agent starts again, lifts a usage limit that stopped it, and is kept for the next start of a chat that is not running. Another AI tool in the picker (the one it is on, then the other tools set up on Subscriptions, in their order; the model a moved chat starts on is its tier's to say) moves the same chat there, from Relay's notes. A pick the tool will not take is one line in the chat naming what to pick instead | `SessionManager.setOption`, `moveChat`, `applySettings`; the choices: `toolChoices` in `webview/app/chat/Composer.tsx` | The chat's picker (`session.setOption`, `session.move`) |
| One error, said once: a refusal the chat already says in a line of its own (`said_in_chat`) is not said again above the message box | `problemOf` in `webview/app/feedback.tsx` | Every screen's `Feedback` |
| What an agent can read back of its own chat: what the owner wrote, what it answered, its questions with their answers and Relay's notes; by words, or the latest before it was started fresh; never steps, thoughts or what Relay keeps unseen | `chatHistory` in `src/runtime/sessions/history.ts` | The `chat_history` tool |
| Whether a test run counts as a verdict (passed, failed) or never started | `couldNotStart` in `src/runtime/checks/Checks.ts` | The check's record, the review's verdict, adding work, the job's graph |
| How adding a slice's work stands: waiting its turn, being added, or why it was not | The run's `landing`, set by `Runtime.land` (`waiting` at once; one go per job) | The slice's record (`SliceRecords`) |
| What a copy still holds that is not in the project (never `.relay/`; with its branch already merged, only what was left after) | `unmerged` in `src/runtime/worktrees/Worktrees.ts` | Removing a copy, Library › Git's leftovers, bringing in a job copy left by an older version (`bringInJobCopies`) |
| Whether a project's plan is in Relay's store or in its files, and what the plan says either way | `PlanRows.moved` (`plan_projects.moved_at`) in `src/runtime/plan/PlanRows.ts`; read by `loadWorkspaceRoadmap` and `readSliceSpec` in `src/roadmap/Roadmap.ts` (the store: `roadmapFromStore`; files: `roadmapFromFiles`); moved only by `PlanStore.move` in `src/plan/PlanStore.ts`, when the two readings are identical | Everything that shows or uses a plan: `PlanService`, the agents' tools, the engine's own reading of a slice's plan |
| Where a change to a plan is written | `planFiles` in `src/roadmap/PlanFiles.ts`: the files, or for a moved project the store's rows (`PlanStore`), with one set of edits and refusals for both (`RoadmapEdit`, `agreeSpec`, `tickSliceChecklistItem`) | `milestone_save`, `slice_save`, every slice Relay saves itself, ticks, agreeing, deleting |
| What a moved project's plan pages hold, and whether one was changed by hand | `PlanStore.writePages` (the rows' own words under Relay's first line; `plan_exports` holds each page's fingerprint as last written) | The records' pages; the note that says a page was written over |
| `.relay/`: where it lives, who writes and commits it | `keepRelay` and `relayOut` in `src/runtime/worktrees/Worktrees.ts` | Every write of a plan, knowledge, receipt or agent file; a job's commit and merge; making a copy |
| Which chats are at work, as rows | `chatsAtWork` in `src/shared/needs.ts` (a slice's own chat is shown as its slice; the project's own chat is the conversation beside the rows) | The Project page's "Working now" |
| What happened to a slice, in order, under which step and try, and who did it | `activityOf` in `src/runtime/board/activity.ts`, from the engine's records (the slice's events, its jobs' tasks, goes, reviews and what each check found, test runs, evidence and `file_changes`); a check's step is headed with its size ("Check: Small", "Check: Normal · round 2") | The slice's Steps tab (grouped by `stepsOf`) |
| Which slices and agents changed a file, when and why | `fileHistory` in `src/runtime/board/activity.ts`, from `file_changes` | The file viewer's History tab |
| What a slice's agent at work is doing this minute | `liveStep` in `src/runtime/board/activity.ts`, given on the slice's record as `live` | `sliceProgress` (below) |
| How a slice at work is going: its stage (its builder fixing the check's findings is still the check, fixing failing tests still the tests), what is being done in it, and when its build began; no "usually takes" | `sliceProgress` in `src/runtime/board/progress.ts`, given on the slice's record as `progress`; said by `progressOf` in `webview/app/shell/model.ts` (the stage in `standingOf`'s word, the elapsed time) | The Project page's Working rows ("Check · Coder: fixing 2 findings · 4 min") and the slice's own page. Never the Board's card: a card keeps its height (its tag, number, title and how it stands) |
| A done slice as the owner is shown it: what it does now (its builder's `doesNow`, kept on the record), its proof in a line, where it is ("Live in your running product" while the product runs from the project, else "In your project"), whether the owner has opened it since, and the backup of their data taken just before it was added | `Runtime.delivered`; the proof by `proofOf` in `src/runtime/board/delivered.ts` (covering tests, the run on the final code, the checks as ruled, who checked it and what was fixed); opened by `SliceRecords.seen`, in `delivered_seen`, when its page is opened. Given on the plan's slice as `delivered` | The Project page's Done rows (the sentence, the dot), the done card on its Overview, Revert's data question |
| How slices are linked: the done slice one follows (Request changes) or reverts (Revert), and those that follow or revert it | `linksOf` in `webview/app/shell/model.ts`, from the plans' `follows:` and `reverts:` (on the plan's slice as `follows` and `reverts`) | A quiet link each on the line under both slices' page bar ("Follows 01 · …", "Followed by 04 · …", "Reverted by 05 · …"); a done slice with a revert has no Revert |
| What a Revert does in its copy | `Runtime.revertIfAsked`, as the copy is made (`RunFolders`' `prepared`): `revertIn` in `src/runtime/git/revert.ts`, `git revert --no-commit` of the commit recorded when the slice was added, with `-m 1` for a merge; a clash is left marked for its builder. The owner's data goes back (`restore-data:`) in `Runtime.sliceEnded`, once, when the revert is in | The revert slice's build ("Revert <title>", its one check that the project's tests pass) |
| Who changed a file of a slice and why | `FileChanges.reasons` in `src/runtime/slices/FileChanges.ts` | The slice's one commit, its Changes tab |
| How big a check a slice gets (small, normal, ui, risky) | `riskOf` in `src/runtime/review/risk.ts`, before the build from its lanes and after it from the change (the higher counts); a slice not built yet is sized from its lanes by `Runtime.plannedCheck`, and the plan gives each slice one `checkSize` | The review loop (who checks it), the slice's record (`tier`), the `CheckBadge` on the Board's cards, the Roadmap's boxes and the slice's page |
| Whether a check says the project's whole suite passes ("The project's tests pass", id `suite-green`), and so is proved by Relay's own passing run, not by one covering test | `isWholeSuite` in `src/runtime/review/ReviewLoop.ts`, applied by `ReviewLoop.proven` | The builder's task (it names no covering test for it), the check's ruling, the slice's Evidence and its proof line |
| Where each point a check raised stands (open, fixed, disputed, dropped) | `ReviewLoop` (`answered`, `raised`), in `review_findings`; `loopVerdict` counts a reviewer whose musts are all settled as approving | The loop, the receipt, the slice's failure (`sides`), its Activity |
| When the full test run is timed (idle, at most once a day, again after a milestone is done), and whether it is over its budget | `FullRuns` in `src/runtime/checks/FullRuns.ts`, in `test_runs`; the command is `full-check-command:` in the rules (`resolveFullCheck`), else the check command | Settings › Tests; over budget, the one Side Request it files |
| Whether a project is offered, once, to have its tests set up | `offerTests` on the plan (no test command found, or on the new core a baseline of "installs and has no tests"; not yet answered) | The note Relay leaves in the project's chat (see Relay's notes, above): never a need |
| Which idle chats are closed to free their AI tools' memory: a helper whose own step has ended (a reviewer that gave its verdict, while its job goes on); a chat idle for 30 minutes; past the 5 most recently used **across the whole app**, the rest (the project's own chat is not counted among the five, and is closed only for sitting idle). A knowledge check's chat is closed the moment its work ends. A slice built by the new core starts no Lead: its chat is written with its agent not started, and starts only when something needs it (a re-plan, a question to it). Never one with a reply running, a message waiting or a question open, one in charge of an open job, or a helper on its task | `idleToClose` in `src/runtime/sessions/idle.ts`; who is spared by `SessionManager.trimIdle` and `Runtime.trimRules`; the app's one limit by `warmToClose` in `src/app/warmChats.ts` (each engine says what it keeps warm, `Runtime.warmChats`; the main process tells each which to close, `closeWarm`); `Upkeep.begin`; `SliceRuns.start` (`quietLead`) | The app's engines, every minute. A closed chat keeps its history; a message or mail starts it again |
| When usage is read without being asked: on its 5-minute timer only by the project that reads for all, while the window shows or an agent works, and at once on coming back to the window when over 15 minutes old; after a reply, once no reply has ended for 30 s and nothing works; at once when a reply is cut off by a limit. **Models are never read on a timer** (reading them starts each AI tool): only when a place that shows them is opened (Subscriptions, the Agents page, an agent's editor, a chat's picker) and the newest reading, this project's or one another project shared, is over 15 minutes old, when a tool is added or moved to another version, and on request; the card says when they were read | The timers and `modelsWanted`: `watchReadings` in `src/app/engine/readings.ts` (the main process says whether the window shows, `tellAttended`; those places ask by name, `useWantModels` and the `wantModels` message, never by watching `subs` or `team`, which the project page does all the time; how old the reading is: `Runtime.offeredAt`). After a reply and on a cut-off: `Runtime.readUsageWhenQuiet` and `onUsageLimit`. How often a tool is really asked: `UsageService.refresh` (once a minute; on the timer not within 5 minutes of the tool saying its own figures, unless its full reading is 15 minutes old) | The app's engine; routing and Subscriptions read `UsageService.list`; the card's "read … ago" (`modelsReadAt`) |
| How an AI tool is started: an exact npx package npx already has (Claude Code's default, `npx @agentclientprotocol/claude-agent-acp@0.113.0`) is started straight from its own program with node, at that exact version; any other command (the owner's own) as it is set; with no such package at hand, through npx | `directLaunch` in `src/config/directLaunch.ts`, in `launchFor` | Every agent's start |
| Where an agent or a tool process starts: the project folder, a build copy, or an empty folder of Relay's own (`relay-probe` in the system's temporary folder). Never the home folder, the disk's root, or a folder macOS guards itself (Documents, Desktop, Downloads, Pictures, Movies, Music, iCloud's), and never none; a project the owner keeps inside one is worked in where it is. Relay itself reads under the home folder only `~/.relay` and the dot-folders it needs; a knowledge topic's `include` that points into a guarded folder outside the project is not read | `workingFolder`, `unsafeToWorkIn` and `inGuarded` in `src/runtime/processes/workingFolder.ts`; used by `NodeProcessSpawner.spawn` (every process) and `AcpAdapter.open` (the folder an agent's session works in); a probe's folder in `subscriptions.ts`; `loadKnowledge`'s includes | Every agent, probe, usage reading, knowledge check and command Relay starts (macOS asked "Relay would like to access files in your Documents folder" for an agent started in the home folder) |
| Relay never asks for the macOS keychain: Chromium is given a stand-in keychain (`use-mock-keychain`), set before the app is ready. Relay uses no cookies and no `safeStorage`; its window loads only its own pages, whose local and session storage Chromium does not encrypt; any token Relay keeps is in its own files | `keepOffKeychain` in `src/app/main/keychain.ts`, called first in `src/app/main/main.ts` | The installed app (an ad-hoc signed build gets a new code hash at each install, so the keychain asked again after each) |
| What the lists of chats read of a chat: what it was first asked is kept on the chat once (`first_line`, its first 400 characters, and `first_at`), never read from its first message again; of the chats marked done, only the 12 most recent (all the list shows) and any that asks something again are read at all. The Dashboard is made again on a chat's state, a question, a turn or a job: never for each tool call or word of a reply. The plan is made again only on the tables it is read from. How full an agent's memory is (`runner.context`, at each reading of its use) is a chat change of its own kind (`context`): only the chat shows it, and neither the plan, the Dashboard, the project's chat nor the plan's settling is made again for it | `JournalStore.upsertItem` (migration 64); `buildDashboard` (`journal.asking`); the `dashboard` and `plan` views in `src/plan/views.ts` (`PLAN_TABLES`, `contextOnly`); `JournalStore.setRunnerInfo` (`kind`) | Home, the agent list, Needs you; the plan's screens |
| Whether an exchange of a chat is drawn again: only when it was made from other items or revisions (`Exchange.sig`, written by `exchangesOf`), its agent or folder changed, or (only where it shows them) its helpers, builds or slice cards changed. Never because another reply grew | `sameExchange` in `webview/app/chat/Exchange.tsx`; the chat hands each exchange actions that always do the latest thing (`exchangeActions` in `ChatView.tsx`) | `ExchangeView` (the app's chat) |
| Who helps in a chat, as the chat holds it: read in one go, one change of state, and none when it says what it said; the job only for a chat in a tab of its own | `readHelping` and `keptHelping` in `webview/app/chat/model.ts` | `ChatView` |
| The time now, for what prints "4 min ago" on Relay's own pages: one clock, read again every 20 seconds, handed to the pages that print a time. The window itself reads no clock, so a tick draws those pages only. One exception: the adding screen counts its clock and step times up each second while something on it is under way (`useTick` in `webview/app/shell/Adding.tsx`) | `ClockProvider` and `useClock` in `webview/app/ui.tsx` (a page given a `now` uses that one: a test, a mock-up) | The Project page, the slice and milestone pages, Earlier chats, Run, Git, Subscriptions, a slice's card in a chat |
| What a knowledge topic's file is called in its list: its first markdown heading (`#` to `###`) in plain words; else a name from its file name ("role-frontend.md" → "Role: frontend", "current-state.md" → "Current state"); two with one label get their folder after it. Never its first line, never raw markdown | `fileLabels`, `titleOf` and `nameFromFile` in `src/shared/knowledgeLabels.ts`; given on each file as `label` by `topicFileRows` (`src/team/TopicEdit.ts`) | The topic's page (`TopicRead`: the list of its files) |
| Where a link in a knowledge file goes: the web (the browser); another file of the topic (shown in its place); a file of the project or of its records (Relay's viewer, to read); a file that is not there ("missing", as words with a small mark); or nowhere (a place in the page, a folder, a file outside the project: its words). A relative link is read from where the file is, then from `.relay/knowledge/<topic>/` in the project, then from the project's top folder, then from there without its leading "../" | `resolveTopicLinks` in `src/team/TopicLinks.ts` (`host.knowledge.links`); acted on by `linkActions` in `webview/app/cockpit/TopicEditor.tsx` | The topic's page (`TopicFile`, `Markdown`'s `plainLinks`) |
| What an open chat reads as a reply streams: only the items written at or since its newest one (`afterUpdatedAt`), put onto what it holds, where an item, a turn or the session that did not change stays the same object. The whole chat when it is opened, and again whenever what it holds does not add up to the engine's count of items and sum of revisions (`total`): every write of an item raises one of the two | The engine: `session.transcript` (`JournalStore.listItemsSince`, `itemTotals`). The window: `mergeTranscript` in `webview/app/chat/transcript.ts` | `ChatView` |
| What the app's chat is sent of a step (a tool call): its title, kind, state, where, and the few words of its input a line is drawn from; never what the tool was given in full or gave back | `slimItem` in `src/shared/slim.ts`, asked for with `slim` on `session.transcript` | `ChatView` inside Relay's window (a chat in a tab of its own reads steps whole) |
| When the owner's message is in the chat, and when it is sent: written at once (the turn `queued`, the chat `starting`) whether or not its agent is running; sent the moment the agent is live and set up (its model chosen), in the order written. A new chat with a first message is made the same way (`session.start`). A chat that failed or was cut off is the owner's to resume: a message to it is refused | `SessionManager.sendWhenLive` and `openWith` (`record` writes, `wake` starts, `sendWaiting` sends); `startRunner` sends what waited when it is live | `session.send` and `session.start`; the chat shows the message as "Waiting to send", and no "queued message is waiting" while it starts (`chatStatus.held`) |
| A start that fails while a message waits for it: tried once more by Relay first (not a sign-in, not a conversation still in use); then said on the waiting turn, with how often it was tried and why (`unsent`, `tried` on the notice), and the message is kept. Put away once the message has gone | `SessionManager.startRunner` (the notice), `sendWaiting` (put away); the words by `noticeSaid` in `webview/app/chat/Exchange.tsx` | The line under the waiting message; the message box's Resume starts the agent again and the message goes |
| The chat to show for a slice ("Open its work"): the chat of whoever is in the middle of a reply for its job (the builder while it builds or fixes, a reviewer while it is checked, else the agent in charge); else the one that last wrote something the owner can see; else none, and then there is no button. Relay runs a slice's build itself, so the agent in charge's chat is offered only once it holds something | `workChat` in `src/runtime/board/workChat.ts`, given on the slice's record as `workChat` | The slice's page: its bar, and its "Waiting on you" box |
| Whether a chat holds anything the owner can see: a message, a reply, a step, changed files or a question that was asked. Never a notice alone, a hidden item, or a permission Relay settled by itself | `JournalStore.lastShown`; said on each chat of `sessions.list` as `shows` | Earlier chats (`chatRows`: a chat with nothing to show is not listed), `workChat` |
| What becomes of an AI tool's permission request: one of Relay's own tools (however the AI tool names it: "relay: roadmap_status", "mcp__relay__roadmap_status", "Run mcp_relay_roadmap_status") is allowed at every level, for the rest of the chat where that is offered, and is never a question for the owner; otherwise Read only is refused what changes files, and every shell command that is not plainly one that only reads (`readsOnly`: `ls`, `cat`, `grep`, `git log`, `find` without `-delete`, `sqlite3 -readonly` and the like, with no redirect that writes; a compound command is read as the commands in it, so `for f in *.md; do echo "$f"; head -n 45 "$f"; done`, `while read … done < list`, `if … fi`, `;`, `&&` and pipes into `head`, `grep`, `wc` or `sed -n` read, an input redirect's file read as the shell reads it, quotes and all, so no quote in it hides a command after it; `mv`, `rm`, `find -delete`, `> file`, a script, Blender are refused), and allowed the rest this once; Auto is allowed, Asks is a card. Only Asks is ever a card: at every other level Relay answers every request itself, at once, even one offered nothing that allows (withdrawn, `no_way_to_allow`), and even while the chat is still being started; what it settled, allowed or refused, is marked `automatic`. A refusal is the tool's own "no" (`reject_once`), never a cancel. Each request is answered exactly once: a step the AI tool ends while its request still waits (Antigravity cancels the steps of a reply it gives up on) is answered there and then as refused, and its card withdrawn, so no later click reaches it. The owner's next message never answers a permission request, in the engine or as the chat draws it ("↩ Answering"). A write outside the project, which no check after the reply sees, is stopped here or nowhere | `decide`, `readsOnly` and `relayTool` in `src/runtime/sessions/access.ts`, applied where requests arrive (`SessionManager.sinkFor`; the command from the request's `rawInput`, `PermissionRequests`; a step ended while asked: `PermissionRequests.stepUpdate`); `exchangesOf` in `webview/app/chat/model.ts` (what the owner's message answers) | Every chat, on every AI tool |
| When Relay carries a reply on by itself: its AI tool ended it on an error of its own, said as the reply's text with the turn said to have ended ("⚠ agent executor error: expected pending tool step at index 64, got status CORTEX_STEP_STATUS_CANCELED"), or it ended without a word right after Relay refused a step (Antigravity set to request review stops a reply on any refusal). The tool's text is kept unseen; one plain line says what happened ("Antigravity hit an error of its own and stopped this reply · Lead carries on."); and the same chat is sent, once, what happened and what it was asked (a refused step: that it is Relay's rule, not the user's no, and to read another way). Stopped so again on the reply Relay carried on: the line says so ("… again. Send a message to carry on.") and nothing more is sent. Never a reply the owner stopped or a chat of Relay's own; a helper on a task (whoever runs the task carries it on), a chat where the owner's message already waits, or one whose agent has asked the owner something: only the line | `toolErrorIn`, `carryOnSaid` and `carryOnAsk` in `src/runtime/sessions/toolError.ts`; `SessionManager.carryOnAfter` (the carried-on message marked `carryOn`) | The chat's line (`carry_on` notice); the agent's next turn |
| Which AI tool a chat runs on when its agent was moved to another tool since the chat was made (and the chat was not routed on purpose): the agent's tool as it is now, the one its runner is started on (`launchFor`). The chat moves first, before its dialect, its read-only hold or its usage read its tool: its tool is set, what the old tool offered is dropped, the old tool's conversation is not asked for, and a chat with a conversation starts from Relay's notes of it. One line says so ("Coder now runs on Antigravity, not Claude Code: …") | `SessionManager.followAgent`, from `launchKindFor` (the same config as `launchFor`, in `src/plan/runtimeDeps.ts`) | Every chat as it starts again: after a restart, a stop or a close |
| Which AI tool a chat that may only read runs on (Lead, any chat in the project folder, a reviewer): never one Relay cannot hold to read only. For standard Antigravity (`agy acp` without its own `--cli_dir_name`), Relay starts read-only and ask chats with `--cli_dir_name relay-read-only`, backed by `~/.gemini/antigravity-cli/relay-read-only/settings.json` set to `"toolPermission": "request-review"`, so Antigravity asks before every edit and shell command while leaving the owner's own `settings.json` (even `"always-proceed"`) untouched and sharing their sign-in and conversations (verified on agy 1.5.21, 2026-12-01). Where Antigravity cannot be isolated (a custom wrapper, a custom `--cli_dir_name`, or an unwritable folder) and its own setting is `"always-proceed"`, it moves to the next option that can be held, with one line ("Lead runs on Claude Code here: Antigravity cannot be kept read-only"), and Health says why; with none, or only one out of usage, it is not started and the line says what to do | `SessionManager.holdToReadOnly` (the access by `accessOf`; the options by `nextRouteFor`; `keepsReadOnly` and `adapterFor` from the Runtime); `canIsolateAntigravityReadOnly`, `ensureAntigravityReadOnlySettings`, `isolateAntigravityReadOnly`, `antigravityToolPermission` and `antigravityHoldsReadOnly` in `src/runtime/acp/dialects/antigravitySettings.ts` | Every chat as it starts, a new one or one continued; Health |
| A slice's result in a job's chat (one line when the job's slice is done or failed: "Done. Merged into … as …", or "Failed … Try it again, or stop it?"). A failure is cleared by a later job of the same slice that merged it, a mark-done, or a later failure (whose own line then stands): it stays, quiet, as "Failed in this job; built again later and merged as …" (state `superseded`, the failure's words kept as `failed`), never red with its "Try it again". Cleared at each sync of slices done in the last week, so a card left from before this rule is cleared too; each job's card once | `Runtime.sliceEnded` (writes it), `Runtime.retireSliceResults` (from the `supersede` dep of `SliceRecords.sync`, and from `sliceEnded`) | The job's chat (`Exchange`, `Items`) |
| A slice's question: ONE question. Which slice a question is about: one asked in a slice's job (its builder, its reviewer) is that slice's; one asked anywhere else is a slice's only when it names it (`slice`) or its words name it while that slice's job has a question open. Lead asking it again asks nothing new: it is told who asked it, and the card is shown in its chat linked to the same question (`linkedTo`). Answered wherever it is shown, it is answered everywhere and the agent that asked gets the answer; two records of one slice's question (old data) are answered together. A slice stopped, put back to Planned or merged has its open questions withdrawn from every list and card, with one quiet line in the asking chat; at the engine's start those of slices already stopped, merged or Planned are withdrawn too | `SliceQuestions` in `src/runtime/slices/SliceQuestions.ts` (`sliceOf`, `repeats`, `twins`); `Orchestrator.askUser`; `SessionManager.showQuestion`, `answer` (`answerTwins`) and `withdraw`; `SliceRecords.set` and `putBack` (`questionsEnd`), `Runtime.withdrawSliceQuestions` and `withdrawStaleQuestions` | `ask_user`, every question card (the Project chat, the right-hand bar, the slice's drawer, the Board), the dashboard's list (a linked card is never a second thing in it) |
| Whether a chat that stopped with a problem or was cut off is asked about in Needs you. Not when it was left as it is (settled: `runner.settledAt`, kept on the chat, said in it in one quiet line). Not when it is a helper (a parent or a dispatch) whose job has ended: its run completed, failed or stopped, or the chat it helps marked done (or, for a helper of no job, closed), or its slice stopped, merged, put back or deleted. Cleared by: a stop, merge, put-back or delete (`endSliceQuestions` settles the slice's failed helpers, "Its job ended, so it was left as it was."); the run ending or the helper failing after it ended (the engine's change watch); restart (swept at start); anything that moves the chat on later (a resume, a new failure) makes it count again | `settledChat` and `helperJobEnded` in `src/runtime/board/dashboard.ts`; `Runtime.settleChat`, `settleIfJobEnded`, `endSliceQuestions`, `withdrawStaleQuestions`; the words in `DISMISS` (`src/shared/needs.ts`) | Needs you, the dashboard's list, the counts |
| Dismissing a card in Needs you: every card that is a question, a decision, a chat that has a problem or one that was cut off has a quiet "Dismiss" (the kit's small quiet button, never the main one). A question or a decision dismissed is cancelled everywhere it is shown, and its agent is told "The owner dismissed this question."; that is the owner's alone. A problem or cut-off chat dismissed is left as it is (settled), with one quiet line; Lead may do that too (`needs_dismiss`), never answer or dismiss a question for the owner. Every word of it is in one place | `DISMISS` in `src/shared/needs.ts`; `Runtime.dismissNeed` (`needs.dismiss`), `SessionManager.dismiss` (an own question told through `deliverOwn`), `Runtime.settleChat`; `needs_dismiss` in `src/runtime/orchestration/tools.ts` (`OWNER_ACTIONS`) | Needs you's cards (`chatNeeds`, `homeActions`, `ActionCards`, `QuestionCard`) on the Project page and Home |
| Which chats Lead's `chat_manage` reaches: the project's chats, and the helpers of Lead's own chats and of the project's slice jobs, each marked with who started it. Closing a chat that stopped with a problem or was cut off (no agent to close) leaves it as it is | `chatsOf` in `src/plan/leadActions.ts`; `session.close` in `Runtime` (`settleChat`) | `chat_manage`'s list and actions |
| A milestone's short tag ("M5"; "Side" for Side Requests, never numbered): given once, the first time the milestone is seen, as the next number after every number ever given in the project (a project seen for the first time is numbered in its roadmap's order), and kept. Never changed or given again when milestones are reordered, added or removed. An id that is already a short tag ("M1") is the tag, and its number is taken | `MilestoneTags` in `src/runtime/slices/MilestoneTags.ts` (table `milestone_tags`); the plan gives each milestone its `tag`, read by `tagOf` in `src/shared/sliceTag.ts` (re-exported by `webview/app/shell/model.ts`, with a slice's number, `numberOf`) | The Project page, the Board, the Roadmap, a slice's row and a file's History, the removal drawer |
| Which milestones the Roadmap draws as one line: a finished one (`milestoneDone`) the owner has not unfolded, and one with no slices yet. What is unfolded is the window's own memory, by project, for the session | `mapLayout` in `webview/app/shell/Roadmap.tsx` (the kind of each band); the shell keeps what is unfolded (`UNFOLDED` in `Shell.tsx`) | The Roadmap's canvas |
| Where the Roadmap's arrows go: out of a slice at its right edge, down or up the gap between two columns, across a column only through a gap between its boxes (or above its first, below its last), in at the left edge; arrows that share a gap, or a side of a box, are spread apart. Never over a box other than its own two | `mapRoutes` in `webview/app/shell/mapRoutes.ts` (with the canvas's sizes; `pathOf` rounds the corners) | The Roadmap's canvas (`RoutedEdge`) |
| Where the Roadmap opens: at 100% on the milestone under way (the first with slices not all in; else the next to plan; else the last), what is above it in view when both fit | `openedOn` and `readingAt` in `webview/app/shell/Roadmap.tsx` | The Roadmap as it opens, and "Milestone" beside the zoom |
| Whether Relay's new core is on for a project, and its main branch | `NewCore.on` and `NewCore.mainOf` in `src/runtime/core/NewCore.ts` (`project_state`, key `newCore:<folder>`); first said by `decideDefault` | Everything below; Settings › General ("Relay's new core"); the plan's `core` |
| Whether a chat may change files in the project folder (new core: never) | `NewCore.looksOnly`; what is put back after a reply by `watchFolder` in `src/runtime/core/seal.ts` | `SessionManager` (the chat's access level, the check after each reply), the AI tool's own mode, Relay's tools (`readOnly`) |
| How a slice's work reaches the project folder (new core): the folder put right, outside changes committed, the merge worked out and tested in a merge copy, the folder moved forward in one step | `mergeSlice` in `src/runtime/core/merge.ts`; for a slice of the pipeline, Relay's code only under the lock (`Runtime.landPipeline`); for any other job, who is asked when it does not go through, `Runtime.landCore` | `Runtime.land` (the run's `landing`, as before) |
| The merge lock and the order of the merge queue: one merge at a time per project, first come first served (a milestone's merge in the same line), one that comes back joining at the back; never held while an agent works (it is joined only once no agent works in the copy and the commit message is worded) | `Runtime.land`, `inTurn` (`mergeQueue`), `quietCopy`, `subjectFirst` | Every merge; the waiting slice's `waiting_lock` events (`Pipeline.waited`) |
| What a slice does when its merged result fails or clashes: run once more on the same tree (passing: merged, with the flaky note), else it gives the lock back at once and goes back to Building in its own copy with main brought in (failing tests named, or the clash left marked), then its tests and the back of the queue; `LIMITS.gaveWay` goes, then the one question | `Runtime.landPipeline` (the rerun, `flakyNote`, `gaveWay`); `Pipeline.giveWay`, `backInCopy`, `buildBrief`; `gaveWayOf` | The slice's list (`merge` step `gave_way`, "merge: gave way (its merged result failed) · back to building"), its line (`progressOf`) |
| How many of Relay's own test runs run at once on this computer, across every project, and who waits for whom | `SlotQueue` and `runsAtOnce` in `src/runtime/core/testSlots.ts`, kept by the app's main process (`tests.runsAtOnce`; 0 is one on 12 cores or fewer, two above); each engine through `EngineTestSlots` | `Pipeline.inTestSlot` (a slice's tests, a merged result's), the baseline's test step (`NewCore`); the waiting slice's line and `waiting_slot` events |
| What was changed in the project folder outside Relay, and what Relay did about it | `tidyFolder` in `src/runtime/core/merge.ts` (`commitOutside`, `putRight`, `unstageRelay` in `core/folder.ts`), recorded in `git_actions` | The plan's `core.outside` (the Project page's quiet line), Library › Git |
| Whether a project's git hooks run for Relay's own commits (new core: never) | `hookless` in `src/runtime/core/folder.ts`; `Worktrees.hookless` for a build copy | Every commit, merge and checkout Relay makes in the project and its copies |
| Whether `.relay/` entries left in a project's index are Relay's leftovers (the commit checked out no longer holds `.relay/`) | `unstageRelay` in `src/runtime/core/folder.ts` | The app's engine at every start (`NewCore.unstageLeftovers`), the merge's step a |
| What becomes of each file in a `.relay/` folder found in a project, which always goes: removed (the records have it, the same or newer), taken into the records (one of Relay's own settings files, newer in the project), or moved into the records under `kept-from-project/` and said | `removeLeftoverRecords` in `src/app/engine/records.ts`; the note by `keptSaid` in `src/shared/core.ts` | The records' move, at every start; a note in the project's chat (`sayFolder`) |
| The message of a commit Relay makes in a project: its type, its subject, and what the project's own rule says of it | `fitMessage`, `typeOf` and `subjectOf` in `src/runtime/core/commitMessage.ts` | `Runtime.sliceSubject` (the merge, a pull request's commit), `commitOutside` and `putRight` in `core/folder.ts`; `Worktrees.messageFor` for a project the new core is off for (a message its rule refuses is first given that form, as `chore: …`, before any agent is asked to reword it) |
| The command a project's builds are tested with, wherever something is said or decided from whether it has tests | `Runtime.testCommandOf`: the recipe's on the new core once its baseline has run (`NewCore.testCommand`), else `resolveProjectCheck` | The plan's `check`, `plannedCheck`, the set-up item "Tests" (`inspectProject`, `proved`) and its note |
| The Docker Compose project name of a copy, and when its containers are taken down | `composeNameOf` and `composeDownCommand` in `src/runtime/core/compose.ts` (the copy's name, and every project started from inside its folder); `NewCore.envFor`, `agentEnv`, `containersDown` | Every command run in a copy, every agent started in one; a command that ran too long (`ShellCommandRunner`), a silent agent ended, a slice stopped, a copy removed |
| What a backup of the owner's data that could not be taken means for a merge | `ProductRuns.backupBeforeMerge` (`isRunning`, which is the one rule of whether the product is up, `standing`; `BACKUP_TRIES`) | The merge's `beforeMove` in `Runtime.landCore`, with a note of the slice's event list; a merge of a project the new core is off for (`Runtime.land`: its goes one after the other, since nothing there tries a held merge again, and what was not backed up as a line of the Git page, `no_backup`) |
| How far along a check that a project can be built is | `checkingSaid` in `src/shared/core.ts`, from the baseline's `doing` (`NewCore.at`: copy, give, install, test) | `readySaid` (Settings › General, and the Project page's top line while a first check runs), `heldToBuild` and `waitsToBuild` (a waiting slice's line), the adding screen |
| What the lists of chats read of a chat: its open questions, its summary, what was first asked, the step of a running reply, each by an index and never the chat | `JournalStore.openQuestions`, `firstOfKind`, `lastOfKind`, `lastDoneInTurn` (index `items_kind`, store migration 62; `items_turn`) | `buildDashboard` and `nowItems` in `src/runtime/board/dashboard.ts`; the plan (`planningNow`), the pipeline, the orchestrator |
| Which store changes make a view again, and how soon after a slow one | `tables` and `unless` of its `ViewDef` in `src/plan/views.ts`; `REST` in `src/runtime/views/ViewHub.ts` (not sooner after it was made than three times what making it took) | `ViewHub.changed` and `soon` |
| Whether a window's views are kept up to date: only while a window is shown (visible and not in the Dock, whatever the agents are doing). While none is, a view only windows watch is not made for a change, a topic or its timer; it is marked behind and made once, sent as what changed, when a window is shown again. The engine's own watches (the Dock's count, notices) always go on | `tellShown` in `src/app/main/main.ts` (on show, hide, minimize, restore and each engine coming up); `ViewHub.setShown` and `kept` | `ViewHub.soon`; a window's watches (`{ window: true }`, engine `main.ts`) |
| A project's recipe (new core): how it is installed and tested in a copy, what a copy is given, its ports and data | `recipeFromManifests` in `src/runtime/core/recipe.ts`, else an agent's, confirmed by Relay's own run (`NewCore.runBaseline`); kept on the baseline's record | Every copy (`NewCore.prepare`), every test run (`NewCore.testCommand` in `Checks.run`), the merge copy |
| Whether a project is proven buildable (new core): its one baseline record | `NewCore.runBaseline`, in `baselines`; when it is run again by `NewCore.due` (`recipeInputs`) | `NewCore.holds`, the plan's `core.baseline` |
| Why a slice does not start for want of a baseline, and the project-level need that says so once (`set-up`) | `NewCore.holds` and `NewCore.view` (`core.need`); the slice let through to put it right by `NewCore.exempt` | `SliceRuns.start` (the engine's refusal), the plan's `buildOne` |
| Whether a project is ready to build, as one line; the note that says it is not; and the line of a slice that waits for it | `readySaid`, `notReadyNote` and `waitsToBuild` in `src/shared/core.ts`, from the plan's `core` | Settings › General (`ReadyRow`); Relay's note in the project's chat (`suggested`, `host.note.act` in `src/plan/screenRequests.ts`: "Ask Lead to fix it", "Check again", "Not now"; closed by itself when it passes); the plan's slice `line` (`milestoneView`) |
| What Relay did in the project folder by itself, as it is said afterwards: outside changes committed (once for each commit), the folder put right | `outsideSaid` and `putRightSaid` in `src/shared/core.ts`, from `core.outside` and the `folder_put_right` lines of `git_actions`; left once each by `sayFolder` in `src/plan/screenRequests.ts` | Notes with no buttons in the project's chat |
| How a slice whose pull request was merged on the remote reaches the project folder: from the remote, never by merging its branch here | `Runtime.landFromRemote`; `moveToRemote` (new core) and `pullForward` (otherwise) in `src/runtime/core/update.ts` | `Runtime.land` (the run's `landing`); when it cannot be done, the slice's reason and a note in the project's chat |
| Where a slice of the new core is: one of six states, read from its event list | `stateOf` in `src/runtime/core/sliceLog.ts` (table `slice_log`); the old `state` column by `shownAs` | The slice's view (`core.state`), `SliceRecords.where`, every screen through the record |
| What holds a slice of the new core where it is, and what Relay will do or needs | `heldOf` in `src/runtime/core/sliceLog.ts` | The slice's view (`core.held`, its `detail` and `progress`), the Board's Failed column (held as `owner`), Needs you (the one question; none for a pull request that was closed) |
| A slice's tries (new core): times nothing was changed, failed test runs, the round of its check, re-plans | `triesOf`, with `LIMITS`, in `src/runtime/core/sliceLog.ts` | The pipeline's moves (`afterNoChange`, `afterTestsFailed`, `afterChanges`, `nextAsk`, `noVerdictIs`), the slice's view |
| A slice's proof line, its times and its one-line progress (new core) | `proofOf`, `timesOf` (merging counted on its own; how long it waited for the merge lock and for a test slot, from its `waiting_lock` and `waiting_slot` merge events), `progressOf` (a wait that lasts is said first: `waitLine`) in `src/runtime/core/sliceLog.ts` | The slice's view (`core.proof`, `core.times`, `core.line`); a done slice's card and pull-request description (`Runtime.delivered`, `describe`); its receipt (`SliceReceiptFacts.pipeline`); `roadmap_item`. No check of such a slice is ruled on one by one |
| How each acceptance check of a slice stands, and the count on its card. A slice of the new core is reviewed as a whole (the `verdict` tool), so every check stands as its check does: "Checked in code review" once the round its code came from was approved, with who approved it; "Being checked" while it is; "Not met" while a finding of a reviewer who asked for changes names it (its id, or "check N"), until a later round approves; else "Not checked yet"; "Not reviewed" when it went on without one. Never under way once merged; the checks' heading on its Overview and the card count "N of M checked". Any other slice: its own ruling and evidence, "N of M met" | `reviewOf` in `src/runtime/core/sliceLog.ts` (`core.review`); `checkStandingOf` and the count `checksCounted` in `webview/app/shell/Slices.tsx` (`checkStanding` for the old path) | A slice of the new core: its Overview (`CheckList`), on its page and in its drawer. One of the old path: its Evidence tab (`Checks`). Both: its card in a chat (`SliceCard`) |
| Whether a slice has an Evidence tab: only one whose record is of the old path (no `core`), and one not built yet in a project not on the new core. A slice of the new core has none: its proof is its reviewers' verdict and Relay's own runs of the tests (its Steps), and its checks are on its Overview. A tab asked for that it does not have opens its Overview (decided for the owner 2026-11-30) | `hasEvidenceTab` and `sliceTabsOf` in `webview/app/shell/Slices.tsx` (the project's `core.on` handed in as `coreProject`) | The slice's page and drawer (`SlicePage`): its tabs, and where its checks are |
| Which tasks of a slice's plan are done: ticked in the plan, ticked by its builder as it went (`task_done`, a tool it has and calls by itself; nobody asks it to), or every one once the slice is finished (`isFinished`: merged). No agent is asked for anything more, and nothing waits on it (decided for the owner 2026-11-30) | `tasksDone` in `src/shared/tasks.ts`, applied by `PlanService.get()` (each slice's `tasks`) | The slice's Overview (with "N of M done", also once merged), `roadmap_item`'s Tasks for Lead |
| What failed in a test run, and how many: found in its whole output, kept as a file beside the project's store (`test-output/<check>.log`, the newest 40): the failing tests by name with where each failed (pytest's `FAILED` lines and `FAILURES` sections, vitest's and jest's `FAIL` and `×`, mocha's numbered failures, node:test's `not ok`, TypeScript's `error TS`, and make's `*** [target]`), then the start and end of the output, then the file. The count of failures is the failures named (else the reporter's own count): one reading for both | `testFailures` and `failureReport` in `src/runtime/checks/failures.ts`; `Checks.run` (the output by `CommandRunner.run`'s `saveTo`); `parseTestCounts` reads through it | The `test` event (`tail`, `failures`, `output`), the builder's brief, the slice's Activity, Lead's re-plan request, the check's own record |
| A builder asked to fix failing tests that changes nothing: the tests are run ONCE more on the same files (a test event marked `rerun`, not a try of the builder's). They pass: the failure was flaky, the slice carries on, and a note in its list names the flaky tests. They fail again: the builder is given the failing tests by name once more, plainly; changing nothing again, the slice is held for the owner with the failing tests' names and "Let Lead look at it" / "Stop this slice" (Lead is given what fails, and the slice is built again from its plan) | `Pipeline.building` (the `tests` diff with no files), `testing` (`rerun`) and `rerunFailed`, `buildBrief`; `triesOf` leaves a rerun out; `Pipeline.retry` (Lead's request says why) | The question, the slice's failure (`owner: 'replan'`) |
| A builder that did not build its slice on purpose (it reported `failed`) | `Pipeline.watch` ends its step as `declined`; `Pipeline.declined` holds it for the owner with the builder's first sentence, asked once ("Put it back to Planned" / "Build it again"); never restarted | The question, the slice's failure (`owner: 'declined'`) on its card, its page and Home |
| Putting a slice of the new core back to Planned | `Pipeline.putBack` (`state → planned`; its job stopped, its copy removed) and `SliceRecords.putBack` (its record no longer stands for a build: `run_id` cleared, left out of `list`) | The owner's "Put it back to Planned", Lead's `slice_mark not_done` (`PlanService.mark`), `slice.putBack` |
| Whether a slice's plan may change | `Pipeline.planMayChange` for a slice of the pipeline's (Planned, held for the owner, stopped, or a re-plan asked of Lead); else its record's state (`saveSliceFiles`) | `slice_save` with a plan (`PlanService.saveSlice`) |
| The backup of the owner's data a Revert offers back | For a slice of the pipeline's, the `backup` event of its list (`Pipeline.backedUp`, written in `landCore`'s `beforeMove`; `Pipeline.backupOf`); for one built before, its job's words | `Runtime.delivered` (`restore`) |
| Whether the new core may be turned off for a project | `Runtime.coreInFlight`: not while a slice is between Building and Merged (held ones too) | Settings' switch (`host.app.set`, refused with the slices named) |
| A slice's Activity (new core) | `activityOfLog` in `src/runtime/core/sliceLog.ts`, from the event list alone, after the plan's first line (`planTaken` in `src/runtime/board/activity.ts`, the same on the old path) | `slice.activity` (`Runtime.coreActivity`); `slice.steps` |
| Where a slice is now, in one line: the step's word, what is happening in it ("main moved on (07 and 13 merged) · Coder is settling a clash in test_worker_runtime.py"), since when the part it is in began; once merged, "Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run" | `nowSaid` in `src/runtime/core/sliceLog.ts` (given on the view as `core.now`); the line as shown, with its time and its hover, `nowLine` in `src/shared/core.ts` | The "Now:" line (`NowLine`) of the slice's card in a chat and of its drawer and page; Home's Working row (`progressOf` in `webview/app/shell/model.ts`); a Board card's hover only, never a line on it |
| How many times the step a slice is in has gone round: its builds, its runs of the tests, its rounds of the check, its rounds of merging (one more after each failed run on the merged result) | `stepCountOf` in `src/runtime/core/sliceLog.ts` (on `core.now.count`) | The "·2" on the step of its strip (`Steps` in `webview/app/shell/Slices.tsx`) and on its group in Steps. A slice of the old path says "Try 2 of 3" instead |
| A slice's timeline: its Activity grouped by Plan, Build, Test, Check and Merging, each said in a line ("44 min · 3 tries", "18 min · 3 runs, 1 failed", "8 min · round 2 approved by Security"), a head for each go ("Try 2 · sent back by Check, round 1"), the step it is in open | `stepsOf` in `src/runtime/core/sliceLog.ts`, over `activityOfLog` and the event list (`timesOf`, `reviewOf`, `mergeTroubleOf`); for the old path over `activityOf`, by its step names | The drawer's Steps tab (`slice.steps`, `Timeline` in `webview/app/shell/Slices.tsx`), which took the Activity tab's place |
| What each step of a merge is called, with what another part of the merge records (a wait for the merge lock or a test slot, giving way) | `mergeSaid` and `mergeWords` in `src/runtime/core/sliceLog.ts` | `nowSaid`, `activityOfLog`, `progressOf` (`waitLine`) |
| The line of a slice of the new core held for the baseline | `heldToBuild` in `src/shared/core.ts` (the two sentences of `waitsToBuild`; while a check is under way, `checkingSaid`) | `Runtime.coreOf` (`waits`), the slice's view (`detail`, `progress`) |
| Whether a slice of the new core that passed its check is merged or put up as a pull request, and what its pull request came to | `Runtime.landOrPutUp` (`pullRequestMode`, `PullRequests`) | `Pipeline.merging` (`merge: put_up`, `pr_closed`); the slice's view (`pullRequest`, `failure.owner` `closed`) |
| Whether a slice of the new core waits for usage, and when it carries on | `Pipeline.holdForUsage` (its agent is out, and `nextRouteFor` gives nothing); `Pipeline.carryOn`, asked by `Runtime.carryOnAfterLimit` | The slice's view (held as `usage`); the limit's card is `stoppedByLimit`, unchanged |
| What Relay did in the project folder for a slice's merge, in the slice's Activity (new core) | `folderNotes` in `Runtime` (from `git_actions`, in the sentences of `outsideSaid` and `putRightSaid`) | `Pipeline.merging`, as notes of the event list |
| How a slice's plan says it is built: title, outcome, lanes, reviewers, `follows`, `reverts`, `restore-data` | `slicePlanOf` in `src/plan/runtimeDeps.ts`, through `readSliceSpec` (the store for a moved project) | `SliceRuns.start`, the pipeline (`planOf`), `Releases`, `PullRequests`, `revertIfAsked` |
| Whether a project Relay already has is switched to the new core by itself, and what is said of it | `switchExisting` in `src/plan/switchOver.ts`, with `SWITCH_EXISTING`, `NEVER_SWITCH` and `neverSwitched` in `src/runtime/core/NewCore.ts` | Engine start (`plan.switchOver` in `src/app/engine/main.ts`) |
| Whether a project is being switched this minute, so nothing new is started in it, and what is said of it meanwhile | `NewCore.switching` (set by `switchExisting` only), told to the screens as the plan's `core.switching`; `movingSaid` in `src/shared/core.ts`, with `SWITCHING_HOLDS` and `waitsForSwitch` | `plan.buildOne` (every way a build is started), the plan's line of a queued slice |
| The question a slice ends on when its check is still not satisfied after its rounds and a re-plan, and what its go-ahead does | `checkQuestion` and `plainSentence` in `src/runtime/core/sliceLog.ts` (the reviewer's `plain` of the `verdict` tool) | `Pipeline.afterRound` (`askOwner`, the hold's `again`), `Pipeline.retry`; the slice's failure (`owner: 'replan'`) on its card and its page |
| Whether the tests are run again on a merged result | `MergeInput.passed` in `src/runtime/core/merge.ts` (the result's tree; kept by `NewCore.merge` while Relay runs): a result that passed and is worked out again unchanged, as after a hold for a backup, is not tested twice | `mergeSlice` |
| What moves a slice of the new core, and when | `Pipeline.advance` in `src/runtime/core/pipeline.ts` | The engine's start, every change to the slice's job, a one-minute safety net |
| How an agent's step in the pipeline ends: a builder's reply ending, a reviewer's one verdict | `CoreStep` and `coreTurnEnded` / `giveVerdict` in `src/runtime/orchestration/Orchestrator.ts`; the `verdict` tool | The pipeline (`watch`), `workerPreamble` |
| Whether a failed test run is the recipe's fault and not a slice's (new core) | `Pipeline.recipeAtFault`: the baseline on main's current commit | Testing, and the merge's failing tests |
| Who checks a change of a given size | `reviewersFor` in `src/runtime/review/verdict.ts` | The review loop and the pipeline |
| Whether a milestone may be released (every slice merged) | `milestoneAllMerged` in `src/runtime/core/sliceLog.ts`; a slice is merged when its record says done (for a slice of the pipeline: `shownAs` of its event list) | `Releases.sync`, for every project |
| A copy's dependency key, whether its packages are kept, and what is installed in a copy | `InstallCache` in `src/runtime/core/installCache.ts` (`keyOf`, `has`, `installedIn`) | `NewCore.prepare` and `ensureInstalled` (every copy; before every test run of a slice) |
| How a folder is copied: clone, hard links, or bytes | `cloneTree` in `src/runtime/core/clone.ts` | The install cache, a copy's data (`furnish`: never hard links) |
| How long a copy took to be ready, by step | `NewCore.prepare` (`readiness`), said by `copyLine` | The slice's event list (`copy`), the log (`copy.ready`, `copy.slow` over 5 s) |
| Whether a project has a spare copy, and when it is made, taken and removed | `NewCore.spare`, `takeSpare`, `removeSpare` | `Worktrees.create` (a job's copy), after each merge and baseline |
| Whether a merge's own passing tests stand as the baseline for main's new commit | `NewCore.adoptMerge` (the same install and test commands) | `NewCore.merge` |
| Which new files are never committed as an outside change | `leftOut` in `src/runtime/core/folder.ts`, applied by `commitOutside` | The merge's step a (`tidyFolder`), recorded as `outside_left` |
| A copy's own ports | `portsFor` in `src/runtime/core/recipe.ts`, given by `NewCore.envFor` | Everything Relay runs in a copy (`Checks.run`, the installs), the copy's env files (`furnish`) |

What needs the owner is one list. `needsOf(plan, dashboard)` gives each slice that waits on them (it failed, or its
own job asks them something), each milestone that waits on them (work an earlier version left that cannot be merged;
a release that is ready, or failed), each usage limit that has stopped work, and what agents ask that belongs to no
slice. Several questions one agent asks at once are one thing in it. What the agent in charge asks in the project's
own chat is not in it (it is answered in the conversation), and nor is anything Relay itself suggests. Work reaches
the project only as a slice: there is nothing in a job's copy for the owner to add or throw away (a copy left by an
older version is made a slice in Side Requests when Relay starts, `bringInJobCopies`). Each thing is in it once.
Facts the rules lean on are fields the engine sets (`failure.owner`, a milestone's `release`, the Dashboard's
`limits`), never the wording of a line of text.

Tests hold this. "Needs you" as it is drawn must equal the list thing for thing. An agent the engine shows as waiting,
in a chat that is not done, must be in the engine's list of what agents ask. The app also writes to the error
log if what it draws ever differs from the list.

## Build, test and release

All commands are `npm` scripts in `package.json`.

| Command | What it does |
| --- | --- |
| `npm run compile` | Clears `dist/` and builds the six bundles with webpack for development, each in a Node process of its own, one after another (`scripts/package.mjs --dev`: all six in one process ran out of Node's 4 GB heap). |
| `npm run watch` | Rebuilds as files change. |
| `npm run lint` | ESLint over `src` and `webview/app`, with no warnings allowed. |
| `npm run test:runtime` | Compiles the tests, then runs the engine's, the contracts' and the app's tests in plain Node. |
| `npm test` | The full check. Its `pretest` step compiles the tests and lints, side by side and only what changed since the last run (`scripts/compile-tests.mjs`; it does not build the app: `npm run compile` and `npm run package` do). Then it runs the plain Node tests, several files at a time. `npm test -- --grep "…"` runs only the tests whose names match; `npm test -- src/…/x.test.ts` one file. |
| `npm run test:soak` | A long run of the soak test: builds cut off by restarts at awkward moments, then checked for anything stuck, doubled or lost. |
| `npm run inspect` | A read-only summary of a workspace's store: ids, states and counts, never content. |
| `npm run package` | A production build, a bundle at a time in the same way (`scripts/package.mjs`). |

`scripts/runtime-test.mjs` runs the plain Node tests with mocha. They need a Node that has `node:sqlite`. It
uses the Node on the path when that has it, else the one named in `RELAY_TEST_NODE`, else VS Code's own binary
run as Node. The files run side by side in `RELAY_TEST_JOBS` processes (half the cores; `RELAY_TEST_JOBS=1`
runs them one after another in one process), the longest first and the longest of all in parts (its `PARTS`). A
run has a home of its own (`HOME`, `RELAY_HOME` and a git identity in a temporary folder), so no test reaches the
owner's `~/.relay`, and each process its own temporary folder (`scripts/test-env.cjs`).

`scripts/dev-window.sh [--reset] [folder]` opens Relay from source in a separate VS Code instance with its own
user data. It points Relay at `~/.relay-dev`, which starts as a copy of `~/.relay`, so trying a change never
touches the agents, workflows and knowledge the installed Relay uses. After `npm run compile`, reload only that
window.

Started with `RELAY_NO_PROBE=1`, the app's engines start no AI tool by themselves (no reading of what a tool
offers or of its usage, no question asked aside, no knowledge upkeep, no timed full test run) and start no work
(work cut off by the last stop is neither carried on nor ended, approved work is not merged, the new core's slices
do not move on, no baseline runs and no spare copy is made, releases and pull requests are not looked at) until the
owner sends a message, when all of it is done once as a start does it (`Runtime.liftQuiet`): for a throwaway copy
started for a screenshot check (`RELAY_APP_SHOT`), so macOS does not ask for permissions on behalf of a development
build, and because a copy of the owner's store names the owner's real agent conversations, which a quiet copy must
never write into.

Relay releases are built and published using the local Docker registry recipe (`relay.registry` in `package.json`; see [Relay Server on `homeserver`](plans/relay-server.md)): when the owner approves a milestone release, Relay builds the Docker image with `RELAY_VERSION`, tags and pushes the git backup, and pushes `<registry>/shepless/relay:<tag>` and `:latest` for `scripts/server/app-updater.mjs` to apply on request.

## No stale state

From the stale-state audit of 2026-11-30 (`docs/plans/stale-audit-2026-11-30.md`).

- **Every shown state has a clearer.** For every state that is shown or acted on, the "one rule for each fact" table names what clears it. It also names which of these were checked: merge, stop, put-back, delete, restart, change outside Relay, a newer reading, time passing, the owner acting elsewhere, another agent acting.
- **One close path for cards.** Every owner-facing card about a slice or chat is closed by one end path (`Runtime.endSliceQuestions`). No filter by kind or origin.
- **Restart rule.** At engine start, every in-between state is finished or turned into a final state with a reason. Nothing the store shows may depend on memory.
- **Readings rule.** A full reading replaces that source's rows. A limit with no fresh reading is shown with its age, and is never "used up" beyond its reset.
- **Stored derivations name their cause.** A stored summary records its cause (commit, inputs, start time) and is recomputed when the cause changes. Anything cheap to compute is derived on read.
- **Settings rule.** Settings, access, model, route and instructions are read when used. The engine is never handed a copied value.
- **Screen rule.** Screen-side state is keyed by the instance id and pruned when its source no longer lists it.
- **Views rule.** A failed rebuild is never served as current, and a view that depends on time declares its next refresh.
