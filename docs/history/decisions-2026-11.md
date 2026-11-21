> **History, not the current design.** This is the record of design decisions as they were made in November 2026, in order. Its early sections are corrected by its later ones. For how Relay is now, read [what Relay is](../what-relay-is.md), [how it works](../how-relay-works.md) and [how it should look and feel](../look-and-feel.md).

# Relay's layout and evidence workflow

Status: agreed by the owner on 2026-11-20 ("this is much better", "lock this design in"). Stages A, B and C are
built (branch `feat/slice-workflow`, unreleased); D is not; E is parked. It replaces the screens of
`slice-workflow.md` (the roadmap rows, the slice page, Home's slice rows); the engine that document describes
stays, and is what this is built on.

- The agreed click-through: https://claude.ai/artifact/7QHvMaygZzzruaudg3v8WH
- Its source, kept here: `docs/design/mockups/relay-clickthrough.html`
- Where the structure comes from: Blume (blume.codes). Its layout and its evidence workflow are taken, in
  Relay's own look and words. Relay keeps doing the work itself, which Blume does not.

## What the owner sees

### The window

- Relay opens filling the VS Code window. It is the panel in the secondary side bar, maximised (VS Code's own
  "maximise the secondary side bar"), not an editor tab.
- "Collapse" puts it beside the code as a narrow panel: the same sections as a row of icons, one column, an
  item opening over its list with a way back. "Open full view" fills the window again.

### Four columns

1. **The rail.** New chat (at the top, on every screen), then Slices, Roadmap, Chats, Agents, Usage,
   Knowledge, Git, with Settings at the bottom.
2. **The list** of the section. For Slices: "Run the product" at the top, then "Needs you", "Active" and,
   when asked for, "Done". A row is the slice's number, its title, how long ago it moved, and one line: its
   phase and what it waits for.
3. **The selected thing.** For a slice: its phase, commit and milestone; its title and its outcome in one
   sentence; the tabs Overview, Phases, Plan & Evidence (one tab since 2026-11-21), Revisions, Git.
4. **Its context**, for a slice: Agents, Tasks, Timeline.

Usage, Git, Roadmap and Settings have no list: they take the width.

### A slice's Overview

- "Work complete": tasks done of tasks.
- "Waiting on you", when something is: the outcome review (the evidence as a strip, the checks met, one Review
  button), the plan to agree, or why it failed with Retry. Otherwise what is happening now and what comes next.
- "The slice": what happens after approval, and what happened on the way.

### The outcome review

What was agreed, in the owner's words. Before and after, and the evidence to step through. Beside it, every
check, met or not, with the kind of proof behind it. Two buttons: "Request changes" (the owner's words go to
the builder; the slice returns to Build) and "Approve outcome R1" (it is merged, by itself).

The owner is never asked to read code. Relay's reviewers do that; there is no second, human, merge review.

### Chats

- A slice's chat opens inside Relay, in the middle column, with the list and the slice's context still around
  it, and a way back to the slice.
- Chats is every conversation: slice chats and free ones. New chat starts one with Lead.

### Names

| Blume | Relay |
| --- | --- |
| Delivery | Slice |
| Projects | Roadmap (milestones) |
| Improve | Knowledge |
| Plugin | (none) |
| PR tab | Git |
| Release | (left out for now) |

## The workflow

A slice goes through these phases, and these are the only words for where it is:

| Phase | Means | Who moves it on |
| --- | --- | --- |
| Plan | Its outcome and its checks are written, before any code. | The owner agrees the plan (when plan review is on). |
| Build | Built on its own branch, in its own worktree. | The builder reports. |
| Test | Relay runs the project's tests on exactly what was built. | The tests pass. |
| Code Review | The reviewers read the code and rule on each check (split from Test, and named, by the owner on 2026-11-20). | The reviewers approve; what they find goes back to Build. |
| Review | A revision is put up with its evidence. | The owner approves, or asks for changes (back to Build). |
| Merging | Merged into its milestone's branch by the engine; a clash is settled by its builder. | The merge is in. |
| Done | Merged. Done means merged, nothing else. | |
| Failed | It stopped, with one reason. | Retry. |

Rules:

- **Checks before code.** A check is one sentence, a kind of proof (in the product, tests, by hand) and a
  short id that stays the same.
- **A check is met only by evidence of its kind that passed on the code as it is now.** Evidence names the
  commit it was recorded on. New code needs new evidence. Evidence from older code is kept and shown as older.
  A failure after a pass leaves the check unmet. Failed runs are kept.
- **A revision** (R1, R2…) is the code put up for review, at one commit. An approval belongs to that revision:
  new commits, or a failing check, withdraw it.
- **When the owner approves** is a setting: each slice (the default, as agreed), once per milestone (slices
  merge by themselves; the milestone waits for the owner before it goes into `main`), or never.

## What has to be built underneath

What exists today (branch `feat/slice-workflow`, unreleased): one record per slice with building, checking,
merging, done, failed; milestone and slice branches; merging by the engine; clashes settled by the builder;
"commit first"; one receipt per slice; running the product from a recipe; the record of git actions; the
suggestions agents make for knowledge; usage.

What is new, in the order it would be built. Each stage can be used on its own.

### A. The shell, on what exists

- The window: Relay maximised by default, Collapse and Open full view, the narrow layout.
- The rail and the four columns; Slices, Roadmap, Agents, Usage, Knowledge, Git and Settings drawn from what
  the engine already knows.
- **A slice's history**: a table of what happened to a slice and when (each change of phase, a clash settled,
  a merge), for the Timeline and the Phases tab. Today a change of state is only logged.
