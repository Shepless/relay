---
title: "Relay Next-Level: Visual Guide to Agent Collaboration, Hierarchical Roadmapping & Workspace UI"
date: 2026-11-18
kind: plan
agent: Writer
from: "Check Relay Version Status"
---

# Relay Next-Level: Visual Guide

**Conclusion first.** Everything in this guide rests on one new piece: a **Run Journal**. It is a durable, append-only log of every event in a run, with a live **Event Bus** that pushes each event to any screen that is listening. Once that exists:

- **Roadmaps update themselves.** Every finished run writes a **Run Receipt**. A receipt is a short file of proof: the check passed, the critics approved, the commit. Receipts roll up from slice to milestone to project. Nobody drags tickets.
- **Agents work together in smaller, safer steps.** You can **steer** a run while it is working. An agent can **consult** a peer with one question without handing off the whole job. A spec can get **signed off** before any code is written.
- **The workspace gets calmer.** One **Cockpit** replaces today's 6 look-alike sidebar icons. A **Run Theater** shows parallel lanes live. Native VS Code Chat keeps doing what it does well: inline diffs, Keep/Undo, `#pack`, slash commands.

This is a plan. Nothing here is built yet. Facts about today's code were checked on 2026-11-18 against `main` at v0.4.0 (`fa5add6`). Where a fact comes from the code, the file is named.

---

## 1. The big picture: the Run Journal is the keystone

### Why today's output falls short

Today a run's output goes only into the chat's `ChatResponseStream`. A background hand-off has no chat stream of its own, so nobody can see it until its report comes back. When you reopen a chat, it is rebuilt from stored text, so the live structure (lanes, rounds, tool calls) is flattened into one long reply. And finished or pending work is dropped after 30 minutes (`INFLIGHT_MAX_AGE_MS = 30 * 60_000` in `src/team/Handoffs.ts:50`, and the same rule in `src/team/WorkTree.ts:239`), so a run you come back to later has gone.

### The fix: write once, show everywhere

Every runner update, tool call, check result and critic verdict is written **once** to the Run Journal (on disk, so it outlives the window and the 30 minutes). The Event Bus fans each event out to every view at the same moment.

```mermaid
flowchart LR
    R1["Runners over ACP (Claude, Codex, Antigravity)"] --> J
    R2["review_loop, swarms, project check"] --> J
    R3["Hand-offs, consult, steering"] --> J
    J["Run Journal (append-only, on disk)"] --> B["Live Event Bus"]
    B --> C["Native VS Code Chat (live stream and replay)"]
    B --> K["Unified Cockpit sidebar (Work, Plan, Inbox...)"]
    B --> T["Run Theater (multi-lane live view)"]
    B --> RC["Run Receipt (written automatically at run end)"]
    RC --> RM["Roadmap roll-up (slice, milestone, project)"]
```

**Example.** You start a 3-lane swarm, close the chat, and come back 2 hours later. Today the work is gone from the panel. With the journal, the Cockpit's Work tab shows the run as finished, the Run Theater replays all three lanes, and the receipt has already marked the slice `Verified`.

---

## 2. Hierarchical roadmapping: three levels, zoom in, no Jira

The user's question: _a real project has one overall roadmap, and each milestone has its own sub-roadmap or implementation plan. How does Relay handle both?_

Answer: **three levels of plain Markdown files**, one inside the other. Scope flows **down** (you plan the big picture first, then the detail when you reach it). Evidence flows **up** (receipts from finished runs update every level above them).

### The three levels

| Level                      | File                                                                                           | Who writes it, when                                   | What it holds                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------- |
| 1. Overall Project Roadmap | `.relay/roadmap.md`                                                                            | You and `Architect`, when scoping the whole project   | Milestones, why each exists, which depends on which, rolled-up progress |
| 2. Milestone Sub-Roadmap   | `.relay/milestones/v0.5-cockpit/roadmap.md`                                                    | `Architect`, when the milestone starts                | Ordered **slices**, their dependencies, which can run in parallel       |
| 3. Slice Spec + Receipt    | `.relay/milestones/v0.5-cockpit/03-mid-flight-steering.md` and `.relay/reports/...-receipt.md` | `Architect` drafts, peers sign off, `/feature` builds | Acceptance checklist, sign-off hash, proof of completion                |

