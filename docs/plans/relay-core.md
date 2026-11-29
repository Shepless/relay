# Relay's core, rebuilt: plan, build, merge, release without falling over

Status: **the seven decisions answered by the owner (2026-11-29). Stages 1 (build copies and the merge), 2 (the
baseline) and 3 (the six-state pipeline on the event list) are built on `feat/core`, switched on per project (off for the projects Relay already has, on for new ones; Settings ›
General). Run with real agents on frozen copies of Pocket Notes (2026-11-29, below); not yet on a frozen copy of
wan-editor or argus. Built stage by stage, each with a mock-up first where
a screen changes, as the app plan was.** The evidence it rests on is in [`relay-core-evidence.md`](relay-core-evidence.md).
How what is built works is in [how Relay works](../how-relay-works.md#the-new-core-per-project).

## What Relay is for

The owner's words (2026-11-29): "What I'm trying to achieve is extremely simple":

1. plan a roadmap and slices of work;
2. develop them in a defined, structured workflow, with the knowledge bases used;
3. merge the work;
4. release the work.

"It really feels like this breaks, fails or falls apart at almost every juncture. I'm happy to change whatever is
required." And: **everything in the project folders is built through Relay; the owner never codes there by hand.**
Another AI tool may still be used in a folder on a day Relay is not ready (as agy CLI was on 2026-11-29).

## What the evidence says (5 projects, 20–29 Nov, 87 slices started, 84 merged)

- Of 17 failed states, 2 were the plan or the code being wrong. 15 were Relay's own machinery.
- All 12 merge refusals named only Relay's own `.relay/` files; 16 of 19 merge clashes were in Relay's files.
- Of 9 failed test runs on wan-editor, none was a confirmed real test failure; 8 were the test command unable to
  run in the build copy (6 the same missing module over four days).
- Since 24 Nov every slice waited for the owner: 54 revisions shown, 50 approved unchanged.
- 80 of 128 runs on wan-editor were chat jobs outside the pipeline.
- Relay made 27% of the commits on wan-editor's main, for its own files.
- There is no release step.
- Root causes of the 201 self-inflicted failures: Relay shares state with the owner's folder, index, hooks and
  running product (41%); Relay depends on agents following a protocol exactly (21%); agent processes (12%); a
  blocker defaults to asking the owner (9%, and 16% of interventions); the owner could not tell what happened (7%,
  and 19% of interventions).
- Both redesigns since 20 Nov passed every fake-agent test and failed at the first real merge.

## The seven rules

Each removes a class of failure, and code with it.

### 1. Only Relay's merge writes to the project folder

- The folder in `~/Development` is Relay's main copy of the project. It always equals what is merged.
- Every change, however small, is made in a **build copy** (a git worktree in Relay's own folder). No agent writes
  in the project folder: not a builder, not Lead in the Project chat, not a helper. In it they can only read.
- A merge is worked out and tested in a copy first; then the folder is moved forward in one step. It is never left
  half-merged.
- **Relay expects the folder clean and never depends on it.** If a merge finds changes Relay did not make (another
  tool, the running product):
  1. Relay commits them itself as "Changes made outside Relay", and says so afterwards with the files. It does not
     ask first. The commit can be reverted like a slice.
  2. If they touch the files of the slice being merged, the slice is brought up to date on top of them in its copy
     (the builder settles the overlap, the tests run again), as two slices touching one file are today.
  3. The merge goes through. The owner is never asked a git question.
- The project's git hooks are the pipeline's job: what they check runs as part of the tests; Relay's own commits
  skip them.
- Relay keeps nothing of its own in the project: no `.relay/`, no ignore lines, no commits for its own files.

### 2. One home for each fact

- **Code:** git.
- **The plan** (roadmap, milestones, slices, their checks) **and everything that happens to a slice:** Relay's
  store, as a list of events that is only added to. A slice's state, its Activity, its proof and its times are all
  read from that one list.
- Plans are shown and exported as readable pages. They are never parsed back from files.
- Knowledge packs, agents and rules stay as files in Relay's own folder (they are written by people and agents and
  read whole); nothing is derived from them twice.

### 3. The pipeline is Relay's code; agents only produce content

A slice has six states and no others:

| State | Relay does | It moves on when | If it cannot |
| --- | --- | --- | --- |
| Planned | nothing | the owner (or Lead, asked in the Project chat) says build, or its turn comes in the queue | — |
| Building | makes the build copy, starts the builder with the plan and the knowledge for its files | the builder's turn ends and the copy differs from where it started | no change after 2 tries: Relay asks Lead to re-plan, once; then one plain question |
| Testing | runs the project's test recipe in the copy | exit code 0 | output goes back to the builder (3 tries); a recipe that cannot run is the baseline's fault, not the slice's (rule 4) |
| Checking | starts the reviewers the change's size asks for | each gives one verdict field: approve, approve with small fixes, changes needed | changes go back to the builder; 2 rounds, then Lead re-plans |
| Merged | merges in a copy, runs the tests on the result, moves the folder forward | the folder is at the new commit | a clash goes to the builder in the copy; never to the owner |
| Released | runs the release recipe (rule 7) | the recipe exits 0 | said plainly, with what Relay tried |

- Relay decides every move from what it measures: the diff, an exit code, one verdict field.
- No report format, no "covers", no claims. An agent wording something wrongly cannot fail a slice.
- Every step can be run again safely. A crash, a restart, a closed lid or a usage limit means the step is repeated,
  with a fallback agent when the first is out of allowance.
- Stopped and failed are not states: a slice is where it is, with a note of what is holding it.

### 4. A project is proven buildable before anything builds

- When a project is added (and whenever its recipe changes), Relay makes a build copy, installs what it needs and
  runs the tests once: the **baseline**. The recipe that worked (install, test, ports, data) is saved.
- No baseline, no builds: the owner is told once, up front, in plain words, what is missing, and Lead is offered
  to set it up. Never as a slice failing days later.
- A project with no tests is told so at the baseline; Relay offers the slice that adds them first.
- Each build copy is self-contained: its own install, its own ports, a copy of the data it needs.

### 5. Relay acts, then tells

- What needs the owner is a short fixed list: a product question in plain words; anything that cannot be undone
  (deleting data, a release to the public); spending limits; approvals the owner opted into.
- Everything else Relay fixes or works round, and says afterwards on the Project page.
- Every failure ends one of two ways: Relay fixed it, or one plain question. Never a git or code question; never a
  bare Retry.

### 6. Merge first, review after

- A slice that passes its tests and its check is merged. The owner reviews it from Done: what was asked, what it
  does now, its proof, Run it. Request changes and Revert are there.
- There is no approval before a merge (decision 7). The owner's gate is the release (decision 5).
- The owner judges outcomes, not code. Diffs and the Git page are reference.

### 7. Release is the last step of the same pipeline

- Each project has a release recipe (a command, or version, tag and push), proved at the baseline with a dry run.
- It runs when a milestone finishes, or when asked. Its notes are written from each slice's "what it does now".
- The owner's go is the final approval by default (decision 5); a setting lets a milestone release by itself.

## Everything is a slice

- There is one path for a change. A request in the Project chat that changes the project becomes a slice (Side
  Requests, or the milestone it belongs to) and goes through the six states.
- A chat can look, plan, answer and ask; it cannot change the project.
- This is already the rule since stage 2; the rebuild removes the ways round it.

## Reused, rebuilt, deleted

**Reused (roughly 60–70% of the code):** the app and its shell, every screen (Project, Roadmap, Board, the slice's
page, Run, Knowledge, Agents, Subscriptions, Settings), the kit; how Relay talks to agents (sessions, steering,
fallbacks, usage, the idle rules, the fast chat); knowledge packs; the size of a check and findings; the updater
and the release pipeline for Relay itself.

**Rebuilt:** build copies and merging (rule 1); the slice pipeline as the six-state machine (rule 3); the plan and
event store (rule 2); project set-up as the baseline (rule 4); release (rule 7).

**Deleted:** merging in a folder the owner shares, "commit first", the heads-up before adding, stash and put-back;
records inside the project and their move; parsing plan files; the report protocol (covers, claims, gates); the
awaiting state as a default; what is left of milestone branches and job copies; the set-up checklist; the old
extension's code; most of the Git page's decisions.

## Added

1. **Ready to build:** the baseline, shown per project, run again when the recipe changes.
2. **Pull-request mode:** per project, Relay opens a pull request for a slice or a milestone instead of merging,
   where the project's own checks should gate the merge.
3. **The overnight queue:** "build these while I'm away", paced by the usage limits, with a morning summary.
4. **The nightly real run:** a real agent builds a real slice on frozen copies of wan-editor and argus, with a
   dirty-folder case and an upgrade-from-the-last-release case. Relay's own releases wait for it.
5. **Time and usage per slice,** on its page and in the milestone's totals.
6. **"Changes made outside Relay"** as a quiet line on the Project page.

Parked, as before: the phone and home-server split.

## How it is built

Behind the screens there is today, one project switched over at a time, each able to be switched back.

| Stage | What | Proven by |
| --- | --- | --- |
| 1 | Build copies and the merge (rule 1), with the outside-changes path | the nightly real run's dirty-folder case; the sandboxes |
| 2 | The baseline (rule 4) | a project with a broken recipe is caught at set-up |
| 3 | The six-state pipeline (rule 3) on the event list | replaying every slice in the evidence through it |
| 4 | The plan in the store (rule 2), existing projects brought over once | wan-editor's 16 milestones and 50 slices read the same before and after |
| 5 | Release (rule 7), pull-request mode, the overnight queue | a sandbox released end to end |

Order of projects: the three sandboxes, tiktok, wan-editor, argus last. The nightly real run starts in stage 1 and
grows with each stage.

## Proved with a real agent (2026-11-29/30)

`scripts/live-core.mjs`, on `feat/core`, the evening of 2026-11-29 (22:46 to 23:09 UTC). Real agents: Coder on
Claude Code (sonnet, low effort, set in the throwaway home), Reviewer and UIDesigner as shipped (Antigravity,
gemini-4-carbon). The engine was the app's own bundle, started outside the app on a throwaway Relay home; each
scenario on its own frozen copy of Pocket Notes (`relay-sandbox-notes` at c1d7815, cloned locally, its remote
removed). Nine slices were built in all (eight, and the dependency scenario once more on the build as committed);
every one reached Merged at the first go, with no hold and nothing asked of the owner.

| Scenario | Slice | Result | To Merged | Build | Test | Check | Copy ready | Replies (time at work) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| dirty | Count the words in a note | PASS | 33 s | 16 s | 0.4 s | 17 s | 0.1 s | Coder 2 (15 s), Reviewer 1 (12 s) |
| straight | Show a count of notes in the heading | PASS | 184 s | 25 s | 1.3 s | 158 s | 0.1 s | Coder 2 (22 s), Reviewer 1 (145 s), UIDesigner 1 (25 s) |
| straight | Tidy the spaces in a note when it is saved | PASS | 49 s | 21 s | 1.6 s | 26 s | 0.2 s | Coder 2 (16 s), Reviewer 1 (13 s) |
| crash | The first letters of a note | PASS | 52 s | 32 s | 0.5 s | 19 s | not said | Coder 2 (26 s), Reviewer 1 (16 s), and Lead 1 (see 1) |
| dependency | A link name for a note | merged; one check of the script's own was wrong (see 6) | 179 s | 19 s | 1.0 s | 159 s | 0.0 s | Coder 2 (18 s), Reviewer 1 (155 s) |
| upgrade | Find a note that shouts | PASS | 32 s | 16 s | 0.3 s | 16 s | 0.0 s | Coder 2 (14 s), Reviewer 1 (12 s) |
| clash (after the fixes) | Count the pinned notes | PASS | 57 s | 16 s | 0.3 s | 41 s | 0.0 s | Coder 3 (35 s), Reviewer 1 (15 s) |
| crash (after the fixes) | The first letters of a note | PASS | 40 s | 21 s | 0.2 s | 19 s | not printed | Coder 3 (20 s), Reviewer 1 (14 s) |
| dependency (as committed, dcaa435) | A link name for a note | PASS | 185 s | 21 s | 0.7 s | 163 s | 0.0 s | Coder 2 (21 s), Reviewer 1 (159 s) |

- **The baseline** ran for real in every scenario: 0.2 to 0.5 s for Pocket Notes as it is (nothing to install,
  `node --test notes/`, 56 tests), 1.2 s with a real `npm ci`. The recipe came from the project's own files each
  time; no agent was asked.
- **Measured, not trusted**, after every scenario: main has exactly one commit per slice, titled with the slice's
  title, changing only files in its lanes, with a test that proves it; the project's tests pass on a fresh clone
  of main; the folder is clean and on main, with no branch and no `.relay/` left; the slice's list reads Building
  → Testing → Checking → Merged with no hold.
- **dirty:** an edit to a tracked file, an untracked file and a staged file, written into the folder while the
  slice was being checked, were committed as "Changes made outside Relay" (3 files, in Relay's name) and said
  afterwards; nothing was lost.
- **crash:** the engine was killed with SIGKILL one step into the build. Started again, the builder's chat was
  picked up where it was, and the slice was merged with one commit.
- **dependency:** the slice added a `file:` package to `package.json` and the lockfile. Relay saw the packages
  change and installed in its copy before the tests ("packages changed: installed in 0.7 s"); the merged result
  was tested with it; the baseline's record moved on without a second run; the next build's copy had the package
  from the kept set, in 27 ms. No network.
- **upgrade:** the project started in the old state (`.relay/` tracked, then moved out the old way: git refused
  `git rm --cached` and five `.relay/` entries were left staged, with `.relay/` still in the folder), with a
  store from before the new core, so the new core was off. The start put the folder right; the new core was
  switched on; the baseline passed; the slice was merged with no refusal.
- **clash:** while the slice was checked, another tool added a function of its own at the same place of the same
  file and its name to the same line. The outside change was committed, and the builder settled the clash in its
  own copy in one reply; main holds both, working.
- **What the watch list asked.** A real builder ends its reply without `report_done`: 9 of 9. Real reviewers
  call the `verdict` tool: 10 of 10, the first time asked. The idle rule was never tripped by a real agent, but see
  4. Copies were ready in 0.0 to 0.2 s; a real 848 MB `node_modules` (27,000 files) clones copy-on-write in 3.6 s
  on this machine, measured apart. No extra baseline ran after a merge.
- **Cost:** the AI tools report no tokens or price for a reply, only how full the context is. A slice took two
  short replies of Coder's and one of each reviewer's.

### What it found, and what was done

1. **A builder that reports wakes Lead for nothing (seen: crash).** After the restart the builder was told "report
   with report_done", the old protocol; it did; with nobody of this run of Relay waiting on the task, the report
   was mailed to the chat in charge, and Lead made a reply with nothing to do. On the owner's own agents that is
   a reply of Lead's most expensive model for a slice, and a Lead with something to act on. *Fixed:* a step of
   the pipeline never mails the chat in charge, whoever gave it; a builder carried on after a restart is told to
   simply end its reply. The real run now fails when Lead makes a reply and nothing was re-planned.
2. **The start after a crash took 22 s (seen: crash).** Lead's chat, which had never been used, was started again
   "to be there when its helpers report", and its resume failed twice. *Fixed:* a job of the pipeline does not
   have its chat started at a restart. Measured after: 2 s.
3. **The merge still depended on a report (found from every builder reporting nothing; reproduced with a
   scripted agent).** Tests failing on the merged result went to the builder, and its fix counted only if it
   called `report_done`: one that fixed it and ended its reply left the slice held for the owner. A clash waited
   for a report too, and told the builder off for not giving one. *Fixed:* both are steps that end with the
   reply; what was left is measured. Proved live by the clash scenario: settled in one reply.
4. **An agent that waits for an answer was taken for an idle one (found from the watch list; reproduced with a
   scripted agent; no real builder asked anything).** A builder that asks Lead with `ask` and ends its reply, as
   it is told to, was given up on after 5 seconds, given the build again, and after three goes the slice was held
   for the owner. *Fixed:* waiting for an answer is not idle; when Lead's chat is at rest and gave none, Relay
   answers in its place after two minutes.
5. **After a restart a slice no longer said how its copy was made ready (seen: crash).** It was kept in memory
   only. *Fixed:* it is kept with the copy.
6. **The script's own check of the kept packages looked in the wrong folder** (dependency). Corrected, and the
   scenario run again on the build as committed: the new set holds the package, and so does the next build's copy.
7. **Closed while here (stage 3's known gaps):** the tests run on the merged result are in the slice's list; a
   reviewer that changes files has them put back as they were tested; "does now" falls back to the plan's
   Outcome, never its title.

Each fix has a test with a scripted agent that does what the real one did (`pipeline.test.ts`).

### What is not proven

- **The owner's real projects.** Nothing here ran on wan-editor, argus or tiktok. The baseline on a real project
  (a real install of size, tests that need settings, ports or data) is where 8 of 9 failed test runs in the
  evidence came from, and it has only been proved on Pocket Notes. `node scripts/live-core.mjs straight --dry
  --source <project> --records <its records>` runs just the baseline on a frozen copy, with no agent, unless the
  project's own files give no recipe that passes, when Lead is asked.
- **The paths a slice takes when something goes wrong, with a real agent:** tests that fail after a build,
  changes asked for by a reviewer, small fixes, a re-plan by Lead, a reviewer that gives no verdict, an agent out
  of allowance, tests failing on the merged result, a builder that asks Lead something. Each is proved with a
  scripted agent only. Nine small, clear slices gave none of them the chance.
- **Lead planning the slices.** The plans were written as files, in today's format.
- **The branch that will be released.** This ran on `feat/core`. The other branch has since merged stages 1 and 2
  and changed what gates a merge; the merged build has to be run through this script before it is trusted.
- **The screens.** The script asks the engine what a window asks; no window was open.
- Not changed: a slice's commit lists each file with "no reason given" when its builder reports nothing, which
  is now every file of every slice.

## Decisions (owner, 2026-11-29)

1. **Merge first, review after** is the default (rule 6). **Yes.**
2. **The plan lives in Relay's store,** shown as pages, not kept as files (rule 2). **Yes.**
3. **Relay commits outside changes by itself** and tells the owner after (rule 1). **Yes.**
4. **Lead is read-only in the project folder,** like every other agent: every change is a slice. **Yes.**
5. **Release when a milestone ends, with the owner's go as the final approval.** That is the default. A setting
   changes it to release by itself, for when the owner trusts Relay to ("when I'm happy Relay is solid and
   trustworthy").
6. **Pull-request mode: yes, off by default,** turned on per project in Settings.
7. **None of these stay:** agreeing a plan before a build, the owner's review of every slice's outcome before it
   merges, knowledge upkeep cards, workflows. **Knowledge maintains itself:** after a slice merges, keeping the
   packs its files touch correct is a step of the pipeline, done by an agent and checked like any change, with
   nothing for the owner to answer.

What follows from 5 and 7, to be shown in mock-ups before it is built:

- "Needs you" is then: a product question in plain words; a milestone ready to release (the owner's go); a
  spending limit; something that cannot be undone. Nothing else.
- A slice's page loses its plan-agreement and review steps: Plan → Build → Test → Check → Merged, and Released on
  its milestone.
- Settings loses plan review, outcome review and the upkeep choices; it gains "Release by itself" and
  "Open pull requests instead of merging".

## Risks

- **Bringing existing projects over** (stage 4) is the largest single risk: it is done once per project, on a copy
  first, checked against the old reading, with the old data kept.
- **A project with no remote** has its folder as the only copy: the merge step must be exact. Proved in stage 1.
- **The nightly real run costs allowance** every night. It is small (one slice per project) and can be paused.
- **This is the third rebuild of the middle.** What is different: it deletes more than it adds, it is switched on
  one project at a time, and it is proved on real repositories with a real agent before any release.
