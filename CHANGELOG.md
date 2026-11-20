# Changelog

## 0.7.2 (2026-11-20)

- **The "Requested → Done" checklist no longer marks good news as a failure.** "14 passed, 0 failed", "no
  errors" or "did not fail" were shown with a red cross; a problem word now counts only when it is not denied
  or zero. Each point keeps its own sub-points (a file list under "What changed" was dropped), and "Still open"
  with nothing under it is done and says "nothing".
- A job card's agent lines keep their marks inside the card, instead of on the chat's line beside it.

## 0.7.1 (2026-11-20)

- A git row you act on (such as "Drop it") goes away at once, instead of up to five seconds later; and
  dropping a stash that is already gone is no longer reported as an error.

## 0.7.0 (2026-11-20)

**See what Relay does with git.**

- **Library › Git activity**: everything Relay did with git in this project, by day, each step tagged "your
  checkout" or "job copy": a copy made, work committed, your latest commit brought in to test against, work
  added (and your own changes put back on top, or set aside), a refusal with what git said, links left out,
  copies removed, reports committed. What Relay left behind is at the top. Relay never commits your own work,
  and never pushes.
- **It tidies up after itself.** A stash of your changes that is exactly what your files hold now, and a
  finished job's copy that holds nothing, go by themselves (and are recorded). A stash that differs is a row
  in Needs you, with Compare and Drop it.
- **A heads-up before adding goes wrong.** Every few seconds, a dry run (nothing touched) checks each job
  under way against your uncommitted edits. Where they change the same lines, Home says so, with "Add and
  combine my changes" once it is waiting to be added, and "Show the overlap" (the job's file beside yours).
- **A job's side panel shows its git**: its own branch and folder, where it started, whether your branch has
  moved on, its commits and files, exactly what its tests passed on, and what adding it would do to your
  edits.
- **"Your project" on Home**: your branch, the files you have changed, jobs to add, job copies, and Relay's
  last git action.
- A finished job's copy holding only Relay's own `node_modules` link is no longer kept forever (it was
  reported every minute as left over).

## 0.6.3 (2026-11-20)

- **A folder Relay links into a job's copy (such as `node_modules`) is never part of the job's work.** A
  `node_modules/` line in .gitignore does not cover a link, so the link was committed with the work, and adding it
  would have replaced your own folder with a link to itself. One committed by an earlier version is taken out
  before the work is added.
- **When adding a job's work is refused, you are told what git said**, instead of "changes of its own in the
  way", and it is in Relay's log.
- **Your own changes set aside while adding are always put back, or you are told where they are.**

## 0.6.2 (2026-11-20)

- **Your own uncommitted changes no longer stop a job's work going in.** When they change other lines than the
  job's, Relay adds the work and puts yours back on top, still uncommitted (held in git's stash until they are
  back, so nothing can be lost). When they overlap, the card names the files and proposes one step, "Add it and
  combine my changes": yours are kept in a named stash, the work is added, and the chat that built it puts yours
  back on top, combined. Nothing of yours is committed.
- "Have it fixed" is offered only where an agent can fix it; for anything else, "Try again".

## 0.6.1 (2026-11-20)

- **Knowledge upkeep no longer undoes your edits.** A quick check or deep research working in your own project
  folder put back every other file that changed while it worked, including edits you (or another chat) made in
  that time. It now names those files in its chat and leaves them, to undo there if the check made them. In a
  job's own copy of the project, where nobody else works, they are still put back.
- **Knowledge upkeep is no longer reported as a read-only agent breaking its rule.** Researcher only looks in
  ordinary chats, but writing a topic's files is what upkeep is for, so those chats may change files.
- **The Plan board's roadmap overview fits long milestone names**, which wrapped at every hyphen, and a roadmap
  with nothing planned yet says so once instead of on every milestone.
- Starting a knowledge check is no longer reported as a slow screen: it waits on an agent being started.

## 0.6.0 (2026-11-20)

Relay is rebuilt on a new engine (design: `docs/design/relay-rewrite-brief.md` and
`docs/design/relay-product-on-new-engine.md`). Agent files, knowledge, rules, workflows, the roadmap, specs and
reports are read as before.

