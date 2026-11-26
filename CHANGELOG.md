# Changelog

## 0.15.2 (2026-11-26)

- **Adding a chat's work shows how it stands.** Pressing "Add to project" on several jobs looked like nothing
  happened: jobs are added one at a time, each tested with what went in before it (a minute or two each), and the
  card stayed exactly as it was meanwhile, or vanished while its tests ran. Now the card says "Waiting its turn"
  or "Being added", with no buttons to press meanwhile, and is not counted as needing you. If it was not added,
  the card says why, with "Test and add again". Pressing Add twice no longer queues the same job twice.
- **A chat's job that clashes, or whose tests fail once combined, is fixed by its builder first**, as a slice's
  already was: the agent that built it settles the clash or fixes the failure in its own copy, the tests run
  again, and it is added. You are asked only if that does not work.

## 0.15.1 (2026-11-26)

- **"The tests fail" only when tests really failed.** Relay guessed a project's test command from its files
  (`cargo test` for a Rust project). Where that program is not installed (argus builds its Rust inside Docker),
  the guess could not even start, and Relay called that "the tests fail once it is combined with your project",
  so work could never be added. Now:
  - A test command that cannot start is told apart from failing tests, and is never held against the work.
  - An agent reads the project (its Makefile, scripts, AGENTS.md, CI) and finds the command its developers
    really run on this computer. Tests run with `RELAY_PROJECT` set to your project's folder, so the command
    can use tools kept there (such as a local Python environment) from inside a job's copy; any folder a copy
    must have is linked in. Relay keeps both in `.relay/` and runs the tests with it. Nothing is asked.
  - If no way to run the tests is found, the work is treated like a project with no tests, and the chat says why.
  - Work held by the old false failure is tested the new way the next time Add is pressed.

## 0.15.0 (2026-11-25)

- **`.relay/` is looked after by Relay, end to end.** It stays in your project and in git (a fresh clone has
  your plans, knowledge, agents and rules), but it now has one live copy, your project's own folder, and Relay
  is its only writer:
  - Relay keeps `.relay/` committed by itself, a few seconds after it changes and before each job's copy is
    made: only `.relay/`, never anything you have staged, with a message that follows the project's commit rule,
    and never during a merge or rebase of yours. Nothing asks you about it.
  - A job's work never contains `.relay/`. What an agent or a knowledge check changes there in a job's copy
    goes to your project's own `.relay/` straight away; a job's merge holds only its code.
  - So these are gone for good: "Work to add" cards for knowledge stamps, merges held up by Relay's files,
    plans written in a copy not reaching the Roadmap, and Relay's separate commits for receipts and its own files.
  - A plain chat's job whose work is already all in your project (its agent merged it, or it only wrote plans
    or knowledge) is closed and its copy tidied away by itself.

## 0.14.2 (2026-11-24)

- **Projects with their own rule for commit messages.** A project can refuse commits whose message does not follow
  its rule (a commit-msg hook, such as a Conventional Commits check). Relay used the job's title as it was, so adding
  the work failed with a vague "could not be committed". Now every commit and merge Relay makes is checked against
  the project's rule first; a message the rule refuses is rewritten by an agent, told what the rule said, and
  checked again. If none passes, nothing is committed and you are told the rule's own reason.
- **Asking for changes on a slice works even after its agent wrapped up.** Lead could close a slice's job
  (`run_finish`) once the reviewers approved, while the slice still waited for your review, and then "Ask for
  changes" failed with "is not an active run of yours". A slice's job is now closed only by Relay, when the
  slice is merged; and a job closed early before this fix is opened again when you ask for changes.

## 0.14.1 (2026-11-24)

- **No more false "Work to add" cards.** When Lead merged a job's work itself, Relay's knowledge check could
  then stamp a topic's "verified" date in the job's copy, and that one line made the whole job look unadded.
  The cards counted every file the job ever changed, and the copies were never tidied away. Now only what is
  really not in your project counts: Relay's own leftover files go in by themselves (or, for a stale stamp, are
  let go), and the copy is removed.
