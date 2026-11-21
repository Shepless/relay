# The slice workflow: roadmap to merged, one path

The screens described here are replaced by `relay-full-layout.md` (agreed 2026-11-20); the engine is kept.

Status: built on branch `feat/slice-workflow` (2026-11-20), not released. Steps 1 to 4 and 6 below are built
and tested. Step 5 (removing the old board, landing cards and per-attempt receipts) waits until the owner has
used the new screens. Not yet done: a run of the whole path with real AI tools; a separate build command (the
project's one check command is what is run where this says "the tests and the build").

Mockup of the three screens: https://claude.ai/artifact/EBHWy17C5jGaNwknCeMV6D

## What the owner asked for

1. Plan a full roadmap.
2. Break the roadmap into milestones.
3. Break a milestone into one or more slices of work.
4. Work on slices, in parallel where possible. Each slice has its own git worktree. When it is approved it is
   merged automatically, with conflicts handled automatically. When it is merged, it is done.
5. Keep iterating in the same workflow.
6. A clear UI through the whole process, with what is known about a slice in one place.
7. A clear, simple result in the chat: did the slice succeed or fail, and why.
8. Clear, simple receipts.

Decisions already made by the owner:

- Branches are `main` → `milestone/<name>` → `slice/<name>`.
- After an automatic conflict fix, only the tests and the build must pass again. No second review.
- The owner does not code by hand. If uncommitted changes are ever in the way, Relay stops with "commit first",
  and offers a button that makes the commit, asking only for the message.

## Why today's Relay does not do this

Seen in a real project on 2026-11-20:

- **Nothing owns a slice's state.** It is rebuilt from the roadmap's ticks, the spec file, a receipt file, the
  engine's database, a list kept per VS Code window, and git. They can disagree, and did: a slice was approved,
  had a receipt and a commit on its branch, and was never merged, with no reason recorded.
- **Merging is not part of the engine.** Panel code on a timer notices a receipt and starts the merge. If it
  misses, approved work is stranded and the job still says "completed".
- **Relay works inside the user's checkout.** That folder is the workspace, the merge target and the place Relay
  keeps its own uncommitted files (knowledge, reports, receipts). Relay's files then block Relay's merges.
- **One slice is described in five places**, in different words: job, run, build, copy, added, landed, merged.

## The model

### One object: the slice

The engine's database holds one record per slice, and that record is the only truth about it. The roadmap and
the specs say what to build. They never hold status: a tick in the roadmap is written from the record, not read
into it.

A slice is always in exactly one state:

| State | Means | Leaves it when |
| --- | --- | --- |
| Planned | It has a spec. Nothing has started. | It is started (by the owner, or by "build what is ready"). |
| Building | Its builder is working in the slice's worktree. | The builder reports. |
| Checking | Relay runs the tests and the build; the reviewers review. | All pass, or one sends it back to Building. |
| Merging | Relay merges `slice/<name>` into `milestone/<name>`. | The merge is in, or it failed. |
| Done | It is merged. | Never. |
| Failed | It stopped, with one reason and one next step. | The owner retries it, or drops it. |

"Done" means merged and nothing else. There is no "completed but not added".

### One path, owned by the engine

Building, checking and merging are steps of one job in the engine. Merging is the next step after approval, in
the same durable record as the rest, so it survives a closed window and cannot be missed. No screen starts it.

A slice is tried a set number of times (three today). A try that fails goes back to Building with what failed.
When the tries run out, the slice is Failed.

### Branches and worktrees

```
main
 └─ milestone/<name>          one per milestone, cut from main when its first slice starts
     ├─ slice/<name>          one per slice, cut from the milestone branch, in its own worktree
     └─ slice/<name>
```

- Relay keeps a worktree of its own for each milestone branch. Slices merge there, never into the owner's
  checkout. Nothing in the owner's folder can be in the way of a slice.
- A slice's worktree and branch are removed when it is Done. A Failed slice keeps them until it is retried or
  dropped.
- A milestone is merged into `main` when all its slices are Done and the tests and the build pass on the
  milestone branch. This is the only moment Relay touches the owner's checkout (when `main` is checked out
  there), and the only place the "commit first" stop can appear.

### Conflicts

- **A slice against the milestone branch.** Other slices merged while it was built. Relay brings the milestone
  branch into the slice's worktree. If git combines them, the tests and the build run again and it merges. If
  they clash, the slice's builder settles the clash there, then the tests and the build run again. No second
  review. This counts as one of the slice's tries.
- **A milestone against `main`.** The same, in the milestone's worktree.
- **Uncommitted changes in the owner's checkout**, when a milestone is merged into `main`: Relay stops. The chat
  says which files, and offers "Commit these changes", which asks for a message and makes the commit. Then the
  merge carries on by itself. Relay never stashes, combines or rewrites uncommitted work.

### Relay's own files

