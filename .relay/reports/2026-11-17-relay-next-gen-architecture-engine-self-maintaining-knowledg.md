---
title: "Relay Next-Gen Architecture: Engine, Self-Maintaining Knowledge & UI"
date: 2026-11-17
kind: plan
agent: Writer
from: "Relay Self-Hosting Adoption And Bug Fixes Summary"
---

# Relay Next-Gen Architecture: Engine, Self-Maintaining Knowledge & UI

**Status:** proposal for sign-off · **Date:** 2026-11-17 · **Scope:** design only, no code changed yet

> **How to read this.** "Today" means Relay as it is at `4f008b1` on the `self-hosting` branch. Everything labelled "Next-Gen" is a **proposal**. Names such as `RunLedger`, `submit_result`, `integrate()` and the "Librarian" are suggested names for parts that do not exist yet.

---

## 0. Conclusion first: five decisions

**The problem today.** `Lead` works like a telephone operator. It reads one agent's long prose report and types it out again for the next agent, round after round. Domain know-how sits inside per-folder specialist agents (`Chat-Surface`, `Test-Harness`). So work that crosses two folders gets split in two, and `Architect`, `Reviewer` and `Security` never see the specialist's rules.

**The shift.** Keep **how agents work** (roles and an engine) apart from **what your project knows** (knowledge packs). Then:

| #   | Decision                                         | In one line                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Universal generic roles**                      | The same small team on every project: `Lead`, `Architect`, `Coder`, `Reviewer`, `Security`, `Tester`, `Researcher`, `Writer`. A custom `.agent.md` only for a role with its own tools or permissions (for example `Ops` with production SSH). Never "a Coder who knows folder X". |
| 2   | **Self-maintaining knowledge packs**             | `.relay/knowledge/<subject>/` holds architecture, conventions, `known-issues.md` and `notes.md`, plus optional hints (`min-effort: medium`, `require-review: [Security]`). Relay finds the right pack on its own and gives it to **whichever role** touches that subject.         |
| 3   | **Shared run clipboard + one session phonebook** | Results live on disk as small typed items plus `git` commit and diff refs. Each session is sent only what it has not seen yet. Workflow stages and hand-offs use one session registry, so no agent forgets between stages.                                                        |
| 4   | **Code-driven execution shapes**                 | Straight pipelines, an automatic **Build → Check → Rival-Model Review** loop that runs _outside_ `Lead`'s context, and parallel swarms with guarded lanes that merge and test the combined result.                                                                                |
| 5   | **Smart, rival-brain model routing**             | Cheap fast models for simple steps, deep models for hard ones, and **a different model family** for the reviewer than for the writer (Claude writes, Gemini or GPT reviews), all within subscription limits.                                                                      |

**The rule every mechanism must follow:** it works the same on Day 1 in an unconfigured Rust, C#, Python or Go repo and in Month 6 of a polyglot monorepo. No per-language regexes, no hand-kept glob lists.

---

## 1. System overview

```mermaid
flowchart LR
    U["User request"] --> KR

    subgraph KR["Knowledge Resolver"]
        direction TB
        M["1. Pack menu (~400 tokens)"]
        L["2. VS Code language servers"]
        G["3. git co-change history"]
        D["4. Word index + post-edit diff scan"]
    end

    KR --> RC["Shared Run Clipboard (RunLedger)"]

    RC --> P["Pipeline: Scope → Design → Build → Ship"]
    RC --> S["Owned-lane swarm: Coder 1..n"]
    RC --> B["Build → Check → Review loop"]

    P --> LIB["Same-turn Librarian check"]
    S --> LIB
    B --> LIB

    LIB --> UI["One VS Code Keep/Undo bar + Knowledge cards"]
    UI --> U
```

In words: the request is matched to knowledge packs; every step reads and writes the shared clipboard instead of pasting prose; the engine (not `Lead`) moves work between steps; before the turn ends a quick check offers knowledge updates; the user sees one Keep/Undo bar with knowledge cards next to it.

---

## 2. Part 1: retire folder specialists, keep their knowledge