- A "Work to add" card is named after the job ("Front plate: make several draws and pick one"), not its chat,
  and says plainly how many changed files are not in your project yet.
- Agents are told the truth about knowledge notes: one is added at once, with nothing for anyone to accept.

## 0.14.0 (2026-11-24)

- **A chat that is not part of a slice is part of Relay's workflow.** Work started from a plain chat used to be
  invisible outside that chat. Now:
  - While an agent in it is at work, the chat is under Home's Active, beside the slices being built, with who
    is working and on what.
  - When its job has finished work in its own copy, that work is under Needs you as "Work to add", counted like
    everything else, with Add to project and Throw away, and its files, commits and branch on the same page. Its
    chat says "Needs you" until it is dealt with. (Agents already told you it would be there; now it is.)
  - Its branch is drawn on the Git picture, named after its chat, and a commit on it opens the chat.

## 0.13.3 (2026-11-23)

- **Changed files in a chat look like changed files everywhere else.** The list under an agent's reply, the
  files left to keep or undo, and a job's changes used a plain list of their own. They now use the same file
  row as the Git screen: the file's name, what changed in green and red, and its folder under it. An added
  file has its own icon, a deleted one is struck through, and a picture says "binary".

## 0.13.2 (2026-11-23)

- **The job strip above a chat reads left to right with clear arrows.** The yellow "back" arrow before a second
  try is gone: the order already shows the work went back to its builder. The joins between steps were faint
  lines; they are now arrows you can see.

## 0.13.1 (2026-11-23)

- **The chip on a subscription says "Update to connector".** It said "Update available", which read as an
  update to the AI tool's own command-line program. It is the package Relay starts the tool through that has
  a newer version.

## 0.13.0 (2026-11-23)

- **Agents open what they made for you, instead of giving you a command to run.** An agent you talk to has a
  new tool that opens a file in the middle of Relay's own window (a mock-up, a page, a picture, a document),
  never in a VS Code tab, and is told to use it and never to hand you an `open ...` command or a path to find.
- **A web page is shown live inside Relay.** A mock-up, or any page a chat names, used to open in a tab of its
  own. It now shows in the middle of Relay with Back, Reload and Open in browser, its own scripts running in a
  sealed frame with nothing from the network. Relay serves it to its own window from this computer only.
- **Code blocks in a chat have a Copy button.** It shows when the pointer is over the block.
- **Up and Down in the message box go back through what you said before**, as a terminal does: Up on the first
  line shows the message before, Down on the last line the one after, and past the newest you get back what
  you were typing. It works in a chat and on the new chat screen, across all chats of the project, and starts
  from the messages you send from now on.

## 0.12.0 (2026-11-22)

- **A slice's page has a Knowledge tab.** It lists which knowledge topics each agent that worked on the slice
  was given: who (in charge, built it, checked it, reviewed it), whether the whole topic or only its contents
  page, when, and how large. It covers every build of the slice, and a topic opens its page.
- **The new chat screen has a large message box and uses the width it has.** The box was being squeezed to one
  line, with its Start button cut off, whenever the screen was taller than its pane; it now keeps its size and
  the screen scrolls. The lines under the headings and the list of recent chats are gone (your chats are in the
  Chats list).

## 0.11.0 (2026-11-22)

- **Agents can work the roadmap from a chat.** An agent you talk to can now do what the buttons do: add or
  change a milestone or a slice, delete one (you confirm first), start a build, try a failed item again, send
  back a slice that waits for your review, and say by hand that a slice is done or not done when Relay has it
  wrong, with its reason kept in the slice's History. It can also start and stop the product, run the tests on
  a slice, a milestone or the project, and read what the Git and Knowledge screens and "Relay noticed about itself" show. Approving,
  merging and committing your own changes stay yours. Each of these is the same action as its button, so a
  chat and a screen cannot disagree, and what an agent asked for shows in History with its name and its chat.

## 0.10.1 (2026-11-22)

- **Checking what a chat changed is fast in a large project.** Each check made git re-read every file in the
  project, which took 1.5 to 2 seconds in a large one and showed up under "Relay noticed about itself" as a
  screen waiting for session.changes. Relay now keeps its record of the folder between checks, so only the
  files that changed since the last one are read. The first check after Relay starts is still the slow one.

