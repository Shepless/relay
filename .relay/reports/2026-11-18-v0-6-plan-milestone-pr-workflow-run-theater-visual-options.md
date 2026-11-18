---
title: "v0.6 Plan: Milestone PR Workflow & Run Theater Visual Options"
date: 2026-11-18
kind: plan
agent: Writer
from: "Main Chat"
---
# v0.6 Plan: Milestone PR Workflow & Run Theater Visual Options

## 1. Summary & decisions needed from you

**What we designed.** Two additions to v0.6, planned with Architect, Reviewer and Security:

1. **Milestone PR workflow.** Each milestone gets a branch (`milestone/v0.6`). Each slice is built in its own worktree on its own branch, then committed, pushed and opened as a PR into the milestone branch. When all slices are merged, one milestone PR goes into `main`. PR links appear on the Plan board, in the inspectors, on the Dashboard and in run receipts.
2. **A clearer Run Theater.** Today you can't tell what `Coder` and `Coder #2` are working on. Every agent card will now show its task, its lane, its live tool call, its model, its changed files, and its check and critic verdicts.

**What the reviews caught** (details in Section 4):

- Sessions and sub-sessions must follow the slice worktree, or edits land in the main checkout.
- The commit has to happen **before** the receipt is written. Otherwise `head-sha` is wrong and the slice never shows as merged.
- A dependent slice should unblock only when its dependency's PR is **merged**, not just when it is verified.
- Repo git hooks, secrets, `.github/` workflow changes and PR URLs are all ways to publish things by accident. Each one is locked down.

**We need three choices from you:**

| # | Question | Our recommendation |
|---|---|---|
| 1 | Which Run Theater layout: **A**, **B** or **C**? | **Option A.** On narrow split panes (under 520px) it stacks into Option C's single column. |
| 2 | Use `slice/<id>/<slug>` for slice branches, next to `milestone/<id>`? | **Yes.** Git stores `refs/heads/milestone/v0.6` as a file, so it can't also create `refs/heads/milestone/v0.6/09-foo`. `slice/v0.6/09-foo` with a PR into `milestone/v0.6` works everywhere. |
| 3 | When can Relay publish? | Push and open the PR automatically only when the `relay.roadmap.autoPr` setting (or a per-milestone opt-in) is on. Otherwise show a one-click **Push & Open PR** button. Always show that button, and ask in a modal, when `.github/` CI files changed. Tool auto-approve alone never pushes. |

---

## 2. Run Theater: today vs Option A vs B vs C

### How every option fixes "no idea what Coder #2 is doing"

Every agent card (a box for one agent session in the run) shows six things:

| Field | Example | Where it comes from |
|---|---|---|
| **Task headline** | `Add branch helpers for slice PRs` | A local sidecar file, `<storageUri>/theater-headlines.json`. Redacted and cut to 120 characters. |
| **Owned lanes** | `owns: src/roadmap/**` | The `handoff_parallel` shard's `owns` globs |
| **Live / last tool call** | `▸ Edit SlicePr.ts`, `▸ npm test` | Trace tool events |
| **Model + route reason** | `Claude Opus · high`, `GPT · cross-checking` | Model routing |
| **Changed files** | `SlicePr.ts, Receipts.ts (+1)` | Turn diff |
| **Inline verdicts** | `✓ check` `✓ critic approved` | Run ledger check and review items |

**Why a sidecar file?** Live runs and past replays both get the headline. The raw `.jsonl` run journal (the flight recorder) stays free of prompt text, so `session_review` can keep trusting it.

```mermaid
flowchart LR
  A["Hand-off task text"] --> B["Redact and clip to 120 chars"]
  B --> C["theater-headlines.json (local storage)"]
  D["Trace .jsonl (no prompt text)"] --> E["Theater model"]
  C --> E
  E --> F["Agent cards: live and replay"]
```

### Mockup 1: today's Run Theater (why it's confusing)