- **Chats inside Relay**: the chat screen shown in the middle column, not only as an editor tab; the list of
  every conversation; New chat.
- The slice's Overview, Phases, Plan (its spec as it is today) and Git tabs. Evidence and Revisions say there
  is nothing yet.
- The old screens (Home, Plan, Library, the board, the "could not be added" cards) are removed here: this is
  their replacement, and the owner has seen it.

Built on 2026-11-20 (`webview/app/shell/`, the `slice_events` table, `host.window.*`). Where it differs from
the click-through, until the later stages exist:

- **No Review phase.** The phases shown are Plan, Build, Test, Merging, Done. The owner's own review comes
  with D; until then the reviewers' approval merges a slice, and the Phases tab says so.
- **"Up next"** is a fourth group in the Slices list: slices whose plan is agreed and which can be started.
  Building is started by the owner, from the Roadmap.
- **Needs you** also holds what is not a slice: a milestone waiting on "commit first", a question in a chat,
  edits that overlap a job's work, a stash left behind. Suggestions for knowledge are under Knowledge, and
  what is left to set up under Settings; each has its count on the rail.
- **Under a slice's title** is its one status line; its outcome in a sentence comes with B.
- **Work complete and Tasks** count what the slice's job handed out (build, tests, review); the plan's own
  checklist comes with B.
- **Collapse** is at the foot of the rail, above Settings (the click-through drew it in VS Code's title bar,
  which an extension cannot add to). Narrow, "Open full view" is at the top.
- **Not yet tried in a real window:** filling the window by itself when Relay opens. The commands it uses
  exist in VS Code 1.146; the screens were checked in a browser with the real bundle and sample data.

### Navigation: three panes, one job each (agreed 2026-11-21, before stage C)

- **Left: where you are.** The rail picks a section; the list shows that section's things. Only the rail
  (or ⌘K) changes the section. Nothing clicked in the list or the middle moves it.
