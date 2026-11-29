# Relay as an app: the plan

Status: **stage 1 (part A) built on `feat/app`, being tried by the owner on the sandbox projects; stages 2 to 5 (parts B to E) built and tried by the owner, merged into `main` (2026-11-28/29). Next: install the app, the owner tries it on argus, fixes, then v1.0.0. Relay is released once, as v1.0.0, when all five parts are built; argus is tried only then (owner, 2026-11-28).** It replaces the earlier draft "Making Relay fast"
from the same day. When the owner agrees a part, what it decides moves into the three main documents as it is
built (see [Keeping them true](../README.md#keeping-them-true)), and this plan moves to `docs/history/`.

## What Relay is for

In the owner's words, 2026-11-26:

> Everything should be logged on the roadmap. I'm never going to touch code, so this is all vibe coded, and I need
> full visibility on what agents are doing to what and why.

Together with the core workflow the owner set out on 2026-11-20, Relay must be:

- **One workflow:**
  1. A roadmap.
  2. Milestones.
  3. Slices.
  4. Each slice built in its own copy, in parallel where possible.
  5. Tested, reviewed, and added by itself, with clashes settled by itself.
  6. Merged means done.
- **One kind of work.** Anything asked for, in a chat or on the Roadmap, is a slice on the roadmap. Nothing is
  built off the books.
- **Full visibility:**
  - which agent did what to which file, for which slice, and why;
  - who handed what to whom;
  - what the tests and reviewers said.

  It is kept for good, readable without reading code.
- **Judged from evidence, never from code:** checks written before the code, each met only by proof on the
  code as it is now.
- **Fast, simple, and never losing or stranding work,** including when windows close or Relay updates.
- **Its own app.** The owner never opens an editor, so Relay no longer lives inside one.

## The parts

| Part | What it is | What the owner gets |
| --- | --- | --- |
| [A. The app](#part-a-the-app) | Relay becomes a desktop app (macOS first) with its engine running beside its screens, not inside VS Code. | One window for every project. Buttons that answer at once. Agents that keep working through updates and closed windows. Notifications when something needs you. |
| [B. One kind of work](#part-b-one-kind-of-work) | Every request becomes a slice on the roadmap. The separate "chat job" path is removed. | Everything is on the Roadmap. One way in, one way into the project, one place to look. |
| [C. Full visibility](#part-c-full-visibility) | Every change is recorded against the agent, task, slice and reason, in Relay and in git itself. | Each slice's Activity: who did what to which file and why. Each file's history. A live line on each working slice. |
| [D. Proven by tests](#part-d-proven-by-tests) | The Coder writes the tests, Relay runs them, one independent check sized to the change, a time budget for the test suite. | Jobs in about build time plus a few minutes, not 2–3× it. "Done" means tests prove it. |
| [E. Delivered and in progress](#part-e-delivered-and-in-progress) | Each slice's progress and its proof, shown plainly. | You always know where every slice is and what proves it works, and can request changes or revert. |

The order they are built in, what each costs, and what is needed from the owner are at the end:
[Order of work](#order-of-work), [What is needed from the owner](#what-is-needed-from-the-owner),
[Decisions](#decisions-for-the-owner).

---

## What this is based on

Measured on the owner's argus project from its Relay store, 2026-11-26, and read from the code.

**Speed.**

- A typical job took **37–38 minutes**, of which the Coder worked about 14–18 minutes.
- Over every argus job, reviewers spent **138 agent-minutes** and the Coder **86**. 9 of 20 reviews asked for
  changes, and each one cost a whole round, in which every reviewer re-read the whole job.
- **8 of the 10 argus build jobs never used Relay's review loop.** The Lead ran the rounds by hand, with no limit,
  adding steps such as a "Final Reviewer sign-off" after the Reviewer had already approved.
- The project check (`make test-changed`) takes **51 seconds** on average. Tests are cheap; review rounds are not.
- The Discord job's work was finished about 15 minutes after it started, and added **5½ hours** later: it was a
  chat job, so it waited for the owner to press Add.

**Two kinds of work.**

- A plain chat's work is a "job copy" with no slice. It has its own branch kind (`relay/…`), its own path into the
  project (the owner's Add), its own "Needs you" rule (`add`) and its own list (`chatCopies`). 17 places in the
  code branch on whether a run has a slice.
- Every argus problem of the last two days was in that path: the false test failures, the silent Add buttons,
  the clash nobody settled. Slices already add themselves.
- The Lead is told not to write code, but nothing stops it, and its own edits belong to no task and no slice.

**Visibility.**

- **Recorded today:**
  - each session's agent and who started it;
  - each task's brief (the "why" it was given);
  - each review's verdict and words;
  - each test run;
  - each turn's file changes, as a diff of the whole folder before and after.
- **Not recorded:**
  - **which task a turn was for:** turns have no task or dispatch;
  - **who changed a file** when two agents share a copy: their changes are mixed;
  - **who did a git action or changed the roadmap:** no actor is recorded;
  - **why a file was changed:** there is no per-change reason;
  - **an agent's list of the files it changed is never checked;**
  - **commits say who made them:** each job is one commit named after the job, with no agent in it;
  - **deleting a chat deletes its work record** (runs, tasks, reviews, checks).

**VS Code.**

- **20 files (about 5,300 lines) use VS Code.** The engine (`src/runtime`, about 15,700 lines) uses none.
- **The screens make 103 requests that the VS Code side answers:**
  - about 75 are engine work that happens to live there;
  - about 20 need a dialog, a confirmation or a link opened;
  - about 12 need an editor: open a diff, open a file, a terminal for signing in.
- **The AI tools Relay drives,** Claude Code (`claude-agent-acp`) and Antigravity (`agy`), are separate
  command-line programs. They don't need VS Code.
- **Screens re-read whole results over and over:** Home rebuilds the whole dashboard at most every 0.4 s on any
  change. Buttons have no "working" state.
- **Every Relay update ("Restart Extensions") cuts every agent off mid-step.**

---

## Part A: The app

### What the owner sees

- **A Relay app** in the Applications folder, with its icon in the Dock and in the menu bar.
- **One window in three parts** (stage 1 decision 7): the left menu, the section's list, and the open page, which
  floats as a panel on the darker base (decision 8).
- **A project picker at the top of the rail:** argus, wan-editor, Relay, and "Add a project…" (choose a folder).
  - Home can show every project's "Needs you" and work in progress together, or one project.
  - Each project's Roadmap is its own.
- **The menu-bar icon** shows how many things need you. Clicking it opens Relay.
  - Closing the window does not stop Relay. Agents keep working.
  - Quitting Relay asks to wait for agents to finish their current step.
- **A notification** when something needs you: a question, a decision, a slice that couldn't be finished.
- **Updating Relay** (the release script, as today) waits until no agent is mid-step, then swaps the app and
  reopens it, so nothing is cut off.
- **Diffs, files, reports and logs open inside Relay,** in its own viewer, never in an editor. Each has an
  "Open in VS Code" button for when it's wanted.
- **The VS Code extension keeps working until the app does everything it does.** A project is moved into the
  app once; after that the extension says "This project is now in the Relay app" and does nothing more.

### How it is built

#### A.1 Processes

| Process | Runs | Why separate |
| --- | --- | --- |
| **Main** (Electron main process) | Windows, the menu-bar icon, the menu, notifications, native dialogs (choose a folder, choose files), opening links, the clipboard, updates. | It is what the operating system talks to. It does no engine work, so it never stutters. |
| **Engine** (Electron `utilityProcess`, a Node process) | One `Runtime` per project: the stores, agents, git, tests, the tool server for agents. | Heavy work (git, SQLite, agents' output) never blocks the window, and a window crash never touches agents. |
| **Renderer** (the window) | Today's React app (`webview/app`), unchanged apart from its bridge and theme. | Sandboxed, as a web page should be. |
| **Agents** | The AI tools, children of the engine, exactly as today. | Unchanged. |

- **The renderer and the engine talk directly,** over an Electron `MessageChannelMain` port that main hands to
  both when a window opens. The main process is never in the path of a request, and a button press goes
  straight to the engine.
- **The app is the long-running service.** It stays running in the menu bar, so there is no separate background
  program to install, find or keep alive. This replaces the separate `relayd` of the earlier draft.

#### A.2 The engine process

- **New entry point `src/app/engine/main.ts`.** It:
  - starts a `Projects` registry: one `Runtime` per open project;
  - answers requests that arrive on a window's port;
  - sends views (A.6) back to it.
- **Projects:**
  - **The list:** `~/.relay/projects.json`, holding `[{id, root, name, addedAt}]`. `id` is a hash of the
    root folder.
  - **The store:** `~/.relay/projects/<id>/relay.db`, still `node:sqlite` in WAL mode, still written only by
    the engine.
  - **A lock file next to the store** stops a second engine (an old VS Code extension, a second app) from
    opening it: it holds the pid, with a check that the pid is alive.
  - **The engine only works on projects the owner added.** A project is opened when the app starts, if the
    owner had it open.
- **What the VS Code side gives the engine today, and what replaces it.** From `src/host/runtimeHost.ts`:

  | Today | In the app |
  | --- | --- |
  | `log` → VS Code output channel (`src/utils/Logger.ts`) | A log file per project, `~/.relay/projects/<id>/relay.log`, rotated at 5 MB. Shown under Settings › Health. |
  | Settings via `getConfiguration('relay')` (`settings.ts`, `AgentConfig.ts`, `team.ts`, `subscriptions.ts`) | Relay's own settings (A.4). |
  | `workspaceFolders[0]` as "the project" (21 places) and all folders as "the projects" (21 places) | The project the request is for. Every request carries `projectId`; the engine passes the root to whatever needs it. The two `rootOf` helpers (`plan.ts:27`, `agentTools.ts:29`) become arguments. |
  | `createFileSystemWatcher('.relay/**')` and the knowledge folder watchers | `fs.watch` (recursive) on the project's records folder (A.4b) in the engine, debounced 200 ms. |
  | `vscode.EventEmitter` (`knowledgeUpkeep.ts`) | Node's `EventEmitter`. |
  | `workspaceState` (11 keys: setup hidden, said history, window collapsed, knowledge health/queue/deep runs, planning sessions, run commands allowed, finished news, seen runs, unticked slices) | A `project_state(key, json, at)` table in the project's store (new migration). Each key is read and written in one place, as today. |
  | `globalStorageUri/attachments`, `/health` | `~/.relay/attachments/`, `~/.relay/health/`. |
  | `extensionPath` for `dist/mcp/server.js`, `resources/` | The app's resources folder (`process.resourcesPath`). |
  | The MCP server started with `process.execPath` + `ELECTRON_RUN_AS_NODE=1` | Unchanged: in the app `process.execPath` is Relay itself. The `RunAsNode` fuse must stay on when the app is packaged (A.9). |
  | `KnowledgeResolver` "layer 2": VS Code's language servers for symbols, definitions, references | Not available. The resolver already returns nothing for that layer without VS Code; the other layers stay. A small loss in how precisely knowledge is picked, measured by the existing knowledge counters before and after. |

- **The login-shell PATH.** An app opened from the Dock gets a bare PATH (`/usr/bin:/bin:/usr/sbin:/sbin`), not
  the owner's.
  - Agents are already started through a login shell (`ProcessSpawner.loginShell`), so `npx` and `agy` are
    found.
  - git, the project's tests and setup commands also need the owner's PATH. At start-up, the engine reads the
    login shell's environment once (`$SHELL -l -c env`, 5-second limit) and uses it for everything it starts.

#### A.3 Moving the VS Code-side code into the engine

Of the 103 requests the screens make to the VS Code side (`hostRequests`, `src/shared/contracts/webviewProtocol.ts`):

| Group | Count | Now in | Goes to |
| --- | --- | --- | --- |
| `host.plan.*` | 31 | `src/host/plan.ts` | `src/runtime/plan/` as engine requests. The 4 that ask the owner something (`deleteSlice`, `deleteMilestone`, `setCheck`, `commitFirst`) ask through the app's own dialogs (A.5). `setReview` and `setOutcomeReview` write Relay's settings. |
| `host.git.*` | 9 | `chatPanels.ts` (wrapping engine `git.*`) | Engine. `showOverlap` and `compare` open Relay's diff viewer (A.7). `removeCopy` confirms in the app. |
| `host.knowledge.*` | 12 | `src/host/knowledge.ts` | `src/runtime/knowledge/`. `create` and `addFile` ask in the app. `remove` moves files to the Bin with Electron `shell.trashItem`. `settings` opens Relay's Settings. |
| `host.team.*` | 7 | `src/host/team.ts` | Engine. `openFile` opens the agent's file in Relay's viewer, with "Open in VS Code". |
| `host.subs.*` | 7 | `src/host/subscriptions.ts` | Engine, reading and writing `agents` in Relay's settings. `signIn` opens the system Terminal with the sign-in command (`claude`, `codex login`, `agy …`). On macOS: `osascript` telling Terminal to run it. `edit` opens Relay's Settings › AI tools. |
| `host.health.*` | 4 | `src/host/health.ts` | Engine. `copy` uses Electron's clipboard. |
| `host.setup.*` | 3 | `chatPanels.ts` | Engine. `fix('branch')` asks in the app; `fix('scm')` becomes "Open in VS Code" or a plain message. |
| `host.run.*` | 7 | `plan.ts` | Engine. `start` confirms once in the app; `open` opens the product in the browser; `log` opens in Relay's viewer. |
| `host.said.*` | 2 | `chatPanels.ts` | Engine (`project_state`). |
| `host.viewer.*` | 3 | `chatPanels.ts` | Engine reads; actions use Electron `shell.openPath`, `shell.showItemInFolder`, `shell.openExternal`, and Relay's diff viewer. |
| `host.window.*` | 2 | `chatPanels.ts` | Gone: the window is the app's. `window.get` returns the review settings from Relay's settings. |
| Others | 16 | `chatPanels.ts` | `attach` uses Electron's file dialog (main process). `deleteChat(s)` confirm in the app. `openDiff` goes to Relay's diff viewer. `openFile`, `preview`, `openChat`, `openRun`, `openSettings`, `newChat`, `openTopic`, `openAgent`, `popOut` become in-app navigation. `searchFiles` lists files through the engine (`git ls-files` plus a fuzzy match). `folders` returns the project's root. |

- **When it is done there is one request contract,** `runtimeRequests` (`src/shared/contracts/runtimeApi.ts`).
  It grows from 74 to about 150 requests, each taking a `projectId`, plus a small `app.*` contract for what only
  the main process can do (dialogs, links, clipboard, notifications).
- **The layer rule stays and is extended** (`scripts/eslint/layerBoundaries.mjs`): `src/runtime` imports
  neither `vscode` nor `electron`; only `src/app/main` imports `electron`.
- **Agent tools that today call into the VS Code side** (`relayActions`, `src/host/agentTools.ts`) call the
  engine's own plan, knowledge and git services directly. The roadmap tools' confirmations (`deleteSlice`
  with `by`) come to the owner as a "Needs you" item when the owner isn't looking at the app.

#### A.4 Settings

- **`~/.relay/settings.json`:** the 18 current settings under the same names without the `relay.` prefix. For
  example, `plan.addWhenChecked` and `agents`.
  - Checked by a zod schema in `src/shared/contracts/settings.ts`, with the defaults and descriptions now in
    `package.json`.
  - The Settings screen is the only editor; the file can be edited by hand and is re-read when it changes.
- **Per project:** `settings.json` in the project's records (A.4b), for the settings that belong to a project.
  These are the review and plan settings, and how many slices build at once.
- **On first start, the app imports the owner's `relay.*` settings** from VS Code's `settings.json`
  (`~/Library/Application Support/Code/User/settings.json`). It never writes to that file.

#### A.4b Relay's project files leave the project

Decided by the owner on 2026-11-26 ("option a"). This replaces the 2026-11-24 decision that `.relay/` is
committed in each project with Relay as its only writer.

**Why.** While `.relay/` lived in the project's git, every roadmap or knowledge change was a commit on the owner's
branch. Relay had to keep `.relay/` out of every slice's copy, move stray edits back, and treat it specially when
adding work. That machinery caused the "commit first" stops and stuck merges. With slices going into the project
all day (B.2), Relay's own commits would be mixed in with the work.

**What changes.**

- **Everything that was in `<project>/.relay/` moves to Relay's own folder for the project:**
  `~/.relay/projects/<id>/records/`. That covers:
  - `roadmap.md`, `milestones/` (milestone roadmaps and slice plans);
  - `knowledge/`, `reports/`, `rules.md`;
  - `run.json`, `worktrees.json`, `settings.json`;
  - project agents (`agents/`).

  Same files, same formats: the roadmap parsers (`src/roadmap/Roadmap.ts`) read them from the new root.
- **The records folder is its own private git repository,** written only by Relay. Each change is one commit
  naming who made it and why, for example "Lead: added slice 07 to Side Requests". This is the history that used to
  be in the project's git. Relay never commits to the project for its own files.
- **The project's git holds only the product.** Nothing of Relay's is committed, ignored, carried or moved back.
- **Agents read their slice plan and knowledge from what Relay gives them,** as they already do (the build
  brief, knowledge delivery). They never need the records in their working folder.
- **What goes from the code:**
  - committing `.relay/` on the owner's branch (`Worktrees.ts` around `:98-155`, `git_actions` kind
    `relay_folder`);
  - keeping `.relay/` out of copies and moving it back (`Worktrees.ts:178`);
  - `.relay` in the "commit first" gate;
  - the `.relay/**` file watcher on the project, which becomes a watcher on the records folder.
- **Moving a project over** happens once, when it is added to the app (A.11):
  1. Relay copies `<project>/.relay/` into `records/` and commits it there: "Imported from the project at
     <commit>".
  2. It removes `.relay/` from the project with one commit on the owner's branch: "Relay: moved its records out of
     the project". It also adds `.relay/` to the project's `.gitignore`, so an old Relay can't put it back.
  3. If the project has uncommitted changes inside `.relay/`, they are copied first, so nothing is lost.

  The project's earlier history of `.relay/` stays in its git log, untouched.
- **Backups:** the records repository is kept with the store, so whatever backs up the owner's Mac backs it up.
  Settings › Projects offers "Export records", which copies them out as a plain folder.
- **Tests:**
  - importing a project with a committed `.relay/` moves it, leaves the project with one removal commit, and keeps
    every file;
  - slice and milestone tools write to `records/` and commit there with the agent's name;
  - adding a slice never touches anything of Relay's in the project;
  - a copy never contains Relay's records;
  - an old `.relay/` reappearing in a project is ignored and reported once.

#### A.5 Dialogs inside the app

- **New kit pieces:**
  - `Confirm`: a title, what will happen, and two named buttons, for example "Delete slice" and "Keep it".
  - `Ask`: one or more fields.
  - `Pick`: a searchable list.
- **They replace VS Code's modal warnings, input boxes and quick picks** (about 20 uses). They follow the kit's
  look and are covered by the kit test like every other piece.
- **Only choosing files and folders uses the operating system's dialog,** asked of the main process.

#### A.6 Screens that are always current, and buttons that answer at once

- **Views computed once in the engine and pushed.**
  - **New `src/runtime/views/ViewHub.ts`.** It owns named views, each a function from the store to a value
    plus the tables it reads:
    - `home`, `plan`;
    - `slice:<id>`, `session:<id>`;
    - `activity:<sliceId>` (Part C);
    - `git`, `settings`.
  - **Each view is built from the functions that decide things today** (`buildDashboard`, `needsOf`, the
    slice records…), so no rule moves.
  - **On the store's change events** (`StoreCore.onChange`, already sent after each commit), a view whose
    tables changed is rebuilt once, at most every 100 ms, however many windows show it.
  - **Chat messages streaming in** rebuild only the view of that chat.
  - **The new value is compared with the last,** keyed by id in lists, and only what changed is sent:
    `{view, version, patch}`. A window subscribes by name and first receives the whole value.
  - **In the renderer,** `useView(name)` (`webview/app/views.ts`) keeps the copy and applies patches. Screens
    move from `useQuery` re-reads to `useView`; `useQuery` stays for one-off reads.
- **Actions that answer at once.**
  - **The kit Button** shows that it is working whenever its `onClick` returns a promise, until it settles.
  - **`useAction(name, {optimistic})`** (`webview/app/actions.ts`):
    - it sends the request and lays the expected result over the view at once (Build → the slice shows
      "Starting");
    - it removes that layer when the engine answers and the view has caught up;
    - on an error, it puts the screen back and shows what went wrong, with the next step named. Never a bare
      Retry.
- **Measured.** The renderer times each action from press to the paint that shows its effect, and sends slow
  ones to Health.
  - Target: the effect painted within **100 ms** of a press.
  - The confirmed state within **1 s** for anything that doesn't start real work.

#### A.7 Relay's own diff viewer

- **New screen piece `Changes`.** It shows a slice's or a commit's changes file by file:
  - added and removed lines, with a few lines of context;
  - files folded open or closed;
  - each file headed by who changed it and why (Part C).
- **It is built from git's own diff,** produced by the engine (`git diff --patch` between two commits or trees),
  so no diff library decides what changed.
- **Notes on lines.** Click a line to write a note to the agent that made the change; notes are sent together
  as a message in the slice's chat. This replaces VS Code's gutter comments (`src/host/diffNotes.ts`), which
  only exist inside an editor.
- **It replaces** `openDiff`, `git.showOverlap` and `git.compare`.
- **Built (2026-11-26):** the kit piece `Changes` (`webview/app/kit/Changes.tsx`) and a slice's **Changes** tab. The
  engine reads `git diff --patch` (`src/runtime/git/changes.ts`, parsed in `src/shared/diff.ts`): in the slice's copy
  as it is now, new files included, while it is built; from its merge commit once it is in. Each file is headed by its
  commits' authors and its last commit's subject until Part C records the agent and its reason. Notes go where one
  rule says (`PlanService.notesGo`): waiting for the owner's review, back to its builder; in the project, to Lead as a
  new linked slice; being built, into its chat. `openDiff`, `showOverlap` and `compare` still use the old route.

#### A.7b Roadmap canvas and Board (signed off by the owner on 2026-11-27)

The mock-up is `docs/design/mockups/roadmap-board.html` (published at
https://claude.ai/artifact/VCP8wyEGFzjJA2Jf62KB3z).

- **Roadmap is a canvas on the whole middle,** with no list column. Each milestone is a box with its slices inside,
  left to right by what they wait for, with arrows to what each unlocks. Drag moves it; a pinch or ⌘ and the wheel
  zoom; − / + / Fit. Nothing on it is selected as text. Built on `@xyflow/react` (`webview/app/shell/Roadmap.tsx`).
- **The open slice's arrows are lit:** bright to what it unlocks, fainter from what it waits for.
- **Board, under Roadmap:** five columns, Needs plan, To do, In progress, In review, Done
  (`webview/app/shell/Board.tsx`). Which column, and what a drag does, are one rule each in
  `webview/app/shell/model.ts` (`boardColumnOf`, `boardMove`): Needs plan → To do agrees the plan; To do → In
  progress builds it; In review → Done approves it; In review → In progress asks for changes. Every other drag is
  refused and says why. A milestone's tag on a card shows that milestone only.
- **A click opens the slice or milestone in a panel that slides over the right** (kit `SlideOver`), on both. The
  canvas or board stays where it was; ✕ or Escape closes it. A milestone opened on the canvas is zoomed to.
- **Then (signed off 2026-11-27, mock-up `docs/design/mockups/actions-required.html`, published at
  https://claude.ai/artifact/72HzWr1AZG2ruscGK2e1my):**
  - **Stopped** is a slice state of its own (`stopped`, not failed): In progress → To do stops a build after asking;
    its work stays in its copy, and the next build carries on in that copy (`SliceRuns.start`, `Worktrees.handOver`).
  - **Build when ready:** To do → In progress builds it now if it can be, else queues it to start by itself as soon
    as it can (`PlanService.buildWhenReady`, the queue drained on every change). Reordering was left out: with no
    more ready slices than build slots, an order changes nothing.
  - **Failed** is its own column; dragging back to In progress tries again. Needs plan was folded into To do, a plan
    to agree at the top with Agree on its card, so the five columns always fit.
  - **"Needs you" became "Actions required"** on Home: one card for each, in its kind's colour (a question yellow, a
    plan to agree violet, an outcome to approve teal, a failure red), its buttons at its foot, done right there.
    The same badge and colour mark the slice on the Board and the Roadmap. Home fills the middle, with Working now
    and Recently done under the cards. The counts are still the one list (`needsOf`).

#### A.8 Look

- **The screens use VS Code's colour variables** (`--vscode-*`). The app defines Relay's own colour tokens, in
  light and dark:
  - the values start from those the kit gallery already hard-codes (`scripts/kit-gallery.mjs`);
  - they follow the system's light or dark mode (Electron `nativeTheme`).
- **The renaming is mechanical:** one token file and one search-and-replace in `webview/app/app.css` and
  `kit/kit.css`. The kit gallery and its test keep every piece honest.
- **The icon font (codicons, `resources/codicons`) is bundled with the app,** as it is with the extension.
- **The look-and-feel document changes in the same commit.**

#### A.9 Building, packaging, updating

- **Electron version.** One whose Node is 22.13 or newer, because the engine needs `node:sqlite`. That means
  Electron 35 or later. Checked on every start by opening the store, and in the build by a test.
- **Webpack** (`webpack.config.js`) gains three bundles next to today's three:
  - `app-main`: target `electron-main`, entry `src/app/main/main.ts`;
  - `app-preload`: target `electron-preload`, entry `src/app/main/preload.ts`;
  - `app-engine`: target `node`, entry `src/app/engine/main.ts`.

  The renderer is today's `appConfig` (`dist/app/app.js`), unchanged.
- **Preload.** It exposes one object to the page through `contextBridge`: `relay.port` (the message port to the
  engine) plus `getState` and `setState`.
  - `webview/app/bridge.ts` uses it in place of `acquireVsCodeApi()`. That is the one change the screens need
    in their plumbing.
  - The window runs sandboxed, with context isolation, without Node, and with today's strict content security
    policy.
- **Packaging** with `electron-builder`, for the owner's own Mac only. Relay is a personal project, not
  distributed, so:
  - The app is built on the owner's Mac (Apple silicon) and installed straight into `/Applications`. A file that
    never came from the internet carries no download mark, so macOS opens it without any Apple account,
    certificate or notarising.
  - It is signed ad hoc (`codesign --sign -`, which electron-builder does by itself without an identity), which
    Apple silicon needs for any app to run.
  - The fuses: `RunAsNode` on (the MCP server and tests need it); the others locked down.
- **Updates** come from the release script, as the extension's do today (it installs the `.vsix` with
  `code --install-extension`):
  1. It asks the running Relay to get ready for an update, over a local control file in `~/.relay/`.
  2. Relay waits for agents to finish their step (A.10) and quits.
  3. The script replaces `/Applications/Relay.app` and opens it again. Frozen work carries on.

  No update server and no download step.
- **Release script** (`scripts/release.mjs`): the same checks, version bump, tag and GitHub release as today.
  It then builds the app and installs it as above, instead of a `.vsix`. During the move it does both.
- **Development:** `npm run app:dev` starts the app from source with `RELAY_HOME=~/.relay-dev` and the sandbox
  project, as `scripts/dev-window.sh` does for the extension today.
- **Other computers:** not planned. If Relay is ever shared, signing and an update server are added then.
- **As built (stage 1, step 9):**
  - `npm run app:build` makes `release-build/mac-arm64/Relay.app` (electron-builder, no asar, `node_modules` left
    out as everything is bundled; the VS Code bundle is left out), then signs it ad hoc with `codesign --sign -`.
    The icon is `resources/app/icon.svg`, made into `icon.icns`.
  - `npm run app:install` builds it and installs it with the wait (`scripts/install-app.mjs`); the control file is
    `~/.relay/control/update`. The release script attaches the app as a zip and installs it the same way; it no
    longer builds a `.vsix` (owner, 2026-11-26: Relay is built for the app only).
  - An installed app reads the interactive login shell's environment (`$SHELL -i -l`), as nvm and the AI tools are
    usually set up in `~/.zshrc`. One Relay runs at a time. With no project yet, it asks for a folder.

#### Updates from GitHub (owner, 2026-11-28)

Replaces the release script's build and install above. No Apple account: Relay signs its releases with its own key.

- **GitHub builds every release, on the owner's home server** (a self-hosted runner, `relay-server`, as argus's
  builds are; a user service under the owner's account there). `npm run release` checks the tree, typechecks and
  lints, bumps the version, commits, tags and pushes. The tag starts `.github/workflows/release.yml`: the tests, the
  build of the Mac app on Linux, the packaging check (its code there; its window on a Mac), then
  `Relay-<version>-mac-arm64.zip` and its `.sig` published as the release. Run by
  hand on GitHub, the workflow does all of it and publishes nothing (a dry run, kept as the run's artifact).
- **Relay's own key:** an Ed25519 pair. The private half is the repository's secret `RELAY_UPDATE_KEY` (a copy in
  the owner's keychain, "Relay update signing key"); the public half is in `src/app/main/updater.ts`. A release
  signed with any other key is never installed.
- **The installed app checks** a minute after it starts and every 4 hours (never the dev window). It reads the
  latest release with the `gh` command's sign-in (the owner's choice: the repository is private), downloads a newer
  one into `~/.relay/updates/<version>/`, and keeps it only when the signature checks out. It then signs the app for
  this Mac (`codesign --sign -`, as a build here is): Linux cannot, and Apple Silicon runs nothing unsigned.
- **It asks** (the owner's choice): "Update to x.y.z" takes the version's place at the foot of the left menu. Pressed,
  Relay waits for its agents to finish the step under way and quits; a small script swaps `/Applications/Relay.app`
  (the old one put back if that fails) and opens it again.
- **The first install on a Mac** is `npm run app:install`; every later one comes from GitHub.

#### A.10 Lifetime and updates

- **Start:** at log-in if the owner turns that on (Settings › General, default on), otherwise when opened.
- **Closing the window** hides it; the menu-bar icon stays and agents keep working.
- **Quitting:**
  1. If no agent is mid-step, the app quits.
  2. If agents are mid-step, it says "2 agents are finishing a step" with "Quit when they're done" and "Quit
     now".
  3. "Quit now" freezes them with today's `freezeAll`. They carry on when Relay next starts, with today's
     `continueAfterRestart`.
- **Updating:** the release script asks for the same wait, then replaces the app and reopens it. Agents are
  never cut off by an update.
- **Crashes:**
  - If the engine process dies, the main process restarts it. The stores' recovery runs (as on any start today),
    and windows reconnect and receive their views again.
  - If a window dies, it is reopened; the engine never notices.

#### A.11 Moving a project from the extension to the app

- **"Add a project" on a folder the extension has used:**
  - The app finds its store in VS Code's workspace storage. Each folder under
    `~/Library/Application Support/Code/User/workspaceStorage/` has a `workspace.json` naming its project
    folder.
  - It copies `shepless.relay/relay.db` into the app's store. The old one is left untouched.
- **Chats open in VS Code** (`relay-chats`) are copied the same way.
- **From then on the extension finds the project's lock** and shows "This project is now in the Relay app",
  with "Open Relay". It no longer starts an engine for it.
- **Agents' files** (`~/.relay/agents`), shared knowledge, worktrees and records are already in `~/.relay`.
  The project's `.relay/` moves into its records (A.4b).

#### A.12 Several projects, kept apart

The owner's requirement: Relay handles several projects cleanly, with no bleed between them and no bugs from
having more than one.

- **Each project has its own of everything that holds state:**
  - its own `Runtime`, with its own store (`~/.relay/projects/<id>/relay.db`), its own lock and its own log;
  - its own tool server (port and token) for its agents. An agent's Relay tools reach only its own project's
    engine, so an agent can't read or change another project's roadmap, chats or files.
  - its own copies (worktrees) under `~/.relay/worktrees/<project id>/`, and its own product run;
  - its own records (A.4b), per-project settings and `project_state`.
- **Every request and every view carries the project's id.**
  - The engine answers a request only from that project's `Runtime`. A request with a missing or unknown id is
    refused; it is never sent to a default project.
  - A view's name includes the project (`home@<id>`), except the views that are deliberately across projects.
- **What is shared, deliberately, and only these:**
  - the AI tools and their usage limits (one Claude Code account is the same account in every project);
  - the agents' definitions in `~/.relay/agents`, and project agents in each project's records;
  - the global settings;
  - the cross-project views:
    - Home's "all projects": built by asking each project's `Runtime` for its own part and labelling each row
      with its project, never by reading one project's store for another;
    - the menu-bar count.
- **How many slices build at once is limited per project** (`plan.buildAtOnce`, 4 by default: owner, 2026-11-28). **No limit in total**
  (owner, 2026-11-28): the AI tools' usage limits are already handled by routing to the next tool.
- **In the window,** what a screen holds (the selected slice, an open chat, a draft message) is kept per project.
  Switching project never shows the last project's item.
- **Tests** (engine and app):
  - two projects running slices at the same time, each landing only in its own repository;
  - an agent's tool call with another project's ids is refused;
  - a request without a project id is refused;
  - Home across projects shows each item once, under the right project;
  - removing a project from Relay stops its engine and touches nothing of the other;
  - two projects whose folders have the same name are kept apart (the id is a hash of the full path).

#### A.13 Tests

- **Engine tests** (339 today) run unchanged. Engine code moved from the VS Code side brings its tests with it:
  most of today's 169 host tests become engine tests run with `node scripts/runtime-test.mjs`. The few that test
  VS Code wiring are retired with it.
- **App tests** with Playwright's Electron support: *dropped by the owner, 2026-11-28 (too slow). The app is checked by
  the packaging test below and by hand.* What they would have covered:
  - the app starts;
  - a project is added;
  - Home shows its slices;
  - pressing Build shows "Starting" before the engine answers;
  - a confirmation dialog appears and its two buttons do what they say;
  - closing and reopening the window keeps a scripted agent's turn running;
  - an engine crash is recovered.
- **Packaging test, run by the release script before installing:** the built app starts, opens a store
  (`node:sqlite`), and runs the MCP server with `ELECTRON_RUN_AS_NODE`. If it fails, nothing is installed.
- **The layer test** is extended to `electron`.

---

## Part B: One kind of work

### What the owner sees

- **Anything asked for in a chat that changes the project becomes a slice on the roadmap.** For example: "Fix
  the Discord 2,000-character limit".
  - The Lead writes it as any slice: its outcome, its checks and its tasks.
  - It goes in the milestone it belongs to. If none fits, it goes in the project's standing **Side Requests** milestone.
  - The chat shows a card: the slice, its checks, and where it is.
- **A request made in a chat is built straight away:** asking for it was the go-ahead. A slice planned on the
  Roadmap still waits for its Build button, as the owner decided on 2026-11-21. (This needs the owner's yes,
  decision 1.)
- **Every slice, in any milestone, goes into the project as soon as it is proven** (B.2). Milestones are groups
  on the Roadmap; a milestone is done when all its slices are in. Side Requests is an ordinary milestone, always there.
- **"Run the product" always runs your real project with your real data,** and your data is backed up before
  new work reaches it (B.3a).
- **There are no more "job copies",** and no "Add to project" or "Throw away" for work outside the roadmap. Every
  piece of work is a slice, shown and added the same way.
- **Questions, research and explanations in a chat change nothing, so they don't make a slice.**

### How it is built

#### B.1 The Lead plans; it never builds

- **The Lead is read-only in the project:** `read-only: true` in `resources/team-defaults/Lead.agent.md`.
  - It can't edit files. Read-only agents are already enforced: refused by the runner and checked after each
    reply.
  - Relay's records are written only through Relay's tools (A.4b).
- **Coordinator tools for building are removed from chats:**
  - `run_create`;
  - `task_create` with role `build`;
  - `review_loop_start`;
  - `worker_start` with a build task.
- **What is left for building:**
  - `slice_save`, which writes the slice;
  - `slice_build`, which starts it.

  Research, writing and look-only work by helpers (`task_create` with role `other`, consults) stay as they are.
- **Lead prompt:** "To change the project, write a slice and build it. Put it in the milestone it belongs to,
  or in Side Requests."

#### B.2 Every slice goes into the project; milestones are groups, not branches

Decided by the owner on 2026-11-26. This reverses the 2026-11-20 branch model (`main` → `milestone/<name>` →
`slice/<name>`).

- **Each slice's copy is cut from the owner's branch** (normally `main`), and the slice is added back into it as
  soon as it is proven. That means the same queue as today: one at a time, tested combined with what went in
  before it, with clashes settled by its builder.
- **A milestone is a group of slices on the Roadmap.** It has no branch, no copy and no merge of its own.
  - It is **done when all its slices are in**: a fact shown, not a step that can fail.
  - There is no "Review the milestone" (stage 2 decision 7). The outcome review setting keeps two values:
    "never" and "each slice".
- **Slices that depend on others** wait until those are in the project, then are cut from it. As today they wait
  for "done"; done now simply means "in the project".
- **What goes from the code:**
  - milestone branches and copies (`worktrees.kind = 'milestone'`, `target_id`);
  - the milestone merge (`Milestones.merge`, `Milestones.ts:295-360`);
  - the slice-into-milestone target in `RunFolders` (`RunFolders.ts:72-79`);
  - "Run the product" from a milestone.

  `Milestones` keeps only working out whether a milestone is done and its optional review.
- **Milestones under way when this ships:**
  1. Relay adds each milestone branch's merged slices into the project as one slice, "Bring in M5 so far", tested
     like any other.
  2. Then it removes the branch.
  3. Unfinished slices carry on, cut from the project.

**Side Requests** is an ordinary milestone: the default home for chat requests that belong to no planned milestone. It is
made the first time it is needed and pinned at the top of the Roadmap. Every project has one.

#### B.3 Built straight away when asked in a chat

- **`slice_build` from a chat** passes `askedInChat: true`.
  - With plan review "required", a slice asked for in a chat counts as agreed by the asking.
  - Its plan is shown on the chat's card. "Ask for changes" there stops it and re-plans.
- **A slice the Lead adds while planning a roadmap** is not built until the owner presses Build, as today.

#### B.3a Running the product on the owner's real data

The owner's report (wan-editor, 2026-11-26): changes made in the running product, saved to its database, were
lost when Relay switched which copy it ran from.

- **Why:** a run from a milestone or slice copy was given a *copy* of the owner's data (`run.json`
  `content`, `ProductRuns.copyContent`, `ProductRuns.ts:106-107`). What was entered went into that copy, and
  was thrown away when the run changed.
- **From now on, "Run the product" always runs from the owner's project folder,** with the real data. With B.2
  there is nothing else to run from. Slices appear in the running product as they are added (through the
  project's own live reload).
- **Before each added slice reaches the running product, Relay backs up the data:**
  - files listed in `content` are copied;
  - data held in a database service (argus keeps its data in Postgres, in the `db` service, and lists no
    `content` files) is backed up with a command Lead works out once and saves in the project's records (`run.json`)
    (`backup`, for example `docker compose exec db pg_dump -Fc argus`), with its matching `restore`;
  - to `~/.relay/projects/<id>/backups/<time>-<slice>/`, keeping the last 10;
  - **Product › Your data** lists them with **Restore**, which stops the product, puts the files back and
    starts it again;
  - **Revert** (Part E) offers to restore the data from before the slice it reverts.
- **The only run on a copy** is checking a slice before it goes in. That happens with outcome review "each
  slice", which the owner uses (decision 9). It runs on a copy of the data, and the screen says so plainly: "This runs
  on a copy of your data. What you enter here won't be kept."
- **Agents' copies never use the owner's data.** Their tests use their own.
- **Tests:**
  - a run always starts from the project folder;
  - adding a slice while the product runs makes a backup first;
  - Restore puts the files back;
  - a pre-add check run says it uses a copy.


#### B.3b Product: its own section in each project

Decided by the owner on 2026-11-26: running the product was an ad hoc box on Home; in the app it is a section of
each project, **Product**, in the left menu under Home, with a green dot while it runs. Home no longer has a run
box, and Settings no longer has a "Run the product" tab.

- **Overview:**
  - running or stopped, since when, at which address;
  - Open in browser, Restart, and Stop or Start;
  - "What's in it": the slices that reached it recently, newest first, and "Coming next": the slices being built;
  - a problem with a service, after an agent has looked: what stopped, what the agent found, and what happens
    next. It is a plain notice, not "Needs you", unless the agent needs the owner.
- **Services:** one row per service of the product (from `docker compose ps` when the recipe uses Docker
  Compose, otherwise one row, "app"), with its state and port. Opening one shows its live log, newest last, with
  Follow, and Restart.
- **Your data › Backups:** what is backed up and how, where the backups are kept, Back up now, and Restore for
  each of the last 10 (B.3a).
- **Set-up › How it runs:** the start and stop commands, the address, the data, and the backup command, as Lead
  worked them out and saved them in the project's records (`run.json`). "Change with Lead" opens a chat; Lead tries new commands
  before saving them.
- **A project with no recipe** shows "Relay doesn't know how to run it yet" with "Ask Lead to set it up".
- **Built from:** today's `ProductRuns` (`src/runtime/product/ProductRuns.ts`) for start and stop; new reads of
  the service list and logs (`docker compose ps --format json`, `docker compose logs --follow <service>`), pushed
  as a view (A.6) `product@<project>`; the backups of B.3a.
- **Tests:** start and stop from the Product page; a service list read from a scripted `docker compose ps`; a
  log followed and stopped when the page closes; the green dot follows the running state.

#### B.4 Removing the chat-job path

- **These go:**
  - `chatCopies` (`src/runtime/board/chatCopies.ts`);
  - the `add` need (`src/shared/needs.ts:154-166`);
  - `workToAdd` and `beingAdded`;
  - the copy rows of `webview/app/next/Needs.tsx`;
  - the `relay/…` branch kind;
  - the auto-close of chat jobs merged by hand (`Runtime.ts:1687`);
  - the Run view's direct merge that skips the tests (`RunView.tsx`, `worktree.merge`).
- **The 17 places that branch on `run.specPath`** (listed in the research for this plan) are left with only the
  slice branch. A run without a slice can no longer build.
- **`Runtime.land` is reached only through `SliceRecords`.** The `run.land` request stays only for "Try again"
  on a slice that wasn't added.

#### B.5 Work already in job copies

- **On the first start of the new version,** each job copy that holds work not in the project (what `chatCopies`
  lists today) becomes a slice in Side Requests:
  - its outcome: the run's objective;
  - one check, "The project's tests pass with this change (proof: tests)";
  - its copy kept as the slice's copy.
- **It is then tested and added like any slice.** The owner sees them in Side Requests, can delete any, and nothing is
  lost.
- **A copy with nothing in it is removed.**

#### B.6 Tests

- **A chat request becomes a slice:** "fix X" in a chat leads to a slice in Side Requests, which is built and added with
  no press.
- **The Lead can't edit:** a scripted Lead that tries is refused and put back.
- **Build tools are refused in a chat,** with an answer that names `slice_save` and `slice_build`.
- **Every slice, in any milestone, branches from and is added into the owner's branch.** No milestone branch
  is made. A milestone is done when its last slice is in.
- **A milestone branch left by the old version is brought in as one slice, then removed.**
- **A job copy left by the old version becomes a Side Requests slice and is added.**
- **The `add` need no longer exists.**

---

## Part C: Full visibility

### What the owner sees

Agreed by the owner on 2026-11-26 in this slimmed form. The rule: **the owner sees more only by going to look;
Home gets no new sections, and nothing here slows the work.**

- **An Activity tab on each slice:** one list, in order, in plain words, of the meaningful events:
  - the plan;
  - each hand-over, with its brief folded;
  - file changes, each with its lines added and removed and its reason;
  - tests run;
  - reviews and how findings were fixed;
  - the slice added to the project.

  A **"Show every step"** switch reveals the rest: files read, commands run. A file opens Relay's diff viewer at
  that change; an agent opens its conversation.
- **The right column's Timeline is the same record, shortened,** so the two never disagree.
- **A live line on each "Working" row on Home** says what its agent is doing this minute. For example: "Coder:
  editing `alerts/discord.py` · 7 min". There is no separate "Now" list.
- **A file's history** (which slices and agents changed it, when and why) opens from any file in a change or in
  Activity. There is no Files section, and no project-wide Activity.
- **Agents' thinking stays in their conversations,** not in Activity.
- **The record lasts.** Deleting a chat removes the conversation, not the record of the work. Relay's commits in
  git carry the agent, the slice and the reason (invisible unless the Git screen is opened).

### How it is built

#### C.1 One writer at a time in a copy

- **Today's gap:** two agents working in the same copy at once have their changes mixed together.
- **The rule from now on:** at most one agent writes in a copy at a time.
  - The Coder works in the slice's copy, alone.
  - Reviewers are read-only.
  - The `'run'` / `'new'` / `'current'` choice of `worker_start` is no longer the agent's to make for building.
    The pipeline places each agent.
- **Enforced:** `RunFolders.folderFor` refuses to hand a copy to a second writer while one is at work in it.

#### C.2 A commit for every step

- **After every turn in which a writing agent changed files, Relay commits them in the slice's copy:**
  - **Author:** `<Agent> (Relay) <agent@relay.local>`, for example `Coder (Relay)`.
  - **Subject:** the task's title, for example "Build: Fix Discord 2,000-char limit".
  - **Body:** the agent's reasons per file (C.3), then trailers:

    ```
    Relay-Slice: fixes/03-discord-limit
    Relay-Task: <task id>
    Relay-Turn: <turn id>
    Relay-Agent: Coder
    ```
- **Added with a merge commit, never squashed,** so the project's history keeps every step and
  `git log -- <file>` shows who changed it and why. (Today a job is one commit named after the job.)
- **Relay's commits of its records (A.4b, in their own repository, not the project's) name the agent too:** "Lead: added slice 03-discord-limit to Side Requests". This
  fills the gap where roadmap edits dropped who made them (`plan.saveSlice` ignores its `_by`).
- **This replaces the single commit at adding** (`Runtime.ts:1745`, `:1802`). The step commits already hold the
  work; adding only merges.

#### C.3 The reason for each change

- **A writing agent's `report_done`** (`src/runtime/orchestration/tools.ts:338`) gains `changes: [{file, why}]`:
  one short line per file it changed.
- **Relay checks the list against the step commits.** A file changed but not explained is shown as "no reason
  given"; a file claimed but not changed is left out. The slice never waits for this: nothing is sent back
  (owner, 2026-11-26: visibility must not slow the work).
- **The turn's own last message** stays as the longer story, linked from the Activity entry.

#### C.4 Linking every record

New migration (earlier ones are never edited):

| Table | New columns | Set by |
| --- | --- | --- |
| `turns` | `run_id`, `task_id`, `dispatch_id`, `commit` | `SessionManager` at turn start from the session's current dispatch (not only its first); `commit` after C.2. |
| `git_actions` | `actor` (agent name, `relay` or `owner`) | Every `GitActivity.record` caller. |
| `slice_events` | `actor` | Every `SliceRecords.note` caller. |
| `file_changes` (new) | `id`, `project`, `slice_id`, `run_id`, `task_id`, `turn_id`, `agent`, `commit`, `path`, `added`, `removed`, `why`, `at` | Written with each step commit. This is what a file's history and the Activity's file lines read. |

- **Deleting a chat** (`src/runtime/store/deleteChat.ts`) deletes only the chat's sessions, turns and items.
  Runs, tasks, dispatches, reviews, checks, loops, findings, file changes and evidence stay with their slice.

#### C.5 The Activity view

- **`activityOf(sliceId)`** (`src/runtime/board/activity.ts`) is the one function that builds the record. It
  reads:
  - the slice's events;
  - tasks (with their briefs);
  - dispatches;
  - `file_changes`;
  - checks;
  - reviews and findings (Part D);
  - evidence;
  - git actions.

  It returns entries `{at, actor, kind, text, detail, links}`. It gets a row in the rule table of
  `how-relay-works.md`.
- **The right-column Timeline** reads the same function, shortened.
- **`fileHistory(project, path)`** reads `file_changes`, falling back to `git log` with the trailers for history
  from before this change.
- **The live line** on each working row:
  - the working agent of the slice;
  - the title of its latest tool call (already recorded as a `tool_call` item);
  - the time since its turn started.

  It is part of the `home` view (A.6), so it moves as agents move. It is decided in one function,
  `liveStep(sliceId)`.

#### C.6 Tests

- Two agents can't write in one copy at once.
- Each step makes one commit with the right author and trailers. A merge keeps them.
- An unexplained file is shown as "no reason given", and nothing waits for it.
- Turns carry their task. A reused worker's later turns carry the later task.
- Deleting a chat keeps the slice's record.
- `activityOf`:
  - for a scripted slice it lists plan, brief, changes, tests, review and added, in order, with actors;
  - the Timeline matches it.
- A file's history lists both slices that changed it.

---

## Part D: Proven by tests

Settled with the owner on 2026-11-26. The first draft had a separate Tester agent writing tests beside the Coder.
That was dropped as too much machinery: a second agent, a second copy, a joining step, locked tests and disputes,
each a new place to get stuck, and more AI usage. Independence comes instead from Relay running the tests itself
and from an independent check of the evidence on every slice.

### What the owner sees

- **A slice runs through fixed stages,** run by Relay, never improvised by the Lead:
  1. **Build:** the Coder builds and writes the tests that prove the slice's checks, reusing existing tests
     first.
  2. **Tests:** Relay runs them itself, on exactly what the Coder left. A failure goes straight back to the
     Coder, with no reviewer involved.
  3. **Check:** one independent check, sized to the change. Its first question is always "does each check have
     a test that really proves it, and did it pass?"
     - **Small** (≤ 3 files, no screen changes, nothing risky): a quick evidence check by a fast model, about
       1–2 minutes.
     - **Normal:** one reviewer, for the evidence and anything wrong in the change.
     - **Screen changes:** the Reviewer and the UIDesigner, both waited for.
     - **Risky** (money, data, settings, security, or very wide): the required reviewers and a second opinion.
- **Small findings don't cost a round.** The reviewer approves "with small fixes", the Coder makes them, the tests
  run, and it's done.
- **A real problem costs one round, not a full re-review.** Only the reviewer who raised it looks again, and only
  at its own points.
- **At most two review rounds.** After that, "Needs you" says plainly what the reviewer still wants and what the
  Coder says, with **"Let Lead re-plan the slice"** and **"Stop the slice"**.
- **The chat's Quick / Balanced / Thoughtful setting is removed.** Relay sizes the check from the change.
- **A project with no tests:** Relay offers once to set them up, as a Side Request. Until then its slices say
  "not proven by tests" and always get at least one reviewer.
- **The full test run has a time budget** (D.6), so the suite never grows into a slow deployment.
- **Expected:** a normal slice in about 20 minutes instead of 37, a small one in about 5–8. These are estimates,
  checked by [the measures](#how-we-will-know-it-worked).

### How it is built

#### D.1 Relay runs the pipeline

- **Part B means every build is a slice,** started by `slice_build` or the Build button. `SliceRuns.start`
  (`src/runtime/slices/SliceRuns.ts`) starts the pipeline itself.
- **It no longer opens a Lead chat to tell the Lead to call `review_loop_start`.** That removes an agent turn,
  and the step that went wrong in 8 of 10 argus jobs.
- **The Lead is told when the slice is done or needs something,** as today.

#### D.2 The pipeline

`ReviewLoop` (`src/runtime/review/ReviewLoop.ts`) becomes the pipeline. Its saved progress and its resume after a
restart stay. One copy per slice, one writer at a time (C.1).

```
start   → riskOf(...) decides the check; save
build   → the Coder builds and writes tests for the checks (reuse first); may run tests_run as often as it likes
tests   → Relay runs the project check on what it left
          failed → back to the Coder with the tail (no review), up to 3 tries, then Needs you
check   → one round, sized by risk:
            small  → a quick evidence check (fast model, low effort)
            normal / ui / risky → the reviewers for that tier
          approved            → accept
          approved_with_fixes → Coder fixes the small ones → tests → accept (no second check)
          changes_needed      → Coder fixes the musts → tests
                                → only reviewers with open musts look again: their findings + the change since
                                → at most 2 rounds, then Needs you ("Let Lead re-plan the slice" / "Stop the slice")
accept  → acceptance items ruled, evidence kept; then added (SliceRecords, Runtime.land)
```

- **`loopVerdict()`** (`src/runtime/review/verdict.ts`) learns `approved_with_fixes`, and that a reviewer whose
  findings are all fixed counts as approving.
- **"Let Lead re-plan the slice"** sends the Lead the slice, the findings and both sides. It rewrites the plan as
  a new revision, and the pipeline starts again from build. **"Stop the slice"** marks it stopped; its copy is
  kept until the owner deletes the slice.

#### D.3 What the Coder is asked about tests

- **For each acceptance item proved by `tests`:** name the existing test that covers it, extend one, or, only if
  neither is possible, write a new one.
- **Report `covers: [{item, test, reused}]`** with `report_done`.
- **A `proof: tests` item is met only when its covering test passed in Relay's own run.** This turns today's
  prompt instruction (`ReviewLoop.ts:458`) into a rule Relay enforces.

#### D.4 The independent check, sized to risk: `riskOf`

**`riskOf(change, rules)`** in `src/runtime/review/risk.ts` decides it in one place, with a row in the rule table.
It reads:

- the files and lines changed (from the slice's copy);
- path rules (knowledge packs with `require-review`);
- UI areas (`projectAreas()`).

| Tier | When | Check |
| --- | --- | --- |
| Small | ≤ 3 files and ≤ 150 changed lines, no path rule, no UI file, nothing risky | A quick evidence check: the Reviewer agent on a fast model at low effort, given only the checks, the covering tests, the test run and the diff. About 1–2 minutes. |
| Normal | Anything else that isn't UI or risky | One reviewer, on another model family from the Coder. |
| UI | Any UI file changed | Reviewer and UIDesigner, both waited for. No screenshots. |
| Risky | A path rule names reviewers, files in money/data/settings/security areas, or > 15 files | Reviewer, the required reviewers, and a second opinion from another model family. |

- **Every check starts with the evidence:** for each item, is there a covering test, does it really test the item
  (not something easier), and did it pass in Relay's run? A test that doesn't prove its item is a `must`
  finding.
- **The tier is decided before the build** (from the plan and lanes) **and again after it** (from the change).
  The higher counts.
- **It is recorded on the slice** (`slices.tier`), so the thresholds can be tuned from real results.
- **The chat's careful level goes:**
  - `session.setCareful`, the `relay:careful` option in `ChatView.tsx`, `runner.careful`, and the `fast` path in
    `ReviewLoop.start`;
  - reviewers named by the Lead in the plan are still added.

#### D.5 Findings

- **`report_done` for reviewers gains:**
  - `verdict`: `approved` | `approved_with_fixes` | `changes_needed`;
  - `findings`: `[{text, severity: 'must' | 'small', file?, line?}]`.
- **New table `review_findings`**, with columns `id`, `run_id`, `loop_id`, `reviewer_agent`, `shard`, `round`,
  `text`, `severity`, `file`, `line`, `state` (`open` | `fixed` | `disputed` | `dropped`), `tree_stamp`,
  `created_at`, `settled_at`.
- **The Coder's fix task lists the findings.** It answers each as `fixed`, or `disputed` with why. A disputed
  finding goes back to the reviewer who raised it, who rules on it in its next look. The owner is not asked.
- **A reviewer looking again gets:**
  - its own open findings, with the Coder's answers;
  - the diff since the tree it reviewed (the stamps are already recorded);
  - the test run.

  It keeps its own chat across rounds, as today.
- **A reviewer that approved, or whose findings are all fixed, isn't asked again.**

#### D.6 Keeping the test suite small and fast

The owner's requirement (2026-11-26): the project must not pile up tests until a release's full test run takes
more than a few minutes.

- **How many checks slices really have** (counted 2026-11-26 from the owner's slice plans):

  | Project | Slices | Checks per slice | Checks proved by tests |
  | --- | --- | --- | --- |
  | argus | 29 | 4–7, median 5 | 119 of 154 (77%) |
  | wan-editor | 43 | 3–11, median 7 | 175 of 257 (68%) |
  | relay-sandbox | 30 | 2–27, median 13.5 | 73 of 111 (66%) |

  So a slice typically has 4–5 checks proved by tests. If each got a new test, 100 slices would add about
  400–500 tests. That is why reuse comes first and why the budget below is about time, not count.
- **The Coder writes the fewest and fastest tests that prove the checks:**
  - It first looks for an existing test that covers a check, or one it can extend, before adding a new file.
  - One test per check by default.
  - No real network, no sleeps, no starting the whole product, unless the check is about exactly that (proof
    `product`).

  Its prompt says so, and its report names which checks reused existing tests (`covers` with `reused: true`).
- **Every test is kept** (owner, 2026-11-26). There are no "proof only" tests that are left out of the project;
  the time budget and the clean-up below keep the suite fast instead.
- **A time budget per project for the full test run:**
  - New setting `tests.fullRunBudget`, in minutes, default 3, in the project's records (`settings.json`).
  - **The full run is timed by Relay when the project is idle** (no slice building, at most once a day and after
    each milestone is done). It never holds up a slice.
    - Stored in a new `test_runs` table: `id`, `project`, `command`, `started_at`, `ended_at`, `passed`, `failed`,
      `slowest_json` (the slowest tests, when the runner reports them).
    - The full-run command is the project's own full command, `full-check-command:` in the project's `rules.md` (records), found
      the same way as the check command (0.15.1).
  - **Shown on the milestone page and in Settings › Tests:** "Full test run: 1 min 40 s of 3 min".
- **Over budget:** Relay files a Side Request by itself, "Bring the test run back under 3 minutes". Its checks
  are:
  - the full run is within budget;
  - every check that was proven by a test is still proven.

  An agent merges duplicates, speeds up the slowest, and removes tests that prove nothing new. It is tested and
  added like any slice. One such request at a time.
- **While a slice is built,** only the tests for what changed run (the project's check command, as today).
- **Tests:**
  - the idle full run is timed and recorded;
  - going over budget files exactly one Side Request;
  - a slice never waits for a full run.

#### D.7 Effort fitted to the tier

- **A new `effortFor(role, tier)` sits next to `routeFor`:** the quick evidence check runs on a fast model at low
  effort; Risky reviews at high. The owner's own per-chat choice of model wins.
- **It ships behind a setting,** and stays only if small slices get faster without more failures after adding.

#### D.8 Projects with no tests

- **When the project has no check command and none can be found** (the 0.15.1 search), Relay files one Side
  Request suggestion in "Needs you": "Set up tests for this project". It has **Add it** and **Not now**, and is
  never asked again after Not now.
- **Until there are tests:** slices are labelled "not proven by tests", and the tier is at least Normal.

#### D.9 Tests

- **Stages:**
  - a failing test run goes back to the Coder with no review;
  - each tier gets the check it should;
  - a Small slice gets exactly one quick evidence check.
- **Evidence:** a `proof: tests` item without a passing covering test is not met. A test that doesn't prove its
  item is a `must`.
- **Findings:**
  - `approved_with_fixes` ends without a second check;
  - `changes_needed` re-asks only the reviewer with open musts, with the change since;
  - a disputed finding goes back to its reviewer;
  - a third round goes to "Needs you" with re-plan and stop.
- **The suite budget:** the idle full run is timed; going over budget files exactly one Side Request; a slice
  never waits for a full run.
- **Restarts:** a restart in each stage resumes there (as `restart.test.ts` does today).
- **`riskOf`:** one test per row.
- **The careful setting is gone:** from the chat and the contract.

### Stage 4 decisions (owner, 2026-11-26)

1. **The Coder writes the tests; Relay runs them; an independent check sized to the change,** including a quick
   evidence check for small changes. No separate Tester.
2. **Every test is kept;** the time budget and clean-up keep the suite fast.
3. **The full test run's budget** defaults to 3 minutes per project, changeable per project.
4. **Findings the Coder disputes are ruled on by the reviewer who raised them;** the owner is never asked to judge
   code.
5. **After two rounds:** "Let Lead re-plan the slice" or "Stop the slice".
6. **The Quick / Balanced / Thoughtful setting is removed.**
7. **Projects with no tests get a one-time offer** to set them up.
8. **Screen changes wait for both the Reviewer and the UIDesigner.**

Confirmed by the owner on 2026-11-29, when stage 4 was gone through:

9. **The check's size is shown quietly on the slice:** one word on its page and at the Check step of its Activity
   ("Check: Small"), not on Board cards or Home.
10. **Effort follows the size (D.7), on by default:** the quick evidence check fast and low, Risky reviews high; the
    owner's own model choice for an agent wins; turned off again if small slices start failing more.
11. **The mock-up is signed off** (2026-11-29): `docs/design/mockups/proven-by-tests.html`. With it: the step
    "Code Review" is named **Check** on the steps row (a small slice gets only a quick evidence check); **Settings ›
    Tests** is a third tab beside General and Approvals (the full run against its budget, the budget, and the
    effort switch); a check's covering test and Relay's run of it are shown on Evidence; the stuck card on Home is
    "Couldn't settle" with Let Lead re-plan the slice and Stop the slice.

## Part E: Delivered and in progress

### What the owner sees

- **Home has three groups.**
  - **Needs you:** only decisions.
    - An agent's question.
    - Something an agent couldn't settle, with what it found and the choices named.
    - A slice or milestone the owner asked to approve.
    - A plan to agree, when plan review is on.
    - Usage limits.
  - **Working:** one line per slice saying its stage, the live line (C.5) and how long it has been going. For
    example: "Checking · Coder: fixing a small finding · 14 min". There is no "usually takes" estimate (owner,
    2026-11-26).
  - **Done:** finished slices from the last 7 days, newest first. Older ones are in their milestone's Done list.
    A slice the owner hasn't opened yet has a dot, which clears when it is opened. Each card shows:
    - what was asked;
    - what it does now, in one sentence;
    - its proof, for example "4 new tests, all 386 pass · reviewed by Reviewer, 2 small fixes made";
    - its files;
    - where it is: **"Live in your running product"** when the product is running (live reload has picked it
      up), otherwise **"In your project"**. There is no Run it button (owner, 2026-11-26): every slice goes into
      the project, and Home's one "Run the product" control runs it;
    - a link to its Activity.
- **Request changes** on a done slice:
  1. Opens a box on the card for the owner to say what should change, for example "split on sentences, not
     mid-word".
  2. Only **Send** passes it on; the button is disabled while the box is empty. Nothing goes to an agent before
     the owner has said what they want.
  3. Sending makes a new slice in the same milestone, linked to the original, with the owner's words as its
     brief. It starts building straight away, as a chat request does.
- **Revert** on a done slice:
  1. Asks first in the app: "Revert <title>? This makes a new slice that removes its changes from your project."
  2. If the slice changed the owner's data files, it also asks "Also restore your data from before this slice?"
     (the backup of B.3a).
  3. The revert is a new slice, tested and added like any other. History is never rewritten; the revert is a new
     commit on top. This replaces the earlier "no undo-merge" decision (decision 3).

### How it is built

- **Progress:**
  - `sliceProgress(sliceId)` (`src/runtime/board/progress.ts`) reads the pipeline's saved stage, its round, the
    reviewers it waits on, and the adding state.
  - It gets a row in the rule table. Home, the slice page, the chat card and the menu bar read it.
- **The done card:**
  - **Outcome sentence:** a new required `outcome` field on the builder's final `report_done`.
  - **Proof:** from evidence, checks, findings and `file_changes`.
  - **Where it is:** "Live in your running product" when `ProductRuns` has the project running, otherwise "In
    your project". No button, and no screenshots (decision 4).
- **Seen:** a new `delivered_seen(slice_id, seen_at)` table; opening a done slice writes it. The dot reads it.
- **Request changes:** `slice_save` with `follows: <sliceId>`, a new slice front-matter field, then `slice_build`
  with `askedInChat`-style go-ahead. The two link to each other on their pages. The text box is a kit piece; Send
  is disabled while it is empty.
- **Revert:**
  1. A slice with the generated plan "Revert <title>". Its one check is "the project's tests pass".
  2. Its build runs `git revert -m 1 <merge commit>` in its copy, using the commit Relay recorded when adding.
  3. Any clash is settled by the Coder, as in any slice.
- **`needsOf`** (`src/shared/needs.ts`) loses `add` (Part B) and gains `replan` (two rounds were not enough, D.2) and
  `set_up_tests` (D.8). Its row in the rule table
  changes with it.
- **Tests:**
  - the progress line shows the stage, the live line and the elapsed time;
  - Done shows 7 days; the dot clears on opening;
  - Request changes can't be sent empty, and makes a linked slice that starts building;
  - Revert, in a scratch repository, adds a revert and leaves the original in history; with data files changed, it
    offers the restore.

---

## Order of work

| Stage | What | Size | Release | Why here |
| --- | --- | --- | --- | --- |
| 1 | **A. The app**, with A.6 (views and instant buttons), running today's screens and engine | ~4 weeks | none | Everything after it is built once, in the app, not built in VS Code and redone. Instant buttons and agents that survive updates come with it. |
| 2 | **B. One kind of work** | ~1.5 weeks | none | The foundation for C, D and E: one path for every piece of work. |
| 3 | **C. Full visibility** | ~2 weeks | none | Needs B (every change belongs to a slice). D builds on its one-writer rule. |
| 4 | **D. Proven by tests** | ~2 weeks | none | The biggest time saving. Needs B (every build is a slice) and C (one writer per copy, the record findings join). |
| 5 | **E. Delivered and in progress** | ~1 week | **v1.0.0**, after the owner's try on argus | Needs D's tiers, findings and outcome. The extension is retired here. |

- **About 10–11 weeks in all.**
- **Each stage:**
  - is first gone through with the owner in conversation, reviewed and refined until it is exactly what the owner
    wants (decision 6);
  - starts with a mock-up of what the owner will see, for the owner to agree (design first);
  - is built on its own branch;
  - is tried by the owner in the app's dev build on the sandbox projects.
- **One release, v1.0.0, when all five stages are built** (owner, 2026-11-28). Only then is it tried on argus, as
  the finished product; what that try finds is fixed before the release.
- **The extension stays usable until v1.0.0.** Side Requests to it during the move are only for breakages.

### Stage 1 decisions (owner, 2026-11-26)

1. **One window for every project,** with a project picker. Relay handles several projects cleanly, with no
   bleed and no bugs (A.12).
2. **Home shows every project together,** each row labelled with its project; picking a project narrows it.
3. **Notifications only for what needs the owner:** a question, a decision, something agents couldn't settle.
4. **Four dark themes, all kept, chosen in Settings › General:** Original, Graphite, Midnight, Carbon (owner,
   2026-11-26). **The look** (spacing, type, shapes, density) is chosen separately in the mock-up from Current,
   Calm, Sharp and Bold; it is one look for the app, not a setting.
5. **Chats always open inside Relay,** never in a window of their own. **The chat flow is to be rethought** in
   the mock-up: today it is clunky and hard to follow.
6. **A narrow window switches to the compact one-column layout.**
7. **No right column** (owner, 2026-11-26: it repeated what the page shows and added overload). The window has
   three parts: the left menu, the list, and the open page. What a page needs is in the page; a slice's heading
   links to the chat it came from. This replaces the four columns of the 2026-11-20 layout.
8. **Subtle layering, not flat:** the left menu and the list share one darker base; the open page is a slightly
   lighter panel floating on it, with rounded corners and a soft shadow; the selected row and menu item lift
   slightly as cards; cards and buttons have a faint top highlight. Nothing looks 3D.
9. **List | Map on Roadmap and Agents, List | Branches on Git** (owner, 2026-11-26). Map fills the list and page
   area with a canvas you drag and zoom (scroll, −, +, Fit), on the plain panel with no grid; clicking anything
   opens it in the list view. Git's Branches is not a canvas: a linear branch history that scrolls like a page.
   - Roadmap: the project, its milestones, and the open slices of each, coloured by state, with dashed "waits
     for" links; a finished milestone is one node ("all 6 slices in").
   - Agents: who hands what to whom, labelled, with a blue line where work is being handed right now.
   - Git (Branches, scrolling, newest first): main down the left, each slice's branch with its agent steps merging back, and
     copies at work as open branches at the top. It replaces today's Git graph (`webview/app/next/GitGraph.tsx`)
     and team map (`webview/app/team/TeamMap.tsx`), which it is built from.

### Stage 2 decisions (owner, 2026-11-26)

1. **Everything that changes the project is a slice,** however small. The Lead never edits.
2. **The default milestone is called "Side Requests"** (id `side-requests`).
3. **The slice's card in the chat has "Change the plan" and "Stop".**
4. **One chat request is one slice.** The Lead doesn't split a request on its own. If a request is clearly two
   unrelated jobs, it says so in the chat and asks whether to split it.
5. **Finished slices fold under "Done"** in Side Requests, as in every milestone.
6. **The owner's data is backed up before each new slice reaches the running product,** keeping the last 10,
   with Restore.
7. **No "Review the milestone":** a milestone is done when all its slices are in.
8. **Every slice goes into the project as soon as it is proven; milestones are groups, not branches** (B.2).

Confirmed by the owner on 2026-11-28, when stage 2 was gone through:

9. **The owner reviews each slice** (outcome review "each slice"). A proven slice waits in In review; the owner
   can run it on a copy of their data, then approves it, which puts it into the project, or asks for changes.
10. **The Lead never edits, even for a one-word fix** (decision 1, confirmed): it becomes a tiny slice a builder
    makes, tested and shown on the Board.
11. **A chat request goes in the milestone it belongs to,** and in Side Requests only when none fits.
12. **The mock-up is signed off** (2026-11-28): `docs/design/mockups/one-kind-of-work.html`. With it: Side
    Requests' tag on cards is `Side`; a slice waiting for review says so once on its card (not "Ready to approve"
    and "Ready for your review" both); the step "Merging" keeps its name, and now means going into main.
13. **Mock-ups and reports asked for in a chat are kept in Relay's records for the project, not in the project**
    (owner, 2026-11-28). Helpers in a chat only look; UIDesigner saves with `save_design`, Writer with
    `write_report`. A mock-up the owner wants built is named in the slice's tasks.
14. **The workflows that build outside the roadmap go** (owner, 2026-11-28): `/feature`, `/bugfix` and `/pr`.
    Asking Lead in a chat does the same through a slice. `/research` and `/plan-milestone` stay.

### Stage 3 decisions (owner, 2026-11-28)

1. **Activity replaces the History tab** on a slice's page: one record, not two lists of the same events.
2. **One commit per slice, not one per step** (this replaces C.2's step commits). The project's history stays
   short. Each agent turn that changed files is recorded by Relay (`file_changes`, from the change Relay already
   measures after every turn) with the agent, the task, the files, their lines and the reasons; Activity and a
   file's history read that. The slice's one commit lists each file's reason in its message.
3. **The live line shows on Home's Working rows and on Board cards.**
4. **No "Agents and timeline" panel** (owner, 2026-11-28): Activity holds its timeline, every agent in Activity
   opens its chat, and the plan's tasks are on Overview. Beside a slice's build chat it becomes a link to the
   slice's Activity. (Stage 1 decision 7 already removed the right column C spoke of.)
5. **The mock-up is signed off** (2026-11-28): `docs/design/mockups/full-visibility.html`, with Activity as
   variant **A2**: one timeline, an agent initial chip on the line with the kind as a small badge, grouped under the
   step names, one line per event said once, same-round events merged, details unfolding from the line. Home's
   working row keeps one time (the live line has no "· 7 min" of its own); every name in Activity has one style.

### Stage 5 decisions (owner, 2026-11-26)

1. **No "usually takes" estimate** on working slices; elapsed time only.
2. **"Request changes"** (the owner's name for it): the owner writes what should change in a box on the card first,
   and only then sends it. It becomes a linked slice in the same milestone that starts building straight away.
3. **"Revert"** (the owner's name for it). It asks to restore the data too when the slice changed it.
4. **Home's Done shows the last 7 days;** older slices live in their milestone.
5. **Unseen done slices have a dot,** cleared when opened.
6. **No Run it button:** every slice is in the project, and the running product shows it through live reload.
7. **Product is its own section of each project** (B.3b), replacing Home's run box and Settings' Run the product tab.
8. **The mock-up, [`docs/design/mockups/delivered.html`](../design/mockups/delivered.html), signed off (owner,
   2026-11-29).** What it settles beyond the above:
   - **Home's Done rows** carry the title, the one-sentence outcome and the time, with an accent dot before the
     time while unseen. Proof, files and where it is are on the slice page's done card only; "Merged as <commit>"
     leaves Home (the commit stays on the slice page's top line). Where it is is not repeated on Home: its
     "Product running" pill already says it.
   - **The done card** (top of a done slice's Overview): Asked (the plan's outcome, moved there from under the
     title), Does now, Proof, Where, its files; Request changes and Revert. No Activity link (the tab is just above).
   - **Request changes** reuses the review card's text box, Send and Cancel, with one hint line; the new slice is
     "Changes to <title>" in the same milestone, building at once. "Follows" / "Followed by" / "Reverted by" are a
     quiet link on the line under the page's bar, on both pages.
   - **Revert** asks in one dialog; when the slice changed the owner's data, two choices in it, "No, keep my data as
     it is" chosen by default. Its button is the main colour, not red. While a revert is building, the original's
     Revert is hidden. The revert slice goes in the same milestone.
   - **The working row:** the stage word as the app says it ("Check"), the live line, the elapsed time.
9. **"The tests pass" is never a check with a missing covering test** (found by the mock-up: every done Pocket
   Notes slice read "6 of 7 checks proven"): fixed in this stage.
10. **"Ask for changes" (before a slice goes in) and "Request changes" (after) keep their two names.**

### Stage 1 in steps

Stage 1 is the largest, so it is broken down:

1. The Electron shell: main, preload, engine process, today's screens loading in a window with the new bridge.
   Projects list, store copy from VS Code, the lock.
2. Relay's records out of the project (A.4b). Settings in `~/.relay/settings.json` with the import; `project_state` for the 11 VS Code-side keys; the
   log file.
3. Move `host.plan.*` and the agent tools' roadmap actions into the engine (the largest move, 31 requests).
4. Move git, knowledge, team, subscriptions, health, setup, run and said.
5. Dialogs in the kit; the diff viewer; "Open in VS Code".
6. Views and instant actions (A.6), screen by screen, Home first.
7. Theme tokens.
8. The menu bar, notifications, quit and update with waiting for agents, start at log-in.
9. Packaging, the release script's build, install and update-with-waiting.
10. Several projects kept apart (A.12) and its tests. **Built 2026-11-27** (with the new Home, mock-up
    `docs/design/mockups/project-home.html`, signed off): one engine process per project, all started with Relay,
    so a project's store, lock, log, tool server and copies are only its own and no request needs a project id;
    the window has a line to the project it shows, and Home across every project a line to each. The switcher at
    the top of the sidebar (⌘0 all, ⌘1–9 a project), "Add a project…", the window reopening where it was left
    (`window.json`), the menu-bar count and quitting across every engine. With every project shown, the sidebar has
    Home, Agents and Subscriptions only. Removing a project is in Settings › General. One engine reads the AI
    tools' models and usage and shares the reading with the others. No total limit on agents at once (owner,
    2026-11-28: built, then taken out).
11. The owner tries it on the sandbox projects. App tests dropped by the owner (too slow). argus waits for v1.0.0.

---

## The design mock-up

**The click-through: [`docs/design/relay-app.html`](../design/relay-app.html)** (open it in a browser; nothing to
install). It is the source of truth for how the app looks and behaves: layout, styling, every screen, and what
each button does. It uses the owner's real projects as its example data (owner, 2026-11-26). Built screens are
checked against it.

Once every stage has been gone through and its decisions settled, a full click-through mock-up of the app is made
for the owner's approval, before anything is built. It is the last step of the walk-through (owner, 2026-11-26).

- **It shows every part of the app:**
  - the window, the rail, the project picker, Home across projects;
  - the Roadmap with Side Requests;
  - a slice's page with its stages, Activity, evidence and changes, and no right column;
  - the diff viewer with notes;
  - the live line on working rows;
  - the rethought chat flow;
  - "Needs you" in each of its kinds;
  - done cards with Request changes (and its box) and Revert;
  - Settings;
  - the dialogs;
  - the menu bar and a notification;
  - the narrow layout.
- **It is seeded with real-looking data from the owner's projects,** in light and dark.
- **It settles the look** (stage 1 decision 4).
- **Building starts only once it is approved.** Stage 1's plumbing does not depend on the look, but every screen
  built afterwards follows the mock-up.

## What is needed from the owner

- **The app's name and icon.** "Relay" and today's icon, unless the owner wants otherwise.
- **The decisions below.**
- **Time to try each stage** in the dev build, as with the extension today.

## Decisions for the owner

Answered by the owner on 2026-11-26:

1. **A request made in a chat is built straight away:** asking is the go-ahead. Slices planned on the Roadmap
   wait for Build. **Yes.**
2. **Small changes have no full review,** proven by the tests Relay runs. Since replaced in stage 4: they get a
   quick 1–2 minute evidence check by a fast model, because there is no separate Tester (see Stage 4 decisions).
3. **"Revert"** (named by the owner; first called "Take it back") as a new slice that removes a change, never a rewrite of history. **Yes, add it.** This
   replaces the earlier "no undo-merge" decision.
4. **Screenshots as evidence: no.** It would be too slow. The owner runs the product and looks around instead.
   Stage E of the layout design stays parked. Since every slice goes into the project, the running product
   (Home's "Run the product", with live reload) already shows it; a done card says "Live in your running
   product" rather than offering a button.
5. **Start Relay at log-in: yes,** on by default.
6. **Order of work:** each stage is gone through with the owner in conversation, one at a time, reviewed and
   refined until it is exactly what the owner wants, before it is built.

## How we will know it worked

Measured on argus, before and after each stage, from the project's store.

| Measure | Now (argus) | Target |
| --- | --- | --- |
| Work done outside the roadmap | every chat job | none |
| Builds run outside Relay's pipeline | 8 of 10 | 0 |
| Time from build start to added, normal slice | 37–38 min | ≤ 20 min |
| Time from build start to added, small slice | not measured separately | ≤ 8 min |
| Reviewer minutes per Coder minute | 1.6 | ≤ 0.6 |
| Review rounds per slice | up to 3, unbounded when the Lead ran them | ≤ 2 by rule, median 1 |
| Time from finished to added | up to 5½ hours | ≤ 3 min |
| Changed files with an agent and a reason recorded | none | all |
| Press to visible effect | not measured | ≤ 100 ms |
| Agent steps cut off by a Relay update | all in flight | 0 |

## Risks

| Risk | What could go wrong | How it is handled |
| --- | --- | --- |
| A long gap with nothing usable | Stage 1 is about 4 weeks before the app does what the extension does. | Engine and screens move unchanged; the extension keeps working; the app's beta is tried alongside. |
| Store migration | The copied store is wrong or the old one is damaged. | The old store is never written; the copy is checked by opening it and running recovery before the extension is told to stop. |
| PATH and tools | An app from the Dock doesn't see the owner's tools. | The login shell's environment is read at start; agents already start through a login shell; the app test covers it. |
| `node:sqlite` in Electron | The bundled Node lacks it. | Electron 35 or later, a start-up check, and a packaging test. |
| Losing editor features | Gutter notes, language-server lookups. | Notes move to Relay's diff viewer; the knowledge loss is measured. "Open in VS Code" stays for anything else. |
| More commits in the project's history | A commit per agent step. | They are what makes history readable without Relay. Merged with a merge commit, so the owner's branch still reads one merge per slice. |
| Installing over a running app | The release script replaces Relay while it is working. | The script asks Relay to wait for agents and quit first, and only replaces it once it has quit. |

## Ideas for later

### From Mainplane (parked by the owner, 2026-11-28)

[Mainplane](https://github.com/mainplane-ai/mainplane) is an open-source agent harness: it runs the model loop
itself, on computers joined into one network, with a web and phone interface. It answers a nearby problem (any
agent work, on any machine), not Relay's (software built slice by slice, reviewed with evidence, merged). It has no
worktrees, merges or review, and its project state is text the lead agent writes. Relay keeps its own architecture:
the vendors' CLIs do the work, and the store decides every status. These ideas are worth taking later, most useful
first. None is started.

1. **Every agent reads the owner's own words.** A read-only agent tool gives the owner's messages to Lead, word for
   word, newest first. Builders and reviewers read it before starting and before asking anything. Today a build
   knows only its spec and what the coordinator passes on (`src/runtime/slices/SliceRuns.ts`). Example: the owner
   says "the export button is grey until there is something to export", the spec says only "add an export
   button", and today the builder and reviewer both miss it.
2. **"Waiting", with a reason.** A third state beside "needs you" and "working": stuck on something outside the
   project, with one line saying what ("waiting · the App Store review"). Projects sort: needs you, stopped,
   waiting, working. A new status in the store, decided in one place (`docs/how-relay-works.md`).
3. **A handoff note.** Before a session runs out of room, or when it cannot be resumed, the agent saves a short
   note (goal, the owner's latest asks, state, next step, files), and a new session starts from it. Today a session
   that cannot be resumed shows "context not restored" and starts knowing nothing
   (`src/runtime/sessions/SessionManager.ts`).
4. **Timers an agent sets.** "Message me in 30 minutes", or on a cron, delivered to whichever session is live,
   across restarts. Goes with 2: a waiting project checks back by itself.
5. **Ask on the side.** A third choice on the Queue arrow, beside Queue and Steer: the question goes to a copy of
   the chat, and the agent carries on undisturbed. Claude Code can copy a session (`--fork-session`). Codex and
   Antigravity are not checked.
6. **A gallery of the kit.** One dev page with every component in `webview/app/kit`, light and dark.

Not taken: dashboards written by agents (against one rule per fact), a prompt-cache warmth mark (matters for API
billing, not subscriptions).

**Reaching Relay from a phone, through the owner's home server.** The work stays on the Mac: the owner does not
want code worked on the server. Relay runs on the Mac as it does now and keeps a connection out to the server. The
server, which is always on, keeps a copy of what the screens show, holds answers and messages while the Mac sleeps
and hands them over when it wakes, keeps timers, and sends phone notifications. Phone and browser reach it over
Tailscale, each device signed in by QR code and revocable. The phone can answer, approve, chat and stop, but not
change settings or access. The phone has three screens: Needs you, Projects (status and line), Chat. Relay can keep
the Mac from sleeping while agents work; with the lid closed it can only stay awake through a setting the owner
switches on. It is feasible because the screens already talk to the engine over one message line
(`webview/app/bridge.ts`), and the engine does not import Electron. Rejected: the code on the server (the owner's
call), and Mainplane's split of a brain on the server with the Mac as a worker (most of the engine would be cut in
two, and work still stops when the Mac sleeps). Needed from the owner first: what the server runs, and whether
Tailscale is fine.

## After 1.0.0: the Project page (owner, 2026-11-29)

Decided after the first real use of the app, from the mock-up `docs/design/mockups/first-use-fixes.html` (screens A
and B; its screens C, the Roadmap read at 100% and the short milestone tags, were built first). Built on
`feat/perf`.

1. **One page, Project, replaces Home.** Left, the permanent conversation with Lead for this project; right, a
   narrow column (360 px): Needs you, Working now, Done in the last 7 days (the latest five, then "Show all N"),
   Milestones. A part with nothing in it is not shown. A slim top line: the project's mark and name, whether it runs
   ("Not running", "Running …"), and the one sentence on where it is. No "Up next" on this page (Build and "Plan it"
   stay on the Roadmap, the Board and a slice's page), and no New chat button.
2. **The rail:** Project, Run, Roadmap, Board, Knowledge, Git, Agents, Subscriptions; Settings at the foot. Run is
   the old Product, renamed wherever the owner sees it. Chats is gone from the rail.
3. **The project's chat.** Each project has exactly one permanent chat with Lead. It is made on first need, is in
   no list of chats, and cannot be renamed or deleted. Which chat it is is said in one place (`project_chats`).
4. **Relay's notes.** Set-up suggestions (the tests command, what copies need, a roadmap from a plan file, anything
   the set-up check marks to do, and the one-time offer to have tests set up) arrive in the project's chat as quiet
   notes from Relay, with their buttons and "Not now". Acted on, a note says what was chosen and what Relay did.
   They are not cards, are not counted, and are no count on Settings. A note is left once per suggestion; one whose
   reason goes away by itself says so and closes. A note starts no reply and is no message to Lead.
5. **Needs you holds only decisions:** an agent's question, a failure with its named buttons, a review, a plan to
   agree, a usage limit. Each is answered in place. (A usage limit is not a card yet: a reply it cut off says so in
   its chat, and Subscriptions counts it. Making it a need is still to do.)
   - One question is answered on its card: the pill and where, the slice's title, who asks and the question itself
     (to four lines, whole on hover), its answers one to a row and never cut, and "Something else…" with Send.
   - Several questions one agent asks at once are one deck: the card says "3 questions from Lead." with Answer; in
     the chat, one question at a time, each answer kept, Back, Skip or Next, the answers to look over, and one Send.
     They reach the agent as one message, a skipped one said as skipped.
   - What Lead itself asks in the project's chat is answered in the conversation, with no card; it adds one to the
     count on the rail's Project.
6. **Earlier chats.** A quiet button at the head of the conversation opens the side panel: the old chats, one line
   each, with no state, and "Delete chats older than a week" at its foot. "Chat with it" on an agent's page starts
   a chat with that agent alone. A slice opens "its work".
7. **Lead's memory.** In the message box's own row, after who answers: a small bar and "Lead's memory: 62% used",
   from what the AI tool reports; plain, amber from 75%, red from 90% (the rule of the usage bars). The same piece
   on any chat. A tool that reports nothing shows no meter and no "Start fresh".
8. **Start fresh is a hand-off, not the AI tool's own compacting.** Pressed, or by Relay itself at 80% once the
   agent has finished its reply (never mid-reply, never while a question of its is open): the agent is asked, unseen,
   for a hand-over note; its session with the AI tool is closed; a new one is started for the same chat, told the
   note and the project as it stands. One quiet line in the thread says so. If the note cannot be had, nothing is
   closed, and the chat says why. Agents can read earlier messages of their own chat back (`chat_history`).
9. **Home across all projects** is unchanged; its links go to each project's Project page.

How it was built, and what differs from the mock-up, is in the commits on `feat/perf` of 2026-11-29 and in
[how Relay works](../how-relay-works.md) (the rule table) and [how it should look and feel](../look-and-feel.md).

## Noted while writing this

- **The documents disagree with the code about who starts a slice's build.** `what-relay-is.md` says the owner
  starts each build from the Roadmap. `src/host/plan.ts:321` starts agreed slices by themselves. Decision 1
  settles this for chat requests; for Roadmap slices, the code is corrected to the document in stage 2.
- **The Run view can merge a chat job's copy without running the tests** (`RunView.tsx`, `worktree.merge`). Part
  B removes it.