### 2.1 Why specialist agents hurt

- **Cross-cutting bugs split in two.** A bug that touches `src/chat/` and `src/test/` today goes to `Chat-Surface` and `Test-Harness`. Two agents, two worktrees, one bug.
- **The people who most need the rules don't get them.** `Architect`, `Reviewer` and `Security` never receive `chat-surface/known-issues.md`. A reviewer can approve a direct proposed-API call that the house rules forbid outside `src/chat/proposed.ts`.
- **Standard workflows skip specialists.** `/feature` names `Coder` for Build. The specialist is only used if `Lead` remembers to route to it.
- **Idle processes pile up.** Every specialist is another runner process that may sit idle in the background.

The same thing happens on any project. A Python ML repo with an `LTX-Trainer` specialist has the same split when a training change also needs a change to the serving API.

### 2.2 Today vs. Next-Gen

| Situation                    | Specialist agents today                                                                          | Generic roles + knowledge packs                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| **Design**                   | `Architect` designs without the specialist's known issues, or `Lead` must paste them in by hand. | `Architect` gets the matched packs' `README.md` and `known-issues.md` automatically.        |
| **Cross-cutting build**      | Split across two specialists and two worktrees, then merged by hand.                             | One `Coder` with both packs loaded.                                                         |
| **Parallel swarms**          | Lanes follow agent identities, not the shape of the work.                                        | `Coder 1`, `Coder 2`… each get a lane (`owns: [...]`) and that lane's packs.                |
| **Review loops**             | `Reviewer` checks code with no domain rules.                                                     | `Reviewer` and `Security` get the same packs the `Coder` had, plus any found from the diff. |
| **Onboarding a new library** | Write a new `.agent.md`, add it to every `handoffs` list, start a new process.                   | Add `.relay/knowledge/<lib>/`. Every role uses it right away. No new process.               |

### 2.3 Four-layer detection that works in any language

A **knowledge pack** is just a folder of Markdown. Relay has to decide which packs matter for this task. It uses four layers, cheapest first. None of them knows any programming language itself.

```mermaid
flowchart TB
    T["Task text + files in play"] --> L1
    L1["Layer 1: Pack menu<br/>always shown"] --> L2
    L2["Layer 2: Language servers<br/>symbols and references"] --> L3
    L3["Layer 3: git co-change<br/>files that change together"] --> L4
    L4["Layer 4: Word index + post-edit diff scan"] --> R["Matched packs, each with a reason"]
```

**Layer 1: a tiny semantic menu (about 400 tokens for 20 packs).** Every triage prompt, and every mid-turn hand-off, carries a list of one line per pack: name plus its description from the pack's `README.md`. The model picks from it. This is the only layer that works **before any file exists**, for example "add a Postgres outbox to the billing service" in a new Go module. Pinning a pack with `#name` still works and always wins.

**Layer 2: VS Code's own language servers.** Relay already runs inside VS Code, so it can ask whichever language extension is installed, through `vscode.executeDocumentSymbolProvider` and `vscode.executeReferenceProvider`:

| Language | Answered by         | What it catches that a text search misses                      |
| -------- | ------------------- | -------------------------------------------------------------- |
| Rust     | `rust-analyzer`     | `use crate::ledger::Entry` re-exported through `mod.rs`        |
| Python   | Pylance             | `from .trainer import step` in a sibling package               |
| C#       | Roslyn / C# Dev Kit | a class in the same namespace, used **without** a `using` line |
| Go       | `gopls`             | another file in the same package, with no import at all        |
| C/C++    | `clangd`            | a header pulled in through an include path                     |

If a file references symbols defined in files that a pack already covers, that file belongs to the pack too. If no language server is installed, this layer returns nothing and the others carry on.

**Layer 3: `git` co-change history.** `git log --name-only` over recent history shows which files change together in the same commits. That finds coupling **across** languages, which no language server can see. Example from a polyglot monorepo:

```
worker/ingest.py          ┐
api/Ingest/Controller.cs  ├─ changed together in 14 of the last 16 commits
db/migrations/0042.sql    │
compose.yml (ingest svc)  ┘
```