**The engine**

- **No agent waits on another.** An agent in charge hands out tasks, ends its turn, and is woken by each report.
  The old blocking hand-offs are replaced by `run_create`, `task_create`, `worker_start`, `report_done`, `ask`,
  `consult`, `gate_create`, `review_loop_start`, `spec_signoff_start` and `check_start`.
- **A durable record of every chat and job**, so nothing is lost when the window closes: work under way is carried
  on when it is back, from where it was, without anything being done twice.
- **A copy of the project per job** (a git worktree), merged back one job at a time, with the tests run again on
  the combined work first. A clash or a failing test stops it with your project as it was.
- **Relay runs your tests itself**, and a test result or a review counts only for the exact files it was made on.
- **Every child process is recorded** and ended with its chat.

**The product**

- **The Relay panel, redesigned** around three places: **Home** (an inbox: what needs you, what is working, what
  is up next, what was done today), **Plan** (the roadmap at a glance, then a board per milestone: Up next,
  Building, Checking, In project) and **Library** (agents, knowledge, AI tools and past chats in one searchable
  list). Anything opens in one side panel; ⌘K does anything; one status language everywhere (needs you, working,
  done, problem, not started).
- **Your subscriptions at a glance** in the panel's footer, each AI tool with its fullest limit; a click opens a
  drawer with every limit, when it starts again, and who runs on it.
- **A new chat**: input on the right, one timeline of what happened on the left, a pinned line for what matters
  now, each job as one card that updates in place, "Requested → Done" as a checklist, and helpers' own chats
  beside yours. Interrupt an agent with a message; `/` starts a workflow. Attach files and pictures by dragging
  them in or with the paperclip.
- **One viewer for files**: Markdown, PDFs, pictures, web pages and code open in Relay's own viewer from every
  Preview and file link.
- **Agents**: an editor for every agent, for all projects or one; access levels Read only, Auto and Asks; fallbacks
  when an allowance runs low; how thoughtful a chat is (Quick, Balanced, Thoughtful). The **team map** shows who
  hands work to whom, and points out hand-offs to agents that do not exist, loops, and agents nothing reaches.
- **Planning**: roadmaps, milestones and slices with what each needs first; agreeing a spec; building a slice
  through build, tests, review and an item-by-item check of its acceptance list; several slices at once where
  their files do not meet; the whole roadmap as a map.
- **Knowledge** given to an agent when its task touches it, once; kept up to date by quick checks and deep research;
  suggestions from agents wait for your yes or no.
- **Subscriptions**: your AI tools, their models (read from the tools themselves), pinned tool versions with a
  tested Update, and usage.
- **Workflows** run again (`/feature`, `/bugfix`, `/research`, `/pr`, `/release`, ...), carried on after a restart.
- **Adding a job's work** says what happened: a clash, failing tests or a file of yours in the way are named, with
  what to do. Its report goes into your project's history with it.
- **Past chats** can be deleted several at a time, or all those older than a week.
- **Steadiness**: a soak test of builds cut off by restarts at awkward moments; live runs of easy, medium and hard
  builds in parallel, with Relay restarted part-way; budgets for a long history; a broken screen says so and
  leaves a trace in the log, without any of your text. Relay watches itself for stuck work, lost replies and
  leftover copies, on your machine only.
- Removed: the VS Code chat participant and its proposed APIs (Relay needs no start-up flags), telemetry code, the
  install script, remote servers and chat import.

## 0.2.0 (2026-11-15)

First Relay release.

- Agent files (`~/.relay/agents`, `<project>/.relay/agents`): named agents with their own provider, model, effort,
  fallbacks, icon, instructions and hand-off targets.
- Hand-offs between agents from different providers, shown as collapsible subagent blocks that report back the
  final message, changed files and status.
- Agent picker lists your agents; model picker with a Provider → Model → Version chooser.
- Works without Copilot (Relay provides its own chat model); no telemetry.

Earlier history (from the extensions Relay grew from) is in the git log.