```text
┌─ Run Theater ─────────────────────────────────────────────────────────┐
│  (feature) (plan) (build) (verify)          ← flat pills, no state    │
│                                                                       │
│  ▸ Lead                                                               │
│    ▸ Coder                     ← what task? which files? no idea      │
│    ▸ Coder #2                  ← same                                 │
│    ▸ Reviewer                                                         │
│                                                                       │
│  Rounds                         ← far from the agents it describes    │
│  ┌────────┬────────┬────────┐                                         │
│  │ R1  ✗  │ R2  ●  │        │                                         │
│  └────────┴────────┴────────┘                                         │
│                                                                       │
│  turn.start  sess=4f2a…                                               │
│  handoff.session  reused=true  …     ← raw event codes                │
│  tool.call  …                                                         │
└───────────────────────────────────────────────────────────────────────┘
```

The problems: the stages have no status, agents have no task or files, rounds sit apart from their agents, and raw event codes fill the page.

### Mockup 2: Option A (recommended): stage and round story cards, with a pipeline map on top

```text
┌─ Run Theater ─────────────────────────────────────────────────────────────────┐
│ ● Lead · running · Slice 11: Slice PR on Pass                       4m 12s    │
│   branch slice/v0.6/11 → PR #18                                               │
│   Goal: commit, push and open a PR when the slice verifies                    │
├───────────────────────────────────────────────────────────────────────────────┤
│  [✓ Plan 40s] ──▶ [● Build · R2/3] ──▶ [○ Verify] ──▶ [○ Ship PR]  ← click    │
├───────────────────────────────────────────────────────────────────────────────┤
│ ✓ Plan · 40s                                                                  │
│   Architect · Claude Opus · high — split into 3 lanes                         │
│                                                                               │
│ ▸ Build · Round 1 — ✗ check failed (1m 14s)          ← earlier round, 1 line  │
│                                                                               │
│ ● Build · Round 2 of 3                                                        │
│ ┌─────────────────────────┐ ┌─────────────────────────┐ ┌───────────────────┐ │
│ │ Coder #1        ● live  │ │ Coder #2        ● live  │ │ Coder #3   ✓ done │ │
│ │ Add branch helpers      │ │ Write PR receipt fields │ │ PR badge on cards │ │
│ │ owns: src/roadmap/**    │ │ owns: src/workflows/**  │ │ owns: webview/**  │ │
│ │ ▸ Edit SlicePr.ts       │ │ ▸ npm test              │ │ ▸ (idle)          │ │
│ │ Claude Opus · high      │ │ Claude Sonnet · medium  │ │ GPT · fast lane   │ │
│ │ SlicePr.ts, Git.ts      │ │ Receipts.ts (+1)        │ │ SliceCard.tsx     │ │
│ └─────────────────────────┘ └─────────────────────────┘ └───────────────────┘ │
│   Merge worktrees: ✓ 3/3 clean   Check: ● running npm test                    │
│   Critic: ○ GPT · cross-checking (waits for check)                            │
│                                                                               │
│ ○ Verify   ○ Ship PR                                                          │
│                                                                               │
│ ▸ Raw Events (212)                                       ← tucked away        │
└───────────────────────────────────────────────────────────────────────────────┘

Narrow pane (< 520px): the three shard cards wrap into one column, the same as Option C.
```

```mermaid
flowchart LR
  P["✓ Plan · 40s"] --> B1["✗ Build · Round 1"]
  B1 --> B2["● Build · Round 2"]
  B2 --> S1["Coder #1"]
  B2 --> S2["Coder #2"]
  B2 --> S3["Coder #3"]
  S1 --> M["Merge + Check + Critic"]
  S2 --> M
  S3 --> M
  M --> V["○ Verify"]
  V --> SH["○ Ship PR"]
```

**Strengths:** you can see all parallel work at a glance, and each round's verdicts sit right under its cards. The map gives you an overview and a jump-to link. It degrades well on narrow panes.
**Cost:** medium. It needs a grouping model of stage → round → shard, plus a responsive grid.

### Mockup 3: Option B: pipeline node graph with a side inspector