## 0.10.0 (2026-11-22)

**One look, one rule for every status, and you can run what you are asked to approve.**

- **One kit, one look.** Every screen is now built from one set of pieces (panels, rows, chips, buttons, the
  bar at the top of each pane), so lists, pages and cards look and behave the same everywhere. All three panes
  start with the same fixed bar: the name on the left, the page's buttons on the right, at most two with the
  rest under More. Text-link buttons are gone. Lines added and removed are always green and red.
- **One rule for every status.** What needs you is now one list, and Home, the counts on the rail, the chat and
  agent lists, milestone cards and the VS Code status bar all read it, so they can no longer disagree. The
  same goes for where a slice is, how a milestone or a chat stands, a job's word and colour, and usage limits.
  Fixed on the way: a plan to agree that also waits for another slice was missing from Needs you; a question
  asked in a chat after it was marked done was hidden; the status bar count left out slices and milestones.
- **Run it before you approve it.** A slice or a milestone that waits for your review has **Run this slice** /
  **Run this milestone** on its review box, first in line. A slice runs from its own copy, since it is merged
  nowhere yet. It says what is running and that it is not merged, and stops when you decide. Home's Run lists
  slices waiting for your review too.
- **Starting and stopping are shown.** Every button that starts or stops the product shares one running state:
  a click shows "Starting…" or "Stopping…" at once, on all of them, until it has finished.
- **A slice's page** has four tabs: Overview (what waits on you, and its plan, with "Edit with agent"),
  Evidence, History (a timeline for each revision) and Git (where it merges, its own copy, its commits and
  files, what Relay did). **Review plan** in the bar of a slice and of a milestone opens a chat with Lead about it.
- **Chats.** What is said to the agent is on the right (yours in the accent colour, Relay's and other agents'
  in a quieter blue); the agent's work is a timeline on the left. A chat's status is beside its name, the same
  word as in the list. A question is the last thing in the reply, shown once. A chat opens at its end. The
  list is two panels: Recent (the last ten) and Older.
- **Agents and Knowledge.** An agent's page and a topic's page show everything their editors do, read-only;
  **Edit** turns the same page into the form, and Save or Cancel turn it back. A topic's files open in the
  middle of Relay with Back. The right pane says only what the middle does not.
- **Subscriptions** is its own section (renamed from Usage): one panel for each AI tool, and a page for each.
  A limit's bar turns amber from 85% and red when it is reached, the same as its mark.
- **The rail** is Home, Roadmap, Chats, Agents, Knowledge, Git, Subscriptions, then Settings. The Collapse
  button is gone: Relay always opens full, and the setting for it is removed. Settings has two tabs, Approvals
  and Worktrees; what is left to set up shows at its top when there is any.
- **Tidier inside.** About 5,000 lines of old screens and unused styles were removed, and the docs are three
  documents: what Relay is, how it works, and how it should look and feel (with a gallery of every piece).

## 0.9.0 (2026-11-21)

**A slice that is sent back says so, a failure explains itself, and every list opens and closes the same way.**

- **Sent back by review.** When a reviewer or the tests send a slice back to its builder, Relay now says so
  everywhere: the status line ("Build · try 2 of 3, fixing what the review asked for"), the step that sent it
  back, a "Try 2 of 3" tag beside the steps, and the timeline ("The review asked for changes"). A "Sent back"
  card on the slice shows who asked and each reviewer's own words, and stays in its History once it is done.
  Reviews made before this version did not keep the reviewers' words.
- **A failure is never just "Retry".** When the tests fail on work about to be merged (a slice combined with
  earlier work, or a whole milestone), an agent is given the output and asked to find and fix the cause, in
  the code or in the folder itself, and the tests are run again. Only when that does not work are you asked,
  and the card then shows what was tried, in the agent's words, with the end of the output.