If `worker/ingest.py` is in the `ingest` pack, the other three get it too.

**Layer 4: a word and identifier index, plus a diff scan after edits.** Relay keeps an in-memory index of words and identifiers in `.relay/knowledge/**/*.md`. When a pack says "never call `vscode.lm.registerTool` directly", any file that contains that identifier matches. Then, **after `Coder` edits and before review**, Relay scans `git diff` with the same index. If `Coder` wandered into an unexpected file mid-turn, `Reviewer` and `Security` still get that area's `known-issues.md`, and in round 2 it is given to `Coder` as well.

Every match carries its reason (`menu`, `LSP`, `co-change`, `diff`), and the UI shows it (see Part 5).

### 2.4 How the lookup keeps itself up to date

There is **no separate lookup config** (no globs, no keyword lists) to go stale:

- Saving a `.md` in `.relay/knowledge/` re-indexes it in milliseconds.
- A new file that imports or references known symbols joins the pack through the language server.
- A new file in another language joins through co-change after a few commits.
- `git mv` renames are followed, so a moved file keeps its pack.

**The same-turn Librarian check.** Before a Build & Verify loop finishes, a check that takes a few milliseconds runs:

1. **A file named in knowledge was changed or moved.** Relay nudges the agent, while it still remembers the change, to call `mark_verified` (still true) or `propose_knowledge_update` (now wrong).
2. **A bug needed several rounds to fix.** Relay asks for a one-line `propose_note` about the gotcha.
3. **A new module has grown big and no pack covers it.** A quiet chip appears: `[Draft pack] · [Link to existing] · [Ignore]`.

Nothing is ever written without the user's approval. These are proposals shown as end-of-turn cards, the same as `propose_note` today.

---

## 3. Part 2: the shared run clipboard and context control

### 3.1 What it is

The **run clipboard** (suggested name `RunLedger`) is a per-run store in VS Code extension storage (not in `.relay/`). Each step writes **typed items** through a new tool, `submit_result`:

```
{ kind: "design", summary: "Outbox table + poller; no schema change to orders.",
  file: ".relay/reports/2026-11-17-outbox-design.md" }
{ kind: "diff", base: "a1b2c3", head: "d4e5f6", files: 4 }
{ kind: "review", verdict: "changes", findings: 2, file: "..." }
```

Large content stays in files and in `git`. Agents get a two-sentence summary and a pointer, and open the file only if they need it.

The **session phonebook** maps `(runId, role, shard) → sessionId`. Workflow stages and hand-offs both use it. So `Reviewer` in round 2 is the _same session_ as round 1. Today stages and hand-offs can open separate sessions, so the agent forgets.

**Delta tracking:** for each session, the clipboard records which items it has already been given. Each new prompt contains only what is new.

### 3.2 Walkthrough: `/feature` in a Rust service

Task: "Add rate limiting to the `/ingest` endpoint." Stages: Scope → Design → Build → Review round 1 → Review round 2.

| Step                           | Today                                                                                           | Run clipboard                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Scope                          | `Lead` writes a scope in prose.                                                                 | `submit_result(kind: scope)`, 2 sentences.                                              |
| Design                         | `Architect` returns ~8k tokens. `Lead` pastes most of it into the Build prompt.                 | Design saved as a report file. `Coder` gets 2 sentences + the file path.                |
| Build                          | `Coder` returns a long change summary. `Lead` pastes it plus the design into the review prompt. | `submit_result(kind: diff, base..head)`. `Reviewer` reads `git diff base..head` itself. |
| Review round 1                 | `Reviewer` reply (~6k) pasted back to `Coder` by `Lead`.                                        | Findings item, sent straight to `Coder`'s **existing** session.                         |
| Review round 2                 | Design + diff summary + findings pasted again into a **new** reviewer session.                  | Same `Reviewer` session gets only the new diff `head1..head2`.                          |
| **Prose moved through `Lead`** | **~40k tokens**, much of it repeated                                                            | **~2k tokens**, nothing repeated                                                        |