- **Middle: the one thing being looked at.** A click in the list shows that thing here. A link inside it to
  another thing (a slice's chat, an agent, a plan file, a job) opens here too, in place, in the same
  section, with one Back arrow that returns to what was shown before.
- **Right: the context of what is in the middle.** Hidden when there is none.

| Section | Left list | Middle | Right |
| --- | --- | --- | --- |
| Home | Needs you, Active, Up next, Done | A slice, a question | The slice's agents, tasks, timeline |
| Roadmap | Milestones with their slices | A milestone, a slice | The same slice context |
| Chats | Every chat | The chat | Its slice's context, when it has one |
| Agents | Agents by what they are doing | The agent; its editor; the team map | What it works on, hands work to, knows |
| Knowledge | Topics | The topic; its editor | Who it is given to, how much it is used |
| Usage, Git, Settings | None | One page | None |

Nothing Relay shows opens a VS Code tab: a plan file, a receipt, a file an agent names, the agent editor,
the team map, a knowledge topic, a job's view and the run log all open in the middle. A chat has no "open
in a tab" (the owner had it removed). Outside Relay only: the running product (the browser), code
comparisons (VS Code's own side-by-side view), a web page an agent wrote (shown live in a tab), and "Edit"
on a file (the editor).

In the code: `Place` in `webview/app/shell/Shell.tsx` is the section, what was picked in each section, and
the stack of what was opened in place; `go.pick`, `go.open`, `go.back`, `go.section` are the only moves.

### Names changed after trying it (2026-11-20)

- The first section is **Home**, not "Slices" (the owner: "this is more like Home"). Its heading has New
  chat. The rail no longer has it (the owner removed it there); Chats has its own, and ⌘K.
- The phases are Plan, Build, **Test**, **Code Review**, Merging, Done.

### What needs the owner (agreed 2026-11-20, after trying stage A)

Kept simple, on the owner's word: "Needs you" holds slices and questions, and nothing else.

- **A slice** needs the owner when its plan is to be agreed, or when it failed (later: its outcome to review).
- **A question** an agent asks is one plain item; its page is the question whole and every answer.
- **What agents write under `.relay/`** (a roadmap, a milestone's slices and plans, knowledge, the run
  recipe) is never asked about. It is added to the project by itself when the job that wrote it comes to
  rest, and shows on the Roadmap at once. The owner removes what they do not want: a slice and a milestone
  each have Delete; a knowledge topic already had Remove. What an agent suggests for knowledge is added too.
- **After planning, Lead does not ask whether to go ahead.** The review is each slice's "Agree the plan".
- **A milestone that cannot be merged** is one item that leads to the Roadmap, where its one step is.
- **Code a job outside the roadmap built in its own copy** is still an item (add it, or throw it away): it is
  the owner's code, not Relay's own files.
- Not under "Needs you": leftover stashes and copies (Git), changes a chat made in the project's folder (that
  chat), what is left to set up and what Relay noticed about itself (Settings).

### B. The plan: checks and tasks

- Checks in the spec file with a kind and an id, each tracked on its own (today acceptance items are a list
  the reviewers rule on together).
- Tasks: the plan's checklist, kept by the agents as they work, for "Work complete" and the Tasks column.
- The Plan phase and its review: building starts when the owner agrees the checks. A setting: off, or required.

Built on 2026-11-20. How it works, and what it leaves for the later stages:

- **The plan file** (a slice's spec) has three sections Relay reads. `## Outcome`: its first line is the
  outcome. `## Acceptance`: one check per line, `- [ ] A sentence (proof: tests | id: short-name)`, where
  proof is "in the product", "tests" or "by hand". `## Tasks`: `- [ ] ...` lines. Lead is told this format
  when it plans a milestone.
- **Plans written before this** still work: a check with no id is `c1`, `c2`… by its place; one with no
  proof is shown as "Judged by the reviewers"; with no Outcome the slice's status line stays under its title;
  with no Tasks, the Tasks column shows what the job handed out, as in stage A.
- **Each check is tracked on its own** (`slice_checks`, by id): met, not met or not known, with the files
  that show it and, when not met, why. It is ruled on after each round of reviews and when the build is
  approved; before the first review a check has no standing. A slice built again starts with none.
- **Who rules, for now:** the reviewers, for every kind of check, from the code. A check with proof "tests"
  must be shown by a test file. Evidence of each kind recorded on the exact code is stage C; the owner
  saying an "in the product" check is met is stage D.
- **Tasks** are ticked by the builder with a tool (`task_done`, by the task's number), not by editing the
  file: the builder works in its own worktree and may not have the plan file there.
- **Plan review** is the setting `relay.plan.review` (Settings, "Do you agree each plan?"): required (the
  default) or off. With it off, a plan is taken as written and its slice is listed under "Up next".
- **Agreeing is not building** (the owner, 2026-11-20: "Approval doesn't mean build"). "Agree the plan" only
  agrees it. A build is started by the owner, from the Roadmap, with the slice's Build button there; a ready
  slice's own page points to the Roadmap.
- **The receipt** has a line for the checks: how many were met of how many.

### C. Evidence and revisions

- A store of evidence: for a slice, a check, a kind, a result, the commit it was recorded on, who recorded it,
  and for evidence in the product its steps, each with a picture.
- Relay's own test runs recorded as evidence by Relay (they already are tied to the exact files).
- A tool for agents to record evidence.
- "Met" worked out per check from the evidence on the code as it is now.
- Revisions: one each time a slice is put up for review.
- The Evidence and Revisions tabs; the receipt written from the evidence.

Built on 2026-11-21. How it works, and what it leaves for D:

- **The code a slice is at** is a fingerprint of its files, taken each time Relay tests or reviews it (the
  same one a test run is tied to). Every piece of evidence carries the fingerprint it was recorded on.
- **Three kinds of evidence** (`slice_evidence`): a run of the tests by Relay, for the slice as a whole;
  what a reviewer ruled of one check in code review, with the files shown; and what an agent showed for
  one check, recorded with the tool `evidence_record` (builders are given the checks by number and told to
  use it).
- **Evidence from older code is kept and marked "Older code".** A check ruled on older code is no longer
  met: it reads "Its evidence is from older code" until the next review rules on it again. A test run made
  while a slice is being merged is on the code as merged, and counts.
- **A check is met by the reviewers' ruling on the code as it is now** (files shown that exist, and the tests
  having passed on that code). What an agent shows is kept beside it, and does not by itself make a check
  met. The owner saying an "in the product" check is met comes with D.
- **A revision** (`slice_revisions`) is made each time a slice's build is approved: R1, then R2 if it is
  built and approved again, each at the commit its work was at, with how its checks stood.
- **The receipt** says how much evidence was recorded and how much of it is on the code as it ended, and
  names the revision.
- Slices finished before this have no evidence and no revision; their receipt is what there is.

### D. The outcome review

- The Review phase between Test and Merging, with the setting for when the owner approves.
- Approve: merged by the engine as today. Request changes: the owner's words to the builder, back to Build,
  a new revision when every check is met again. An approval withdrawn by new code or a failing check.
- The review screen.

### E. Evidence in the running product (parked)

Parked by the owner on 2026-11-20: "we will see if we need it". Stages A to D are built without it; a check
"in the product" is met by the owner looking at the running product and saying so.

- A Tester step in every slice: Relay starts the product from the slice's own worktree, the tester goes
  through each "in the product" check, and records each step with a screenshot.
- Before and after.

This is the part with real unknowns, and it is tried on its own first, before it is promised:

- **How the screenshots are taken.** An agent has to drive a browser and save pictures, reliably, on whatever
  AI tool it runs on. Relay may have to give agents a tool for it rather than leave it to them.
- **Several slices tested at once.** Two copies of the product started at the same time want the same ports.
  Either the product is tested for one slice at a time, or the run recipe has to say how to start a copy on
  other ports.
- **Products that are not web pages.**

Until E works, a check "in the product" can be met by hand: the owner looks at the running product and says so.

## Still to decide

1. Whether the first release is stage A alone (the new layout on today's engine, with merging by itself as
   it is now), or waits for B to D so that the review exists from the start.
2. What is shown for "Review" before stage E exists: tests and the reviewers' verdicts only, or held back.

## After the first whole milestone (M4, 2026-11-21)

What the owner's first full milestone in the dev window changed:

- **One tab, "Plan & Evidence".** Plan and Evidence listed the same checks twice. They are one tab now: the
  outcome, each check once (what it asks; once something is built, how it stands and what shows it), the
  tasks, the plan as written. The tabs are Overview, Phases, Plan & Evidence, Revisions, Git.
- **Every reviewer's answers on the checks count.** Only the first reviewer's list was read, so a check one
  reviewer could not judge (in a browser) stayed "not said" although another had ruled it met. Each check now
  takes the firmest answer (not met, else met, else not known) and keeps who ruled it.
- **Whoever judges a slice is a reviewer of its loop.** Relay merges the moment the named reviewers approve;
  Lead is told so. A check asked for afterwards is waited for, and if it says changes are needed the slice is
  not merged: the changes are made on the same run, or the owner's Retry merges it as it is. Work on a slice after it was merged
  reads as a follow-up, with what it is for.
- **Tasks are named by the kind of work** (Build, Run the tests, Code review, Update the knowledge), not by
  the slice's title again; the title as written is the row's tooltip.
- **Relay's own files never ask for "commit first".** A finished milestone held up only by uncommitted files
  under `.relay/` commits them by themselves and merges.

## Stage D as built (2026-11-21)

- **A setting, "When do you approve?"** (Settings; `relay.review.outcome`): Auto (the default, and what Relay
  did before), Each slice and each milestone, or Each milestone. (Changed the day it was built, at the owner's
  word: "each slice" alone left the finished milestone merging by itself, which is not what approving means.)
- **Each slice:** when the reviewers approve a slice it is put up as a revision (R1) and waits in a new phase,
  **Your Review**, between Code Review and Merging. It is under "Needs you" as "Ready for your review". Its page
  asks one thing, "Does it do what you asked?", above its outcome, its checks and their evidence, with two
  buttons. **Approve R1** merges it, by the engine, as before. **Ask for changes** takes the owner's words to
  the same builder on the same job; approved again it is R2, which asks again. The approval is for one revision.
- **Once per milestone:** slices merge into their milestone by themselves. The finished milestone waits, under
  "Needs you" and on its page, with Approve the milestone (it is merged into the owner's branch) and Ask for
  changes (Lead plans them as new slices of the milestone; it is open again until they are done).
- The owner's verdicts are in the slice's timeline and on its Revisions tab, in their own words.
- Not built: before and after, and a strip of screenshots (that is stage E, parked). The owner judges from the
  checks and what was recorded for each, and by running the product.

## Decluttered (2026-11-21)

Agreed by the owner from a clickable mock-up (https://claude.ai/artifact/BcZYBatm9DKCzhknDQ5fc3). One rule:
each screen shows what needs you, what is happening and what is done; the rest is one click away.

- **A row of steps under a slice's title** (Plan · Build · Test · Code Review · Your Review · Merging · Done)
  replaces the Phases tab and the "Work complete" bar. The Tasks list beside a slice is shown only when its
  plan lists tasks of its own.
- **Three tabs:** Overview, Plan & Evidence, History (revisions, then git).
- **A check is one line** (what it asks, how it stands) until it is opened; one that is not met starts open.
- **Fewer words.** The timeline says what happened, not what each phase means (that is each step's tooltip);
  the review card and the Overview lost their sentences about how Relay works. "On the way here" is shown only
  when something out of the ordinary happened.
- **The Roadmap's cards** no longer carry the branch name and Delete: both are on the milestone's page.
- **"Run the product" is one line** (what to run, Start) until it runs or a run fails.
- Settings was left as it is, at the owner's word.

## Sent back by review or tests (after 0.8.1)

Seen on a real project: more than half of the builds needed a second try, and the screen only moved the step marker back to Build.

- The engine keeps what each reviewer said with its verdict (`reviews.said`, migration 21).
- A slice's view lists each time it was sent back (`sentBack`): which try it ended, by its review or its tests, who asked, their words, and whether it is being fixed, fixed, or left.
- The status line says the try in every phase: "Build · try 2 of 3, fixing what the review asked for".
- The step strip marks the step that sent it back, and shows "Try 2 of 3" beside the steps.
- The timeline says "The review asked for changes" with the reviewers' names, instead of a second "Moved to Build".
- The slice's Overview shows a "Sent back" card while it is worked on; its History keeps it after it is done.
- The word is "try" everywhere, as in the chat's job strip.
- Relay's version is shown small at the foot of the rail in the full view.

## A failure is never a line and a Retry (after 0.8.1)

The owner's rule: they should never have to work out how or why something failed, or what to do about it.

- **Relay tries first.** When the tests fail on work about to be merged (a slice combined with earlier work, or a whole milestone), an agent is given the output and the folder, told the cause may be the code or the folder itself, and asked to fix it. The tests are run again. Two tries, then the owner is asked.
- **The owner is told what was found.** A failure carries what the agent tried, in its own words with the cause first, and the end of the output of what failed (`failure` on a slice's view and a milestone's record; `checks.tail`, `milestones.detail_json`).
- **Buttons name what they do.** "Fix it with Lead" opens a chat that already has what failed, the folder, the output and what was tried, and it is tried again by itself when Lead has finished. "Try again" says what it runs. "Retry" on its own is gone.
- **What only the owner can settle has its own button.** Switch back to the branch, commit first (or keep my changes aside), allow the tests, build it again.

## One panel that opens and closes (after 0.8.1)

The owner chose, from a mock-up of three: the bordered panel with rows inside (A), with a quiet uppercase heading as its header (B), and no count at the end of the header.

- `Panel` (webview/app/shell/Panel.tsx) is the one component: chevron on the left, status mark, title, then a milestone's bar. Closed, it says what is inside in a few words.
- Used by Home's groups (Needs you, Active, Up next, Done), the Roadmap's milestones and the Agents list's groups. Done is a panel, closed at first; the "Show done" button is gone.
- Needs you and Active start open, Up next and Done closed. "Needs you" opens by itself when something new needs the owner. A panel holding what is open beside the list is always open.
- What is open or closed is remembered (`usePanels`), in the page's own storage where it is kept.
- Detail folded away inside a page (a check's evidence, the plan as written, the output, a reviewer's words, git's details) shares one look, chevron on the left.
- Still its own: the Roadmap's "To do" and "Complete" are plain labels, with "Show complete" as a button.

## The kit (after 0.9.0)

A check of the whole app found most kinds of piece in several versions: 10 boxes, 13 badges, 11 status marks, 47 small headings, 21 corner sizes, 27 text sizes, and two sets of colours. The owner asked for a small component library so it stops happening.

- `webview/app/kit/` holds the one set of pieces: Panel, Row, Tile, Chip, Mark, Spinner, Box, Button, Tabs, Field (Select, TextInput, Choices), Label, Fold, Empty, Hint, Table, Facts, PageHead, ListHead, Bar, Line, Stack.
- `kit.css` is their one look, from one set of tokens (`--k-*`): three corners, five text sizes, five spaces, the editor's own surfaces tinted, and four colours for how something stands. It is sent out as part of `app.css`.
- `scripts/kit-gallery.mjs` writes the gallery: every piece in every state, in light and dark, filled with a project's data given as a file (never kept here) or with a made-up sample.
- `kit.test.ts` fails the build when the kit's styles write a size or colour by hand, or when `app.css` gains a piece, a corner or a text size of its own. What `app.css` had when the kit was made is in `baseline.json`, and is taken out screen by screen.
- Stages: 1 the kit, gallery and test (this); 2 Home with its Run panel, Roadmap, the slice page; 3 Chats, Agents, Knowledge, Usage, Git, Settings; 4 the chat page; 5 remove what is unused.