A **slice** is a piece of work small enough for one `/feature` run or one `review_loop`. Example: "add the Run Journal" is one slice; "build the whole Cockpit" is not.

### Progressive elaboration: detail only when you get there

On day 1 you do not write 80 spec files for features a year away. Milestones beyond the current one stay as **3-bullet summaries**. They get a sub-roadmap only when you start them.

Example `.relay/roadmap.md`:

```markdown
# Relay roadmap

## v0.5 Live Cockpit & Steering status: active progress: 2/4 slices shipped

Why: runs are invisible in the background and lost after 30 minutes.
Plan: milestones/v0.5-cockpit/roadmap.md

## v0.6 Peer Consult & Sign-Off status: horizon depends: [v0.5]

- consult tool: one bounded question to a read-only peer
- loop: signoff stage for specs before code
- receipts carry the sign-off hash

## v1.0 Standalone Studio status: horizon depends: [v0.5, v0.6]

- Cockpit and Run Theater usable outside the chat
- roadmap board as the home screen
- import an existing project's backlog
```

Example `.relay/milestones/v0.5-cockpit/roadmap.md`:

```markdown
# v0.5 Live Cockpit & Steering

| Slice                  | Status   | Depends  | Lane         |
| ---------------------- | -------- | -------- | ------------ |
| 01-run-journal         | Shipped  | -        | first, alone |
| 02-cockpit-tabs        | Building | [01]     | parallel A   |
| 03-mid-flight-steering | Agreed   | [01]     | parallel B   |
| 04-trace-replay        | Draft    | [01, 02] | after 02     |
```

(Note: front matter in Relay files is one `key: value` per line with `[a, b]` lists, not YAML. Any real roadmap format must follow that rule, `src/utils/FrontMatter.ts`.)

### Top-down scope, bottom-up evidence

```mermaid
flowchart TB
    P["Level 1: Overall Project Roadmap (.relay/roadmap.md)"]
    P --> M5["v0.5 Live Cockpit and Steering: 2/4"]
    P --> M6["v0.6 Peer Consult and Sign-Off: horizon, 3 bullets"]
    P --> M10["v1.0 Standalone Studio: horizon, 3 bullets"]
    M5 --> S1["Level 3: 01-run-journal (Shipped)"]
    M5 --> S2["Level 3: 02-cockpit-tabs (Building)"]
    M5 --> S3["Level 3: 03-mid-flight-steering (Agreed)"]
    M5 --> S4["Level 3: 04-trace-replay (Draft)"]
    S1 -.-> RC1["Run Receipt: npm test passed, critics approved, commit abc123"]
    RC1 -.->|"evidence rolls up"| M5
    M5 -.->|"progress rolls up"| P
```

Solid arrows: scope, planned top-down. Dotted arrows: evidence, rolled up bottom-up. The Level 2 sub-roadmap is the `v0.5` node and its file.

### Walkthrough: building v0.5 on Relay itself