The token numbers are estimates for a typical run, not measurements. Phase 2 should measure them on real Relay runs.

```mermaid
flowchart LR
    A["Architect"] -- "submit_result: design" --> RL[("RunLedger")]
    C["Coder"] -- "submit_result: diff base..head" --> RL
    R["Reviewer"] -- "submit_result: findings" --> RL
    RL -- "only new items" --> C
    RL -- "only new items" --> R
    RL -- "1-line status" --> L["Lead"]
```

---

## 4. Part 3: pipelines, review loops and swarms

### 4.1 Straight pipelines

Code moves the run from step to step: `Scope → Design → Build & Verify → Ship`. When a step submits its result and its gate passes, the engine starts the next step. `Lead` is not called between steps. It hears about the run when it starts, when it finishes, and when a decision is needed. Relay already has workflow stages and gates (`src/workflows/WorkflowRunner.ts`). This change makes the clipboard, not `Lead`'s prose, the thing passed between them.

### 4.2 The automatic Build → Check → Rival-Model Review loop

```mermaid
sequenceDiagram
    participant E as Engine
    participant C as Coder (Claude)
    participant K as Check gate
    participant R as Reviewer (Gemini)
    participant S as Security (GPT)
    participant L as Lead or User

    E->>C: Task + matched packs + design pointer
    C->>E: submit_result diff base..head
    loop until clean or maxRounds
        E->>K: Run project checks
        alt Checks fail
            K-->>C: Compiler or test errors, in seconds
            C->>E: New diff
        else Checks pass
            E->>R: Diff + packs + known-issues
            opt Sensitive area matched
                E->>S: Diff + security pack
            end
            R-->>E: Findings or approve
            S-->>E: Findings or approve
            E->>C: Findings only, same session
            C->>E: New diff
        end
    end
    alt Clean
        E->>L: Wake once with summary
    else Deadlock or maxRounds reached
        E->>L: Decision card
    end
```

**The check gate runs first,** so reviewer tokens are never spent on code that does not build. How it picks the command:

1. If `.relay/rules.md` names a check command, use it.
2. Otherwise detect from files at the repo (or lane) root:

| File found            | Command                                |
| --------------------- | -------------------------------------- |
| `Cargo.toml`          | `cargo test`                           |
| `*.sln` or `*.csproj` | `dotnet test`                          |
| `pyproject.toml`      | `pytest`                               |
| `go.mod`              | `go test ./...`                        |
| `package.json`        | `npm test`                             |
| none of these         | skip the gate, say so in the loop card |

In a monorepo, each changed lane runs its own detected command. Relay itself has `package.json`, so it runs `npm test`, which matches the house rules.

**Rival critics.** `Reviewer` always runs. `Security` joins when a matched pack has `require-review: [Security]`, or the diff touches an area the security pack covers. Both get the matched packs' `known-issues.md`. Their findings go straight back to `Coder`'s same session, up to `maxRounds` (suggested default 3). The engine wakes `Lead` or the user **once**: with a clean result, or with a decision card if critics and `Coder` disagree twice on the same point.

### 4.3 Lane-guarded parallel swarms

For work that splits cleanly, several `Coder` sessions run at once. Relay already gives parallel writable hand-offs a git worktree each (`src/team/Worktrees.ts`). Next-Gen adds guards around that.

```mermaid
flowchart TB
    PLAN["Architect plan with lanes"] --> PRE{"Pre-flight: do lanes overlap?"}
    PRE -- "yes" --> FIX["Ask Architect to re-split"]
    PRE -- "no" --> C1["Coder 1<br/>owns: api/**"]
    PRE --> C2["Coder 2<br/>owns: worker/**"]
    PRE --> C3["Coder 3<br/>owns: db/migrations/**"]
    C1 --> POST{"Post-flight: any edit out of lane?"}
    C2 --> POST
    C3 --> POST
    POST -- "yes" --> BACK["Return to that Coder or ask user"]
    POST -- "no" --> INT["integrate(): merge lanes into one branch"]
    INT --> CHK["One combined check run"]
    CHK --> REV["Review loop on the combined diff"]
```