- **Buttons that say what they do.** "Fix it with Lead" opens a chat that already has what failed, the output
  and what was tried, and Relay tries again by itself when Lead has finished. "Try again" says what it runs.
  What only you can settle has its own button: switch back to the branch, commit first, keep your changes
  aside, allow the tests, or build it again. On the Roadmap, a failed slice's button is "See why".
- **One panel.** Home's groups (Needs you, Active, Up next, Done), the Roadmap's milestones and the Agents
  groups are the same panel: a quiet heading with the chevron on the left, and the items as rows inside.
  Closed, a panel says what is in it ("1 testing · 1 building"). Done is a panel, closed at first, in place of
  the "Show done" button; Up next starts closed too. "Needs you" opens by itself when something new arrives.
  Headers no longer carry counts; a milestone keeps its progress bar.
- **Folded detail** inside a page (a check's evidence, the plan as written, the output, a reviewer's words)
  has one look, with the chevron on the left.
- **Relay's version** is shown at the foot of the rail in the full view.

## 0.8.1 (2026-11-21)

- No change to the extension itself. Relay's own project files (`.relay/`) were removed from its repository:
  Relay is not used to build Relay until it has been used on other projects first.

## 0.8.0 (2026-11-21)

**Relay fills the window, and work is roadmap → slices → merged.**

- **A new layout.** Relay opens filling the window: a rail of sections (Home, Roadmap, Chats, Agents, Usage,
  Knowledge, Git, Settings), a list, the selected thing in the middle with Back, and its context on the right.
  Nothing opens in a VS Code tab of its own. "Collapse" puts Relay beside your code. Home is what needs you,
  what is being worked on, what is up next and, when asked for, what is done.
- **Slices and milestones.** The engine keeps one record per slice and moves it along one path: Plan, Build,
  Test, Code Review, Merging, Done. Each slice is built on its own branch in its own worktree, cut from its
  milestone's branch; slices can be built in parallel; an approved slice is merged by Relay, and a clash is
  settled by its builder. A finished milestone is merged into your branch. A slice's page shows where it is as
  a row of steps under its title.
- **Checks and evidence.** A plan lists its outcome and its checks before any code. Each check is tracked on
  its own: what the builder showed, what each reviewer ruled, and the tests Relay ran, all tied to the exact
  code. Every reviewer's rulings count. A slice's revisions (R1, R2…) are kept.
- **Your own review, when you want it.** Settings › Approvals › "When do you approve?": Auto (the default),
  each slice and each milestone, or each milestone. A slice or milestone that waits for you asks one thing,
  "Does it do what you asked?", with Approve or Ask for changes in your own words. You are not asked to read
  code.
- **"Needs you" is short.** It holds slices (a plan to agree, a review, a failure) and questions. What agents
  write under `.relay/` is added by itself. A question asked by a slice's own job is shown on that slice,
  which says it waits for your answer.
- **Agreeing a plan does not build it.** You start each build yourself, from the Roadmap. The Roadmap is what
  is left to do, with complete milestones folded away.
- **Run the product** from Home: main, or a milestone's work so far.
- **Git as a picture.** The Git page draws the project's branches as lines and nodes; a commit can be picked
  to see what it changed and which slice or milestone it belongs to. Anything left behind says what it is.
- **The chat, in Relay's look**, with job cards, one status language, and no cards for permissions Relay
  allowed by itself.
- **Settings in tabs**: General, Approvals, Usage (a bar per limit, and when it starts again), Agents,
  Knowledge, Worktrees.

Fixed along the way:

- A builder or reviewer that ends its turn without reporting is told once and carries on, and only the
  reviewer whose verdict is missing is asked again.
- A builder waiting on your answer is no longer cut off by a restart, or counted as having stopped.
- A builder that reports it could not do the work is quoted to the agent in charge, and on the slice.
- A check asked for after the reviewers approved, that says changes are needed, holds the merge.
- A milestone whose early slices were finished before this version is merged once the rest are done.
- Relay commits the files it writes under `.relay/` (roadmap ticks, a topic's contents, reports) by itself, so
  they no longer stand in the way of a merge.
- A project whose start command puts a server in the background is no longer reported as a lost process.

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