```text
┌─ Run Theater ───────────────────────────────────────┬─ Inspector ─────────────────┐
│  (pan / zoom)                                       │ Coder #2            ● live  │
│                                  ┌──────────┐       │ Task: Write PR receipt      │
│                              ┌──▶│ Coder #1 │──┐    │       fields                │
│ ┌──────┐   ┌──────────┐      │   └──────────┘  │    │ owns: src/workflows/**      │
│ │ Plan │──▶│ Build R1 │──┐   │   ┌──────────┐  │    │ Model: Claude Sonnet ·      │
│ └──────┘   └──────────┘  │   ├──▶│[Coder #2]│──┼─┐  │        medium               │
│                          ▼   │   └──────────┘  │ │  │ Tools:                      │
│                     ┌──────────┐  ┌──────────┐ │ │  │   ▸ Read Receipts.ts        │
│                     │ Build R2 │─▶│ Coder #3 │─┘ │  │   ▸ Edit Receipts.ts        │
│                     └──────────┘  └──────────┘   │  │   ▸ npm test                │
│                                                  ▼  │ Files: Receipts.ts (+1)     │
│              ┌──────────┐   ┌──────────┐   ┌───────┐│ Check: ● running            │
│              │ Ship PR  │◀──│ Reviewer │◀──│ Check ││                             │
│              └──────────┘   └──────────┘   └───────┘│                             │
└─────────────────────────────────────────────────────┴─────────────────────────────┘
```

```mermaid
flowchart LR
  P["Plan"] --> R1["Build R1"] --> R2["Build R2"]
  R2 --> C1["Coder #1"]
  R2 --> C2["Coder #2"]
  R2 --> C3["Coder #3"]
  C1 --> K["Check"]
  C2 --> K
  C3 --> K
  K --> RV["Reviewer"] --> SP["Ship PR"]
  C2 -. "click" .-> I["Inspector: one node at a time"]
```

**Strengths:** it shows the structure clearly, and it reuses React Flow from the Plan page.
**Trade-off:** you have to click each node in turn to read what Coder #1 and Coder #2 are doing. In narrow split editors you have to pan. It is the most work to build.

### Mockup 4: Option C: compact vertical story feed with a collapsible events drawer

```text
┌─ Run Theater ───────────────────────────────────────────────┐
│ ● Lead · running · Slice 11: Slice PR on Pass      4m 12s   │
│                                                             │
│ ✓ Plan · 40s — Architect split into 3 lanes                 │
│ ▸ Build · Round 1 — ✗ check failed (1m 14s)                 │
│ ● Build · Round 2 of 3                                      │
│ ║ Coder #1 ● Add branch helpers · src/roadmap/**            │
│ ║          ▸ Edit SlicePr.ts · 2 files                      │
│ ║ Coder #2 ● Write PR receipt fields · src/workflows/**     │
│ ║          ▸ npm test · 1 file                              │
│ ║ Coder #3 ✓ PR badge on cards · webview/**                 │
│ ║          1 file                                           │
│ ╚═ Merge ✓ 3/3 · Check ● running · Critic ○ waiting         │
│ ○ Verify                                                    │
│ ○ Ship PR                                                   │
│                                                             │
│ ▸ Raw Events (212)                                          │
└─────────────────────────────────────────────────────────────┘
```

**Strengths:** fastest to build, and compact on any width.
**Trade-off:** parallel work is less visually separate on wide monitors, there is no overview map, and the model and route reason are hidden behind an expand.

### Comparison

| | **A: Story cards + map** (recommended) | **B: Node graph + inspector** | **C: Vertical feed** |
|---|---|---|---|
| See what every parallel agent is doing at once | ✅ side-by-side cards | ❌ one node at a time | 🟡 stacked rows |
| Overview of where the run is | ✅ pipeline map | ✅ whole graph | 🟡 scroll |
| Verdicts next to the work they judge | ✅ inline under cards | 🟡 in the inspector | ✅ inline |
| Narrow split pane | ✅ wraps to one column | ❌ pan and zoom | ✅ native |
| Replay of past runs | ✅ | ✅ | ✅ |
| Build effort | Medium | High | Low |
| Risk | Low | Medium (layout, interactions) | Low |