- **Lanes:** each `Coder` gets `owns: [...]` paths and is fed only that lane's packs.
- **Pre-flight overlap check:** two lanes may not own the same path.
- **Shared build caches, per language:** worktrees reuse the main checkout's caches so they don't rebuild from scratch: `.venv` for Python, `CARGO_TARGET_DIR` for Rust, `node_modules` for Node (Relay already links this one). `~/.nuget` for C# and `GOMODCACHE` for Go are global already and need nothing.
- **Post-flight guard:** an edit outside the lane is sent back, never merged quietly.
- **`integrate()`:** merges the lanes into one integration branch and runs the check gate **once** on the combined result. Each lane passing alone is not enough.

---

## 5. Part 4: smart and ensemble model routing

Model choice for each step happens in three passes:

```mermaid
flowchart LR
    S["Step"] --> T{"1. Tier"}
    T -- "search, triage, routine check" --> F["Fast model"]
    T -- "architecture, subtle bug, security" --> D["Deep model"]
    F --> X{"2. Family diversity"}
    D --> X
    X -- "reviewer of a Claude diff" --> O["Gemini or GPT/Codex"]
    X -- "high-stakes path" --> EN["Two families together"]
    O --> Q{"3. Quota and health"}
    EN --> Q
    Q --> PICK["Chosen runner + model"]
```

1. **Tier.** `Fast` for search, triage and routine checks. `Deep` for design and hard bugs. A pack's `min-effort: medium` raises the floor for its area.
2. **Different family for the critic.** Models from the same family tend to miss the same things. If Claude wrote the diff, Gemini or GPT/Codex reviews it. For security or core paths, two families review together (an ensemble).
3. **Quota and health.** The existing `QuotaRouter` filters out runners near their subscription limit or not responding, and falls back to the next-best choice. It records the fallback so the UI can say "same family, quota reached".

---

## 6. Part 5: how it looks and feels in Relay

All of these are mockups. They are built from what VS Code Chat already offers (progress, buttons, collapsible blocks, the native Keep/Undo bar), reached through `src/chat/proposed.ts` with a fallback, as the house rules require.

### 6.1 Stage progress bar and clipboard pills

```
/feature  Add rate limiting to /ingest
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 ✓ Scope   ✓ Design   ● Build & Verify (round 2/3)   ○ Ship
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 [📄 Design]  [🔀 Diff: 4 files]  [✓ cargo test]  [🛡️ Security ✓]
```

Each pill opens what it points to: the design report, the diff view, the check output.

### 6.2 Active knowledge and model badges

```
📚 Active knowledge: ingest (co-change + LSP), security (diff)        [+ Pin]
🧠 Coder · Claude Opus 5.5 (Deep)
🔍 Reviewer · Gemini Hydrogen (cross-checking Claude Opus)
🛡️ Security · GPT (joined: security pack matched in diff)
```

The reason in brackets tells the user why a pack is loaded. `[+ Pin]` adds one by hand.

### 6.3 One collapsible loop card instead of eight scrolling blocks

```
▾ Build → Check → Review   ✓ clean after 2 rounds · 3m 40s
   Round 1  Coder edited 4 files · cargo test ✗ 2 errors → sent back
   Round 1b Coder fixed · cargo test ✓ · Reviewer: 2 findings · Security ✓
   Round 2  Coder fixed 2 findings · cargo test ✓ · Reviewer ✓
   [Show full transcripts]
```

### 6.4 Parallel swarm lanes

```
▾ Swarm · 3 lanes                                  integrating…
   Coder 1  api/**             ✓ 3 files   in lane
   Coder 2  worker/**          ✓ 2 files   in lane
   Coder 3  db/migrations/**   ⚠ edited compose.yml (out of lane) → returned
   Combined check: waiting for lane 3
```

### 6.5 Thoroughness picker in the chat toolbar