**Step 1. A leaf run finishes.** `/feature` runs slice `01-run-journal` through `review_loop`. `npm test` passes (Relay's `check-command`). The Gemini and GPT critics both approve. Relay writes `.relay/reports/2026-11-20-01-run-journal-receipt.md`:

```markdown
slice: v0.5-cockpit/01-run-journal
agreedHash: 7f3c... check: npm test (passed) critics: [gemini: approved, gpt: approved]
commit: abc123 acceptance: 4/4 ticked
```

Slice `01` moves from `Building` to `Verified`. When the branch merges to `main`, it moves to `Shipped`.

**Step 2. The milestone updates itself.** The v0.5 sub-roadmap now reads `1/4 Shipped`. Slices `02` and `03` only depended on `01`, so both become ready, and since their lanes do not overlap, Relay offers to run them in parallel.

**Step 3. The project roadmap updates itself.** The v0.5 progress bar in `.relay/roadmap.md` moves. Nobody edited it by hand.

**Step 4. Scope changes mid-build.** While building `03`, `Coder` finds that steering needs a queue in the journal first. It proposes a new slice `03b-steer-queue`. Relay does not hide this: the sub-roadmap shows a yellow banner, _"Sub-roadmap changed (+1 slice)"_, and the progress becomes `1/5`. You accept or reject the new slice; the change and its reason go in the milestone file's history.

```mermaid
sequenceDiagram
    participant RL as review_loop (slice 01)
    participant J as Run Journal
    participant S as Slice 01 spec
    participant M as v0.5 sub-roadmap
    participant P as Project roadmap
    participant Y as You
    RL->>J: check passed, critics approved
    J->>S: write Run Receipt, status Verified
    Note over S: merged to main, status Shipped
    S->>M: 1/4 shipped, unblock 02 and 03
    M->>P: v0.5 progress bar moves
    Note over RL,M: later, building 03
    RL->>M: Coder proposes new slice 03b
    M->>Y: banner "Sub-roadmap changed (+1 slice)"
    Y->>M: accept, now 1/5
```

### The Zoomable Roadmap Board

The board is a `CustomTextEditorProvider` on `.relay/roadmap.md`: the file stays plain Markdown in git, and the editor shows it as cards. Clicking a milestone zooms into its sub-roadmap; the breadcrumb zooms back out.

```
┌─ roadmap.md ─ Relay Roadmap Board ───────────────────────────────────────────┐
│ [ Overall Project ] > [ v0.5 Cockpit & Steering (2/4) ]          [Open .md]  │
│ ⚠ Sub-roadmap changed (+1 slice): 03b-steer-queue   [Accept] [Reject] [Why?] │
├───────────┬───────────┬──────────────┬───────────────┬───────────────────────┤
│ Draft     │ Agreed    │ Building     │ Verified      │ Shipped               │
├───────────┼───────────┼──────────────┼───────────────┼───────────────────────┤
│┌─────────┐│┌─────────┐│┌────────────┐│               │┌─────────────────────┐│
││04 trace ││││03 steer │││02 cockpit  ││               ││01 run-journal       ││
││ replay  ││││ agreed  │││ tabs       ││               ││ ✓ npm test ✓ 2/2    ││
││needs 01,││││ #7f3c   │││ Round 1/3  ││               ││ commit abc123       ││
││02       ││││[Run     │││ ● live     ││               ││[View Receipt]       ││
││[Draft   ││││/feature]│││[Open run]  ││               │└─────────────────────┘│
││ spec]   ││└─────────┘│└────────────┘│               │                       │
│└─────────┘│┌─────────┐│              │               │                       │
│           ││03b queue││              │               │                       │
│           ││ proposed││              │               │                       │
│           │└─────────┘│              │               │                       │
└───────────┴───────────┴──────────────┴───────────────┴───────────────────────┘
```

At the top level the same board shows one card per milestone, each with its progress bar and a `[Plan this milestone]` button for horizon milestones (which starts `Architect` on the sub-roadmap).

---

## 3. Next-level agent interactions: three walked-through examples

### 3.1 Mid-flight steering: Nudge vs. Interrupt

**Scenario.** `Coder` and `Reviewer` are in Round 1 of a `review_loop` on `02-cockpit-tabs`. You notice `Coder` forgot the keyboard shortcuts `Cmd+1..7`.

- **Nudge** = "add this when you reach a good stopping point". It is queued and delivered at the next clean boundary (here, between Round 1 and Round 2). The turn is not killed and no work is lost. In native chat this uses VS Code's `yieldRequested` flag (present in the vendored typings, `src/proposed/vscode.proposed.chatParticipantPrivate.d.ts:488`; must be reached through `src/chat/proposed.ts` with a fallback). In the Cockpit or Run Theater, it is the steer box.
- **Interrupt** = "stop now, that is wrong". Later in the run, `Coder` starts refactoring `src/team/` instead of `src/ui/`. You interrupt: the current turn is cancelled at once, and your correction is sent to the **same ACP session**, so `Coder` keeps everything it already knows.

```mermaid
sequenceDiagram
    participant Y as You
    participant K as Cockpit steer box
    participant L as review_loop
    participant C as Coder (ACP session 42)
    participant R as Reviewer
    L->>C: Round 1, build 02-cockpit-tabs
    Y->>K: Nudge, also add Cmd+1..7 shortcuts
    K->>L: queue nudge, wait for boundary
    C-->>L: Round 1 diff
    L->>R: critique Round 1
    R-->>L: 2 findings
    L->>C: Round 2 prompt, findings plus queued nudge
    C-->>L: Round 2 diff with shortcuts
    Note over Y,C: later in Round 2
    C->>C: starts editing src/team, wrong folder
    Y->>K: Interrupt, only src/ui
    K->>C: cancel current turn now
    K->>C: re-prompt same session 42 with correction
    C-->>L: corrected diff in src/ui only
```

### 3.2 Bounded peer consultation (`consult`)

**Scenario.** `Coder` is editing `src/ui/WebviewHtml.ts` and needs a quick answer from `Security`: _"Is `img-src data:` safe for badge icons here?"_ A full `handoff` would be too heavy: it gives the whole job away and takes minutes.

`consult` is different from `handoff` in three ways:

1. **One question, one answer.** The answer is capped (for example, 4 lines) and time-boxed (for example, 10 seconds of model time).
2. **Locked read-only.** `Security` is forked with read-only permissions. It can read the file but cannot edit anything. (Read-only agents are already refused before any auto-approve today, `src/chat/TurnRouter.ts`.)
3. **Small footprint.** The answer appears as one collapsible row in `Coder`'s turn, and a short note goes on the `RunLedger` so later agents see the decision without re-asking.

```mermaid
sequenceDiagram
    participant C as Coder
    participant H as TeamHub
    participant S as Security (read-only fork)
    participant L as RunLedger
    C->>H: consult Security, is img-src data safe for badges in WebviewHtml.ts
    H->>S: fork with read-only lock, 4-line cap, 10s budget
    S->>S: reads WebviewHtml.ts CSP
    S-->>H: Safe for static badges you generate. Do not allow data for user content. Keep script-src nonce-only. Add a test for the CSP string.
    H->>L: note, CSP img-src data approved for generated badges
    H-->>C: 4-line answer as one collapsible row
    C->>C: continues editing, same turn
```

What you see in chat:

```
▸ Consulted Security (read-only, 6s): img-src data: OK for generated badges ✓
```

### 3.3 Pre-code spec sign-off (`loop: signoff`)

**Scenario.** Before any TypeScript is written for `03-mid-flight-steering.md`, the spec is agreed. `Architect` drafts it. `Reviewer` (on Gemini) and `Security` (on GPT) each get **one** objection round, so the debate cannot run forever. `Architect` settles what it can and escalates only a real product choice to you with `ask_user`. The engine then stamps an `agreedHash` (a hash of the agreed text) into the spec. Any later edit to the spec changes the hash, so a receipt can prove it built what was agreed.

```mermaid
sequenceDiagram
    participant A as Architect
    participant E as Signoff engine
    participant G as Reviewer (Gemini)
    participant S as Security (GPT)
    participant Y as You
    A->>E: draft 03-mid-flight-steering.md
    par one objection round each
        E->>G: review draft
        G-->>E: 1. nudge queue lost on reload. 2. Interrupt vs resume unclear.
    and
        E->>S: review draft
        S-->>E: 3. steer text must not bypass read-only lock
    end
    E->>A: 3 objections
    A->>A: resolves 1 (journal-backed queue) and 3 (same permission path)
    A->>Y: ask_user, should Interrupt discard the partial diff or keep it for review
    Y-->>A: keep it, pending in Changes
    A->>E: revised spec
    E->>E: stamp agreedHash 7f3c..., status Agreed
    E-->>Y: spec saved, slice 03 now Agreed on the board
```

---

## 4. Workspace and chat window layout

### Before: v0.4.0 today

Today the secondary sidebar has **6 separate containers** (Team, Knowledge, Tasks, Sessions, Changes, Subscriptions), and all 6 use the same `resources/icon.svg` (checked in `package.json`, `contributes.viewsContainers.secondarySidebar`). You cannot tell them apart without hovering. Runs show only as text in the chat.

```
┌──────────────────────────────────────────────────────────────────────────────────┐
│ VS Code                                                                          │
├────┬───────────────┬─────────────────────────────────────┬──────────────────┬────┤
│ Act│ Explorer      │ Editor: src/ui/WebviewHtml.ts       │ Team             │ ◆  │
│ bar│               │                                     │ ─ Coder   busy   │ ◆  │
│    │ src/          │   (inline diff from Coder)          │ ─ Reviewer idle  │ ◆  │
│ ◆  │  chat/        │                                     │ ─ Security idle  │ ◆  │
│    │  team/        │                                     │                  │ ◆  │
│    │  ui/          ├─────────────────────────────────────┤                  │ ◆  │
│    │               │ Chat: @relay                        │                  │    │
│    │               │ > /feature 02-cockpit-tabs          │                  │ 6  │
│    │               │ ▸ Handoff to Coder ...              │                  │ same│
│    │               │ ▸ Handoff to Reviewer ...           │                  │icons│
│    │               │ (swarm lanes: not visible)          │                  │    │
│    │               │ [Keep] [Undo]                       │                  │    │
└────┴───────────────┴─────────────────────────────────────┴──────────────────┴────┘
```

### After: v0.5.0 Hybrid Cockpit + Run Theater

- **Left / center-left: Native VS Code Chat.** Unchanged in spirit: inline editor diffs, the native Keep/Undo bar, `#pack` completions, slash commands. Each run gets a compact row with `[Open in Theater]`.
- **Center-right: Run Theater** (a `WebviewPanel`). Opens when you inspect a swarm, a loop, or background work. One column per lane, live tool ticks, lane-guard badges (a lane is the set of files a shard is allowed to edit, its `owns` globs), a steer box per lane, and the merge gate at the bottom.
- **Right: one Relay Cockpit** in the secondary sidebar. 7 compact tabs replace 6 icons, with a `[↗ Pop out]` button.

```
┌───────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ VS Code                                                                                               │
├──────────────────────────┬──────────────────────────────────────────────────┬─────────────────────────┤
│ CHAT (native)            │ RUN THEATER: swarm "v0.5 slice 02+04"   ● live   │ RELAY COCKPIT  [↗ Pop out]│
│                          │                                                  │[Work ●2][Changes 4]     │
│ > /feature 02-cockpit-   │ ┌──────────────┬──────────────┬──────────────┐   │[Inbox 1][Plan 2/4]      │
│   tabs #chat-surface     │ │ Coder 1      │ Coder 2      │ Coder 3      │   │[Packs][History][Quota]  │
│                          │ │ src/trace/** │ src/team/**  │ resources/   │   ├─────────────────────────┤
│ ▸ Swarm: 3 lanes ● live  │ │ 🔒 in lane   │ 🔒 in lane   │ team/**      │   │ WORK                    │
│   [Open in Theater]      │ │              │              │ 🔒 in lane   │   │ ● swarm 02+04  3 lanes  │
│                          │ │ ✓ read 4     │ ✓ read 6     │ ✓ read 2     │   │   Round 1/3  4m12s      │
│ ▸ Consulted Security     │ │ ✎ Journal.ts │ ✎ Cockpit.ts │ ✎ cockpit.js │   │ ● review_loop 03        │
│   (6s): img-src data OK  │ │ ⟳ tsc        │ ✎ Tabs.ts    │ ⚠ tried      │   │   waiting: sign-off     │
│                          │ │              │ ✓ lint       │ src/ui/x.ts  │   │ ✓ 01-run-journal        │
│ ┌──────────────────────┐ │ │              │              │ → refused    │   │   [View Receipt]        │
│ │ src/ui/Tabs.ts  +42  │ │ │[Steer this   │[Steer this   │[Steer this   │   ├─────────────────────────┤
│ │ (inline diff)        │ │ │ lane...]     │ lane...]     │ lane...]     │   │ PLAN  v0.5  ▓▓▓▓░░ 2/4  │
│ └──────────────────────┘ │ └──────────────┴──────────────┴──────────────┘   │ 01 Shipped              │
│                          │ ┌──────────────────────────────────────────────┐ │ 02 Building ●           │
│ [Keep] [Undo]  4 files   │ │ MERGE GATE: integrate()  →  npm test         │ │ 03 Agreed               │
│                          │ │ lanes clean 2/3   ⏳ waiting for Coder 3      │ │ 04 Draft                │
│ ┌──────────────────────┐ │ │ [Nudge all] [Interrupt all] [Integrate]      │ │ ⚠ +1 slice proposed     │
│ │ Ask Relay... #pack / │ │ └──────────────────────────────────────────────┘ │ [Open Roadmap Board]    │
│ └──────────────────────┘ │                                                  │                         │
└──────────────────────────┴──────────────────────────────────────────────────┴─────────────────────────┘
```

What each Cockpit tab holds:

| Tab       | Holds                                                        | Today's equivalent                   |
| --------- | ------------------------------------------------------------ | ------------------------------------ |
| Work ●2   | Live and recent runs from the journal, with steer and replay | Tasks + Team status                  |
| Changes 4 | Pending files by chat, Keep/Undo                             | Changes (already a webview in 0.4.0) |
| Inbox 1   | Proposals, `ask_user` questions, sign-off escalations        | Review inbox                         |
| Plan 2/4  | Current milestone's slices; opens the Roadmap Board          | (new)                                |
| Packs     | Knowledge Packs, Librarian warnings                          | Knowledge                            |
| History   | Past chats and runs, replayable from the journal             | Sessions                             |
| Quota     | Subscription usage and rate limits                           | Subscriptions                        |

Keyboard: `Cmd+1..7` jumps to a tab (the very shortcuts from the steering example).

### How a click moves between the three surfaces

```mermaid
flowchart LR
    CH["Chat run row"] -->|"Open in Theater"| TH["Run Theater"]
    CK["Cockpit Work tab"] -->|"click a run"| TH
    TH -->|"Steer this lane"| J["Run Journal"]
    J --> CH
    J --> CK
    CK -->|"Plan tab, Open Roadmap Board"| RB["Roadmap Board on roadmap.md"]
    RB -->|"Run /feature"| CH
```

---

## Suggested build order (matches the v0.5 sub-roadmap)

1. **01-run-journal** first, alone: everything else reads from it.
2. **02-cockpit-tabs** and **03-mid-flight-steering** in parallel lanes (`src/ui/**` vs `src/workflows/**` + `src/chat/**`).
3. **04-trace-replay** after 02, since replay lives in the Cockpit and Theater.
4. v0.6 (`consult`, `loop: signoff`, receipts carrying `agreedHash`) is planned in detail only when v0.5 ships.

## Open questions for the user

- Should `Shipped` require a merge to `main`, or is `Verified` on a branch enough for the progress bar?
- When `Coder` proposes a new slice, should it pause the milestone until you accept, or keep building and flag it?
- Should the Run Journal live in extension storage (like chats today) or in `.relay/` (visible in git)? Receipts belong in `.relay/reports/`; the raw journal is probably too noisy for git.
- Chat-surface constraints: `yieldRequested` and any new chat API use must go through `src/chat/proposed.ts` with a stable fallback, per the chat-surface Knowledge Pack.

## Sources (read 2026-11-18, `fa5add6`)

- 30-minute drop: `src/team/Handoffs.ts:48-50`, `src/team/WorkTree.ts:229-239`.
- Sidebar: `package.json` `contributes.viewsContainers` (6 secondary-sidebar containers, one shared icon) and `contributes.views`.
- `yieldRequested`: `src/proposed/vscode.proposed.chatParticipantPrivate.d.ts:488`.
- Review loop, run ledger, project check: `src/workflows/ReviewLoop.ts`, `src/workflows/RunLedger.ts`, `src/workflows/ProjectCheck.ts`; relay-overview knowledge pack.
