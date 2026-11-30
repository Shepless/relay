# Relay's core, rebuilt: plan, build, merge, release without falling over

Status: **the seven decisions answered by the owner (2026-11-29). Built so far (2026-11-29; not yet run with a real
agent on a real project, a real `gh` or a real release): stage 1 (build copies and the merge), stage 2 (the
baseline) and stage 3 (the six-state pipeline on the event list), switched on per project (off for the projects
Relay already has, on for new ones; Settings › General), and shown on the screens (Ready to build, Relay's notes);
decisions 1 and 7 for every project (nothing gates a merge, no workflows, knowledge keeps itself up to date,
"Needs you" as below); of stage 5 the release (rule 7, decision 5) and pull-request mode (decision 6); and of
stage 4 the plan in the store: its tables, the one reader, the move (only when the store reads exactly as the
files do), every writer, and the pages written from it, for a project the new core is on for. It was proved on
copies of wan-editor's and tiktok's records (16 milestones, 51 slices, 334 checks; 14 milestones, 71 slices, 339
checks: identical). The two halves (the pipeline; the Project page, no gates, release, pull requests and the plan in
the store) are joined: a slice of the pipeline is shown by the screens there are, keeps knowledge up to date, makes
its milestone ready to release, is put up as a pull request where the project asks for that, waits for usage
instead of failing, and reads its plan from the store. A project Relay already has can be switched over by itself
at start (its baseline passes and its plan moves identically; never argus), behind `SWITCH_EXISTING`, which is
false until the owner says the proofs have passed. The overnight queue is not built.** The evidence it rests on is in
[`relay-core-evidence.md`](relay-core-evidence.md); how what is built works is in
[how Relay works](../how-relay-works.md#the-new-core-per-project).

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
  spending limit; something that cannot be undone. Nothing else. (As built: a question, a release, a usage limit
  that has stopped work, and a failure Relay could not settle after its own tries; what cannot be undone, deleting
  data or restoring a backup, asks in its own dialog as before.)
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