```
[ Agent: Lead ▾ ]  [ Model: Auto ▾ ]  [ Thoroughness: Balanced ▾ ]
                                          ├ Fast       1 pass, no rival review
                                          ├ Balanced   1 critic from another family
                                          └ Thorough   2-family ensemble + Security
```

### 6.6 End-of-turn bar

```
──────────────────────────────────────────────────────────────
 4 files changed                         [ Keep ]  [ Undo ]     ← native VS Code bar
──────────────────────────────────────────────────────────────
 📚 Knowledge update · ingest/known-issues.md
    "Rate limiter must be per-tenant, not global"  [Approve] [Edit] [Dismiss]
 🆕 New module api/limits/ has no pack   [Draft pack] [Link] [Ignore]
──────────────────────────────────────────────────────────────
```

Code changes and knowledge changes are reviewed in one place, at the same moment.

### 6.7 Side panels

```
TEAM                         KNOWLEDGE
 Lead        idle             ● chat-surface   12 files  verified 3d ago
 Architect   idle             ● test-harness    9 files  verified 1w ago
 Coder       running          ● ingest         31 files  ⚠ 2 stale refs
 Reviewer    running          ○ api/limits     (no pack yet)
 Security    –
 Tester      –
 Researcher  –
 Writer      –
```

The Team panel is a fixed short list with few background processes. The Knowledge panel becomes the map of the project: what is covered, what is stale, what is missing.

---

## 7. Part 6: phased plan and decisions needed

### 7.1 Phases

| Phase                     | Delivers                                                                                                                                                                      | Proven by                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Knowledge Resolver** | Pack menu, language-server lookup, git co-change, `.md` index, UI badges, packs given to `Reviewer`/`Security`/`Architect`. Optional `min-effort` and `require-review` hints. | Dogfood: turn Relay's `Chat-Surface` and `Test-Harness` agents into pure packs and run a cross-cutting `src/chat` + `src/test` fix with one `Coder`. |
| **2. Run clipboard**      | `RunLedger`, `submit_result`, per-session delta tracking, one session phonebook for stages and hand-offs.                                                                     | Measure tokens moved through `Lead` on the same `/feature` run before and after.                                                                     |
| **3. Engine-driven loop** | Build → Check → Rival Review loop, check-command detection, same-turn Librarian check.                                                                                        | e2e tests with the fake agents in `test-fixtures/`: failing check bounces back, `maxRounds` gives a decision card.                                   |
| **4. Swarms and routing** | Lanes with guards, `integrate()`, cross-family and ensemble routing, Thoroughness picker.                                                                                     | e2e test with three fake lanes, one going out of lane.                                                                                               |

Each phase is useful on its own and ships behind the existing tests (`npm test`, `npm run test:e2e`). Changes to `src/chat/` go through the Chat-Surface knowledge and the proposed-API wrapper.

### 7.2 Things to watch

- **Language servers may be missing or slow.** Layer 2 must time out quickly and fall back to layers 3 and 4.
- **Co-change can be noisy** in repos with big sweeping commits (formatting, version bumps). Ignore commits that touch many files.
- **Cross-family review needs at least two runners signed in.** With one, Relay falls back to a same-family review and says so.
- **Instructions and knowledge reach a session on its first prompt only** (today's behaviour). Packs found mid-run must be sent as a clipboard item, not by rewriting the first prompt.

### 7.3 Four questions for you

1. **Retire `Chat-Surface` and `Test-Harness`?** Remove their `.agent.md` files in Phase 1, keeping their knowledge folders and adding `min-effort` / `require-review` where useful. (This is about `<repo>/.relay/`, Relay's own team, not the shipped defaults.)
2. **Default Thoroughness in Chat:** `Balanced` (one critic from another family) or `Fast`?
3. **How eager should the Librarian be?** Proposal: only end-of-turn cards, only when referenced code changed or a bug took several rounds, never blocking the turn.
4. **Where do new workflows go first?** Ship them in `resources/workflows/` for all new users now, or try them in `.relay/workflows/` on Relay itself first? (Recommendation: try them on Relay first, since a shipped default only reaches users who have no workflows yet.)