---

## 3. Milestone branches, slice PR workflow and PR links in the UI

### End-to-end flow

```mermaid
flowchart LR
  MAIN["main"] --> MS["milestone/v0.6"]
  MS --> WT["Worktree: relayDir/worktrees/repo/slices/v0.6/slug"]
  WT --> BR["Branch: slice/v0.6/slug"]
  BR --> BL["Build and Review Loop"]
  BL --> AV["Acceptance Verifier"]
  AV --> CM["Secret- and hook-safe commit and push"]
  CM --> PR["GitHub PR #18 into milestone/v0.6"]
  PR --> RC["Receipt: head-sha, branch, base-branch, pr-url, pr-number"]
  RC --> MG["PR merged into milestone/v0.6: status merged, dependents unblock"]
  MG --> MPR["Milestone PR: milestone/v0.6 into main"]
  MPR --> SH["Status: shipped"]
```

Slice status gains one step:

```mermaid
flowchart LR
  D["draft"] --> A["agreed"] --> B["building"] --> V["verified"] --> M["merged (into milestone)"] --> S["shipped (in main)"]
```

### Where PR links appear

**1. Plan Board: `MilestoneCard` and `SliceCard`**

```text
┌─ v0.6 · Self-hosting ──────────────── [PR → main · draft] ─┐
│  ████████████░░░░  5 / 7 merged                            │
│                                                            │
│  ┌─ 09 Slice worktrees ───────┐  ┌─ 10 Merged status ─────┐│
│  │ ✓ merged                   │  │ ✓ merged               ││
│  │ [PR #15 · merged]          │  │ [PR #16 · merged]      ││
│  └────────────────────────────┘  └────────────────────────┘│
│  ┌─ 11 Slice PR on Pass ──────┐  ┌─ 12 PR links in UI ────┐│
│  │ ● verified                 │  │ ○ blocked              ││
│  │ [PR #18 · open]            │  │ waits on 11            ││
│  └────────────────────────────┘  └────────────────────────┘│
└────────────────────────────────────────────────────────────┘
```

**2. Slice and Milestone inspectors**

```text
┌─ Slice 11 · Slice PR on Pass ───────────────────────┐
│ Status   ● verified                                 │
│ Branch   slice/v0.6/11-slice-pr → milestone/v0.6    │
│ PR       #18 · open · checks passing                │
│          [ Open PR #18 ]                            │
│ Receipt  2026-11-18 · approved · check passed       │
└─────────────────────────────────────────────────────┘

Push was skipped or you were offline:
│ PR       none yet   [ Open pull request ]           │

A dependency's PR is still open:
│ Blocked  Waiting on PR #10 to merge                 │

┌─ Milestone v0.6 ────────────────────────────────────┐
│ Branch   milestone/v0.6 → main                      │
│ Slices   7 / 7 merged                               │
│          [ Open Milestone PR → main ]               │
└─────────────────────────────────────────────────────┘
```

**3. Cockpit Dashboard (Milestone Pulse) and run receipts**

```text
┌─ Dashboard · Milestone Pulse ──────────────────────┐
│ v0.6  ████████████░░░░ 5/7 merged                  │
│ Open PRs:  #18 Slice PR on Pass   [open]           │
│ Next:      12 PR links in UI (waits on #18)        │
└────────────────────────────────────────────────────┘

Receipt front matter (new fields):
  branch: slice/v0.6/11-slice-pr
  base-branch: milestone/v0.6
  head-sha: 9f2ab01
  pr-url: https://github.com/<owner>/<repo>/pull/18
  pr-number: 18
```

---

## 4. Engineering and security safeguards built into the plan