Relay commits what it writes: the roadmap and specs when a plan is agreed, knowledge when it is updated,
receipts when a slice is done. Knowledge changed by a slice, and the slice's receipt, are part of the slice's
merge. Nothing of Relay's is left uncommitted in the owner's folder.

## What the owner sees

### The roadmap (Plan)

One list. Each milestone shows its name, its branch and "3 of 6 done". Under it, one row per slice with one
status line:

- `Done · merged 16:04`
- `Building · Coder · 3 min`
- `Checking · tests passed · Reviewer reading`
- `Merging`
- `Failed · tests fail in queue.test.ts after 3 tries` with one button: Retry
- `Planned · waits for 02` or `Planned` with one button: Build

Nothing else is on a row. A click opens the slice.

### The slice page

The one place for everything about a slice:

- its state, on the path Planned → Building → Checking → Merging → Done
- when it is Failed, the reason and the next step
- what was asked: the spec
- what changed: the files
- the checks: the tests and the build, and what the reviewers said
- the merge: the commit, and the branch it went into
- its receipt
- "Git details", closed by default: the branch, the worktree, and each git step Relay took

Home, the chat and the roadmap show only the slice's status line, and link here.

### In the chat

A slice ends with one line:

- `Slice 04 · Async job queue: Done. Merged into milestone/foundation as 3f2a91c.`
- `Slice 04 · Async job queue: Failed. The tests still fail in queue.test.ts after 3 tries.`

The line links to the slice page. The agents' own summary is one click away, not the headline.

### The receipt

One file per slice, written when it is Done or Failed, always in this shape:

```
# Slice 04 · Async job queue

Result:   Done, merged into milestone/foundation as 3f2a91c on 2026-11-20 17:41
Asked:    .relay/milestones/foundation/04-async-job-queue.md (6 acceptance items, 6 met)
Changed:  7 files (+212 −38)
Tests:    npm test passed, 148 tests
Build:    npm run build passed
Review:   Reviewer approved; Security approved
Tries:    1 of 3
```

A slice that is retried replaces its receipt. There is one receipt per slice, not one per attempt.

## What goes away

- The words job, run, copy, landing and "added" in anything the owner reads. It is a slice, and it is merged.
- The states "waiting to be added", "could not be added", "in the way", and the cards for them.
- Stashing and carrying over the owner's changes (0.6.2), and the heads-up about overlapping edits (0.7.0):
  slices no longer merge into the owner's checkout, so there is nothing to overlap.
- Receipts per attempt, and reading status from receipts or roadmap ticks.
- The list of finished work kept per VS Code window.

Library › Git (0.7.0) stays as the full record, for when the owner wants it.

## How it would be built

In this order, each step usable on its own:

1. **The slice record and its states in the engine**, with merging as an engine step. The Plan reads only this.
2. **The branch model**: milestone branches with Relay's own worktrees; slices cut from and merged into them;
   the milestone merged into `main`; Relay committing its own files.
3. **Automatic conflict handling** in the slice's worktree, with the tests and the build run again.
4. **The screens**: the roadmap rows, the slice page, the chat line, the receipt.
5. **Removing what goes away**, once each replacement has been seen working.

6. **Running the product**: the run recipe, the Start / Stop control with its dropdown, the copy of the content.

Before any of it is released, one test runs the whole path for real: plan a roadmap, build three slices in
parallel that touch the same file, and end with all three Done, merged, and the roadmap saying so.

## Running the product

The owner does not read code: they test the product. Relay runs it for them.

- **A run recipe, worked out once.** Lead reads the project (its Docker files, scripts and README) and proposes
  how to start it, how to stop it, the address it opens at, and where the product keeps its content (its
  database, uploads). The owner confirms it once, as with the test command. It is saved with the project. From
  then on the engine runs the recipe; no agent is involved in starting or stopping. When the recipe stops
  working, Lead is asked to fix the recipe.
- **One Start / Stop control, for the whole project, at the top of Home**, with a dropdown of what to run: `main`, or any milestone
  that has work. The last choice is remembered. One thing runs at a time: starting another stops the first.
- **It runs from the chosen milestone's worktree**, so with live reload each slice shows up in the running
  product as it is merged.
- **It runs on a copy of the owner's content**, taken when Start is pressed, so unfinished work cannot damage
  the real content. Where Lead cannot find where the content is kept, the product starts empty, and the
  control says so.
- **When it does not start**, the control says what failed in a line ("the backend container exits"), with the
  log one click away.

Later, "the product starts" can become one of the checks a slice must pass, with the tests and the build.

## Decided by the owner (2026-11-20)

- A milestone is merged into `main` by itself, when every slice is Done and the tests and the build pass on the
  milestone branch.
- The work in progress is seen by running the product (above), not by opening the milestone's folder in another
  window.
- Roadmaps already under way in the old model: slices already merged are recorded as Done; anything unmerged is
  rebuilt under the new model. When that is a struggle, a chat with Lead to bring the project to a clean,
  working state is the way out.