- **Chat and sub-session worktree isolation (Slice 09).** `SessionManager`, sequential `handoff` and `AcceptanceVerify` all follow `chat.sessionCwd`. Specs, knowledge and receipts are still read and written in `roadmapRoot`. This fixes today's gap, where `subSession` and `AcceptanceVerify` use the workspace folder. The main checkout is never touched or dirtied, and `.git/info/exclude` hides the linked `node_modules`.
- **Commit before the receipt, with Keep/Undo settled first (Slice 11).** The order is fixed:
  1. Settle pending Keep/Undo edits.
  2. Stage from `git status --porcelain -z`.
  3. Commit and capture `headSha` and `treeHash`.
  4. Push.
  5. Open a PR, or reuse the existing one.
  6. Write **one** authoritative receipt.

  So `head-sha` and merged status are always accurate.
- **Honest dependencies with a `merged` status (Slice 10).** A dependent slice unblocks only once its dependency's PR has merged into `milestone/<id>`. PR state is checked in the background and cached, so squash merges count too and board loads never wait on the network.
- **Hook, secret and URL hardening (Security M1–M10).**
  - Repo git hooks are neutralised with `-c core.hooksPath=<empty>`.
  - Before a commit, staged paths and diffs are scanned for secrets, symbolic links and binaries.
  - A change to `.github/` CI files needs a modal confirmation.
  - PR URLs must match `https://<origin-host>/<owner>/<repo>/pull/<n>`. The host looks the URL up by slice or milestone ID and never trusts a URL sent from a webview.
  - Pushing never happens on tool auto-approve alone (see Decision 3).

---

## 5. Proposed v0.6 slices (09–15)

Two parallel tracks. **Track 1, PR workflow:** `09 → 10 → 11 + 12`. **Track 2, Run Theater:** `13 → 14 → 15`.

```mermaid
flowchart LR
  subgraph T1["Track 1: PR workflow"]
    S09["09 Slice worktrees"] --> S10["10 Milestone branch + merged status"]
    S10 --> S11["11 Slice PR on Pass"]
    S10 --> S12["12 PR links in UI"]
  end
  subgraph T2["Track 2: Run Theater"]
    S13["13 Task headlines + card data"] --> S14["14 Chosen layout"]
    S14 --> S15["15 Replay, narrow pane, polish"]
  end
```

| Slice | Title | What it delivers | Depends on | Track |
|---|---|---|---|---|
| **09** | Slice worktrees & session isolation | A worktree per slice on `slice/<id>/<slug>`. Chat, sub-sessions, hand-offs and the acceptance verifier all follow `sessionCwd`. Receipts and specs stay in `roadmapRoot`. | none | 1 |
| **10** | Milestone branch & `merged` status | Creates `milestone/<id>` from `main`. Adds a `merged` slice status from cached background PR state. Dependents unblock on merge. | 09 | 1 |
| **11** | Slice PR on Pass | Settle Keep/Undo → safe commit (hooks off, secret, symlink and binary scan, `.github/` modal) → push → open or reuse the PR → one receipt with `branch`, `base-branch`, `pr-url`, `pr-number`. Gated by `relay.roadmap.autoPr` or a **Push & Open PR** button. | 10 | 1 |
| **12** | PR links in the UI | PR badges on `MilestoneCard` and `SliceCard`. Branch row, Open PR, Waiting on PR and Open Milestone PR → main in the inspectors. Milestone Pulse on the Dashboard. Strict URL check on the host side. | 10 (shows data from 11) | 1 |
| **13** | Task headlines & agent card data | The `theater-headlines.json` sidecar (redacted, 120 chars). The theater model gains owns, last tool, model and route reason, changed files and verdicts per agent. The `.jsonl` stays free of prompt text. | none | 2 |
| **14** | Run Theater layout (your choice: A, B or C) | The sticky run header, then stage and round sections with shard cards, inline merge, check and critic results, collapsed earlier rounds, and Raw Events in a drawer. | 13 | 2 |
| **15** | Replay, narrow pane & polish | The one-column fallback below 520px, replays of past runs with headlines, the jump-to-stage map, and logging `pageError` in the Theater. | 14 | 2 |
