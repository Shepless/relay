# Relay on the new engine: product design

Status: draft 2, 2026-11-19. The owner has decided the five blocking questions (section 13); seven smaller ones are open. Nothing in it is built.

Audience: the owner, and the agent who will build what the owner approves.

## 1. Why this document exists

The rewrite (`docs/design/relay-rewrite-brief.md`) produced a sound engine and then removed the product that sat on top of the old one: the right-hand Cockpit, the agent roster and editor, the Knowledge tab, usage and quota, workflows, the Plan board and the Run Theater. The replacement screens were a skeleton. That was a mistake of scope: the engine was meant to carry Relay, not replace it.

This document designs how Relay's product goes back onto the engine. It does not propose copying the v0.6 screens across. For each of the owner's nine goals it sets out what v0.6 really did, what the engine gives today, where the gap is, and what to build. It draws on three sources:

- a survey of the v0.6 source (the Cockpit and its tabs, knowledge, agents, usage, planning);
- the owner's own three design reports in `.relay/reports/` (next-gen architecture, the visual guide to agent collaboration, the Run Theater options), which describe where Relay was heading;
- the findings of the 2026-11-19 monitoring run.

Section 13 lists the decisions that are the owner's, and which are made.

## 2. The nine goals, and where each stands

| # | Goal | v0.6 | New engine today | Gap |
|---|---|---|---|---|
| 1 | Speed and efficiency | Thoroughness levels, quota-aware routing, rival-family critics, a run ledger that sent each session only what it had not seen. But whole packs went on every hand-off, and Lead held one turn open for 2 h 10 min. | No call blocks; workers are told only their task; idle sessions close. | **Large.** No routing, no fallbacks, no thoroughness, and an agent file's model and effort are not applied at all. Nothing is measured. |
| 2 | Pre-built agents that can be customised | Nine built-ins, upgraded without overwriting edits, layered per project with `extends:`, edited in a form. | Agent files are read; built-ins are installed. | **Large.** No roster, no editor, no reset. Most front-matter keys have no effect. |
| 3 | Agents working together | Hand-offs, consults, review loops, sign-offs, parallel lanes, staged workflows. All blocking. | Runs, tasks, workers, mail, gates, the review loop, spec sign-off. Non-blocking. | **Medium.** No consult, no parallel lanes with a merge step, no workflows, no steering. `handoffs:` and `max-rounds` are ignored. |
| 4 | Plan roadmaps and slices, and build them | Three-level roadmap, derived status, sign-off with `agreed-hash`, acceptance verification, the Plan board. | Roadmap parsing kept; a slice can be started; receipts are written. | **Medium.** No Plan board, no sign-off gate, no hash stamp, no acceptance verification, no tick. |
| 5 | Knowledge that maintains itself | Health checks daily; a librarian that only reported; refresh only when the user asked; every change on approval. | Packs are read. | **Large.** Nothing is maintained. v0.6 itself fell short of this goal. |
| 6 | Knowledge injected where needed | A four-layer resolver chose packs per task, but sent them whole, repeatedly (about 75,000 characters per hand-off in the monitoring run). | An index once per session; full text only on request; once per content. | **Medium.** Cheap, but passive: it relies on the agent asking. The resolver is not used. |
| 7 | Visibility of what agents do and why | Work trees with live activity, route reasons, a Theater that showed raw event codes and no task text. Work vanished after 30 minutes. | Everything is in a durable store. | **Large.** The data is there; almost none of it is shown. |
| 8 | Easy to read agent structure (A passed to B) | Subagent blocks in chat, nested rows in the Dashboard, lanes in the Theater. The owner's own review: "you can't tell what Coder and Coder #2 are working on". | A plain nested card in chat; a flat board. | **Large.** |
| 9 | Rock solid infrastructure | Shared checkout, blocking calls, orphaned processes, receipts that listed other runs' files. | Worktree per run, process ownership, checked state machines, tree-stamped evidence, 103 engine tests. | **Unproven.** It has never run with a real runner or been used by a person. |

Two things stand out. First, goals 5 and 6 were not met by v0.6 either, so restoring v0.6 would not reach them. Second, goals 7 and 8 are now mostly a matter of drawing what the store already holds, which is the part of the owner's visual guide that v0.6 could not deliver ("write once, show everywhere").

## 3. Principles

1. **The engine stays.** Every screen is a client of the runtime's typed API. No screen keeps state of its own, and nothing the product needs is implemented in the host or the webview.
2. **Carry the behaviour and the look across, not the code.** The v0.6 panels were eleven hand-written scripts, each with its own state and its own way of going stale. They are rebuilt as screens of the one React application, using the v0.6 visual language (section 4.2).
3. **Product logic that was pure comes back as runtime modules with its tests**: the resolver, the librarian, health, model routing, built-in upgrades, roadmap status, verification. Most of these still exist on the branch.
4. **Every feature has an acceptance test before it is called done**, in the style of the brief's section 15, and the owner sees each milestone in a dev window before the next begins.
5. **Nothing more is deleted.** Where the rewrite removed something a user's files depend on (workflows in `.relay/workflows/`), it is restored.

## 4. The surfaces

### 4.1 Layout

The layout is the one in the owner's visual guide, which v0.6 had mostly reached:

```
┌─────────────────────────────┬───────────────────────────────┬──────────────────────────┐
│ CHAT (editor tab)           │ RUN VIEW (editor tab)         │ RELAY COCKPIT  [Pop out] │
│ Relay's own chat            │ one run: graph + inspector    │ right-hand side bar      │
│                             │                               │ [Dashboard][Changes]     │
│ ▸ Lead → Coder: add parser  │  Plan → Build → Check → Review│ [Inbox][Plan][Knowledge] │
│   working · editing a.ts    │                               │ [Agents][History][Quota] │
│ ▸ Build → Check → Review    │                               │                          │
│   round 2 of 3              │                               │                          │
└─────────────────────────────┴───────────────────────────────┴──────────────────────────┘
```

- **The Cockpit** returns to the right-hand (secondary) side bar as one view with a tab strip, a pop-out to an editor tab, count badges, and the activity-bar icon that opens it. It is one React page; switching tabs does not reload anything.
- **The chat** stays an editor tab (already built).
- **The run view** replaces the Run Theater (section 10).
- The left-hand "Board" added by the rewrite goes away; its content becomes the Dashboard tab.

Proposed tabs, in order:

| Tab | Holds | Change from v0.6 |
|---|---|---|
| Dashboard | Needs you; Happening now; milestone pulse; team and quota strip | "Needs you" now also holds questions, gates and consent cards |
| Changes | Pending files by run and by chat, Keep and Undo, merge a run | Runs appear as worktrees with Merge and Remove |
| Inbox | Knowledge and agent proposals to approve | Unchanged in purpose |
| Plan | The roadmap diagram and slice actions | Same React Flow board, folded into the app |
| Knowledge | Packs, health, coverage, upkeep | Adds what each pack cost and saved |
| Agents | The team: roster, structure, editor | **New tab.** In v0.6 this was a strip folded inside the Dashboard |
| History | Past chats and runs | Runs are replayable from the store |
| Quota | Subscriptions, usage, limits | Unchanged in purpose |

The v0.6 **Tasks** tab (a background queue) is not in this list. **Decided (decision 3):** it is folded into the Dashboard: "Start in the background" is an action there, and background work shows under *Happening now* like any other job.

### 4.2 Visual language

The v0.6 design system is kept as the baseline, expressed as tokens in the app's stylesheet:

- status colours from the theme: working (blue), waiting (yellow), handing (purple), done (green), idle (muted), failed (red);
- the animated Relay mark for a busy agent;
- codicons for kinds and statuses (the same names v0.6 used, so the product reads the same);
- pills at 14% tint, the 22 px icon button, the uppercase 11 px section heading, the dashed empty card, the tab strip with a 2 px active border and a badge.

The rewrite's stricter rules are kept on top: one type scale and one spacing scale, colours only from the theme, no injected HTML, a strict content security policy.

**Decided (decision 2):** v0.6 is the baseline, and it may be cleaned up wherever that makes it easier to read and use. The clean-up follows these rules:

- **One main action per card.** Other actions go behind a "more" button. v0.6's task card had six icon buttons in a row.
- **State in words as well as colour and icon.** "Working", "Waiting for you", "Done", never an icon alone.
- **Detail on demand.** A card shows the headline, the state and one line of what is happening. Everything else opens on click.
- **Empty states that teach.** An empty tab says what will appear there and offers the one action that fills it.
- **The same thing looks the same everywhere** (section 10.1).
- **No internal names on screen**: no ids, event names, tool names or file formats, unless the user opens a "Details" section.

### 4.3 Plain language

**Decided (decision 2):** the words on screen are for someone who has not used AI agents before. The engine keeps its own terms in code, in logs and in the tools agents call; none of them are shown to the user. Each plain word has a tooltip that gives the technical term for those who want it.

| Engine term | On screen | Example |
|---|---|---|
| Session | **Chat** | "Coder's chat" |
| Turn | **Reply** (an agent's) or **message** (yours) | "Stop this reply" |
| Queued turn | **Waiting to send** | "2 messages waiting to send" |
| Run | **Job** | "Job: Add rate limiting" |
| Coordinator | **In charge** | "Lead is in charge" |
| Worker, dispatch | **Helping**; an **attempt** when there is more than one | "Coder is helping Lead", "2nd attempt" |
| Task | **Task** | |
| Mail between agents | **Message** | "Coder sent Lead its result" |
| `report_done` | **Finished** / **Could not finish** | |
| Escalation | **Problem** | "Problem: Coder stopped without saying it was finished" |
| Gate, question, consent card | **Needs your decision** / **Needs your answer** | |
| Review loop | **Build, check and review** | |
| Round | **Try** | "Approved on the 2nd try" |
| Project check | **Tests** (or the project's own name for its check) | "Tests passed: 431" |
| Verdict | **Approved** / **Changes needed** | |
| Tree stamp | Never named. Shown as **up to date** or **out of date: files changed since** | "Review is out of date: files changed since" |
| Receipt | **Job report** | "Open the job report" |
| Worktree | **A separate copy of your project** | "This job works in a separate copy, so your files are untouched" |
| Merge a worktree | **Add to my project** | |
| Remove a worktree | **Discard this job's changes** | |
| Keep / Undo | **Keep** / **Undo** | |
| Interrupted | **Cut off when the window closed** | |
| Resume | **Continue** | |
| Abandoned, start or stop unknown | **Relay lost track of this** with what to do next | |
| Runner | **Runs on** | "Runs on Claude Code" |
| Rival model family | **Checked by a different AI** | |
| Fallback | **Backup** | "Using the backup: Claude is at its limit" |
| Usage limit, quota | **Usage** | "Claude: 82% of this week used" |
| Read-only | **Read only** | Kept as is at the owner's request (2026-11-19) |
| Knowledge pack | **Knowledge**: "notes about ..." | "Notes about the ingest service" |
| Injected | **Given to** | "Given to Coder because it is editing ingest/" |
| Stale | **Out of date** | |
| Upkeep | **Keeping knowledge up to date** | |
| Spec sign-off, `agreed-hash` | **Agree the plan**; "changed since it was agreed" | |
| Acceptance items | **Done when** | "Done when: 4 of 5 met" |
| Thoroughness | **How careful**: Quick, Balanced, Careful | |
| Preamble, MCP, ACP, dispatch id, journal | Never shown | |

Roadmap, milestone and slice are the owner's own words for planning and are kept, each with a one-line explanation the first time it is shown.

Proposed tab names in the same spirit: **Dashboard, Changes, To approve, Plan, Knowledge, Team, History, Usage** (in place of Inbox, Agents and Quota). The run view is called **the job view**. These names are open for the owner to change (decision 13).

## 5. Goal 1: speed and efficiency

### What exists

- No tool call waits for another agent, so a coordinator's turn is minutes, not hours.
- A worker receives its task and nothing else. A coordinator receives short reports. This replaces the run ledger's "send only what it has not seen" by construction.
- A follow-up goes to the same worker session, which already has the context.
- Idle sessions are closed after 15 minutes and restarted by mail.

### What is missing, and the design

**5.1 Apply the agent file.** Today a session starts on whatever model its runner defaults to. At session open the runtime sets model, effort and mode from the agent file, using the options the runner reports. If a value is not offered, the session shows a notice naming what is offered. This is the first thing to fix; nothing else in this section works without it.

**5.2 Routing as a runtime module.** `ModelRouting.ts` survives and is pure. It is completed and called wherever a session is started:

- routes in order: the agent's own runner and model, then its `fallbacks`;
- a route is blocked when a usage limit is at or over the switch threshold, until its reset time;
- a critic is routed to a different model family from the builder; at `thorough`, two families;
- a usage-limit error mid-turn retries the turn on the next route, and the chat says which route ran out;
- the reason for the choice is stored with the session and shown ("Opus · high · Reviewer's own route was at 96%").

**5.3 Thoroughness.** A per-chat setting, passed to the review loop and sign-off:

| Level | Review loop | Models |
|---|---|---|
| Fast | Build and project check, no reviewer unless a pack requires one | Fast tier preferred |
| Balanced | Plus one reviewer from another model family | As routed |
| Thorough | Plus a second reviewer from a third family | As routed |

The loop already supports "no reviewer needed" in its verdict rule; the tool has to stop requiring one.

**5.4 Do not repeat work the store can prove.**

- A passing check is reused when the tree stamp has not changed (the loop and `check_start` both ask first).
- A review verdict stands for its tree stamp; an unchanged tree is not reviewed again.
- Renamed paths in knowledge packs are fixed without a model (section 9).

**5.5 Start-up time.** Each session has its own runner process, which costs a few seconds per worker. Two options:

- *A (recommended):* keep one process per session and keep one warm spare per runner, started as soon as the previous spare is used. Ownership stays simple; the first worker of a run starts at once.
- *B:* share one runner process between the sessions of a run. Faster and lighter, but closing one session no longer means closing one process, which is the property that fixed the orphaned helpers.

**5.6 Measure it.** Per run, from the store: wall time, time in turns, time in checks, rounds, turns per agent, characters Relay sent as preamble, knowledge and mail, and characters of knowledge that were *not* sent because the session already had them. Shown on the run view and summed on the Dashboard. Without this, "faster" and "cheaper" cannot be shown, and v0.6's session-review rules (wasted rounds, repeated tasks) have nothing to read.

### Acceptance

- A session started for an agent runs on that agent's model and effort, or says why not.
- With a runner at its limit, a worker starts on the fallback route and the card says so.
- A second check on an unchanged tree does not run the command.
- A run's page shows its time and its sent-characters breakdown, and the numbers match the store.

## 6. Goal 2: pre-built agents that can be customised

### What exists

`Builtins.ts` survives: built-ins are installed, and upgraded by hash so that an edited body is never overwritten and an edit to front matter only is kept while the body is updated. Layering and `extends:` survive in `AgentDefinitions.ts`.

### The design

**6.1 Every front-matter key has an effect again.**

| Key | Effect on the new engine |
|---|---|
| `agent`, `model`, `effort`, `mode` | Applied at session open (5.1) |
| `fallbacks` | Routing (5.2) |
| `handoffs` | Who this agent may start as a worker. `worker_start` refuses anyone else. Project agents are added automatically, as before |
| `max-rounds` | Follow-ups to the same worker per coordinator turn; the loop's default round limit |
| `read-only` | See 6.3 |
| `knowledge` | The packs the agent owns (section 9 and 8) |
| `native-subagents` | Already applied |
| `default` | The agent a new chat starts with |

**6.2 The Agents tab.** One place for the team:

- the **roster**: each agent's card with icon, name, runner, model and effort, read-only lock, live state, and a mark for where it comes from: *Built-in*, *Built-in, changed by you*, *This project only*, *Changed for this project*. v0.6 tracked this but never showed it;
- the **structure**: who may give work to whom, drawn as v0.6 drew it (leads on top, their targets under a bracket);
- the **editor**, as a screen of the app with the same sections as v0.6 (identity, runs on, team, knowledge, instructions), the inherited values shown as placeholders, "change it for this project only", and *Reset to default* for a changed built-in;
- team checks (an agent on a model its runner no longer offers, an agent owning too many packs).

**6.3 Read-only agents.** The old engine enforced read-only by refusing file writes that passed through Relay. The new engine offers runners no file service, so that lever is gone. Proposed, in three layers:

1. start the session in the runner's planning mode;
2. refuse every permission request from a read-only session automatically, with a notice;
3. **check the result**: take a snapshot before and after each read-only turn. If the tree changed, the turn is marked as having broken its read-only rule, the change is listed with Undo, and a reviewer's verdict from that turn does not count.

Layer 3 is new and is stronger than what v0.6 had: it does not depend on the runner behaving. The live matrix of 2026-11-19 showed why it is needed: on the owner's machine none of Claude Code, Antigravity or Codex asked Relay for permission before writing, so layer 2 alone would hold nothing. Built in milestone A.

### Acceptance

- Editing a built-in's instructions and then upgrading keeps the edit; *Reset to default* restores it.
- A project file with `extends: Lead` changes Lead in that project only, and the roster says so.
- A worker start for an agent not in the coordinator's `handoffs` is refused.
- A read-only agent that edits a file is flagged, and its verdict is not counted.

## 7. Goal 3: agents working together

### What exists

Runs, tasks with dependencies, dispatches, mail, gates, questions to the coordinator and to the user, the review loop, spec sign-off, a parallel cap and a depth limit.

### What is missing, and the design

**7.1 Consult.** A quick question to a teammate that does no work. As a tool `consult(agent, question)`: it starts a short read-only task, returns at once, and the answer arrives as mail. Where the runner can fork a session, a consult about the caller's own work runs in a fork so it sees the context.

**7.2 Parallel lanes.** v0.6 had `handoff_parallel` with `owns` globs and an integrate step. On the new engine this is a runtime procedure, `swarm_start`:

- each piece gets its own worktree (the engine already supports a worktree per task);
- lanes are checked from each piece's own diff, which is exact, because no two pieces share a checkout;
- when all pieces report, the procedure merges them into the run's worktree and runs the project check once on the combined tree;
- a piece that edited outside its lane is sent back, not merged.

**7.3 Workflows.** `.relay/workflows/*.md` are user files the brief promised would keep working; the rewrite broke that. The definitions parser survives. The runner is rebuilt as a runtime procedure over tasks: each stage is a task or a review loop, and each gate (`you`, `verdict`, `check`, `confirm`, `paid`) is a decision gate or a check. Started from `/feature`, `/bugfix` and the rest in the composer.

**7.4 Steering.** A message to a working agent is already queued until its turn ends (*nudge*). *Interrupt* is stop, then send. Both are offered on every worker card and in the run view, and both are durable: the queue is in the store, so it survives a reload, which the owner's notes list as a v0.6 failing.

### Acceptance

- A consult returns at once and its answer starts a new turn for the asker.
- Two pieces in parallel that touch the same file are both kept apart, and the merge step reports the conflict instead of losing one.
- `/feature` runs the shipped feature workflow through its stages with its gates shown as cards.
- A nudge sent while an agent works is delivered when its turn ends, and is still queued after a window reload.

## 8. Goal 6: knowledge injected where needed

(Injection is taken before maintenance because maintenance depends on what injection records.)

### What v0.6 did

A resolver chose up to four packs per task from four kinds of signal: explicit (a pin, a `#pack`, a path that a pack names), the language server, files that change together in git history, and a loose text match. It then sent those packs whole, on the session's first prompt, again on every hand-off, every workflow stage and every sign-off prompt. Only the chat's own session and the review loop avoided repeats.

### What the engine does

Every session gets a one-line index of the packs that concern its agent, once. Full text comes only when the agent calls `knowledge_get`, and at most once per content. This is cheap, but it is not "auto-injected": it depends on the agent deciding to read.

### The design: push what is certain, offer what is likely

The resolver (`KnowledgeResolver.ts` survives) runs when a task is given to a worker, on the task's text, its lanes, and, for a reviewer, the files in the diff. Its result is used in tiers:

| Signal | What the worker receives |
|---|---|
| **Explicit**: a pin, a path rule, an `include:` path, a pack the agent owns | The pack, in its first message. In full when small; as a contents page with headings when large |
| **Strong**: language server, co-change | A contents page, with the reason |
| **Loose**: a text match | One index line only. A loose match never injects text and never requires a reviewer |
| `everyone` packs | A short essentials section, not the whole pack |

Rules:

- **A budget per session** (proposed: 8,000 tokens of pack text pushed, the rest by request). v0.6's budget was 20,000 and applied per prompt.
- **Once per content.** The deliveries table already records what each session was given and at which hash; nothing is sent twice, and a pack that changed is sent again.
- **By role.** A reviewer gets a pack's conventions, known issues and security notes, not its architecture tour.
- **Say why.** Each worker card shows "Knowledge: ingest (path rule), security (diff)". The run view shows tokens pushed, tokens fetched, and tokens *not* sent because the session had them.
- **Chores get none.** v0.6's rule that a short git or PR chore gets no packs is kept.

### Acceptance

- A task that names a file a pack covers starts with that pack; a task that does not, starts without it.
- A second task to the same session carries no pack text it already has.
- A loose text match adds an index line and nothing else.
- The run view's knowledge numbers match the deliveries table.

## 9. Goal 5: knowledge that maintains itself

### What v0.6 did

- **Health**, daily and without a model: references to files that are gone or changed since the pack was verified, packs past their `review-every`, too many loose notes, a newer release of a cited source.
- **The librarian**, at the end of a turn: which packs the change made stale, and which large new modules no pack covers. It only reported. Two of its functions (fixing renamed paths, suggesting a note after a hard fix) were written and never called.
- **Refresh**, only when the user asked: the pack's owner proposed edits; each needed approval.

So knowledge was *monitored* automatically and *maintained* only by hand. The owner's goal is the other way round: maintained automatically, with a manual trigger as the option.

### The design: upkeep is part of the run

The key change is where the edits go. A pack is files in the repository. A run works in its own worktree. So **knowledge upkeep is a task of the run, and its edits land in the run's own diff**:

1. When a run's build is approved, the runtime runs the librarian on the run's diff (no model): which pack references the change touched, renamed or removed; whether a module grew with no pack; whether the fix took several rounds.
2. **Mechanical fixes are applied at once, with no model**: a renamed path is rewritten in the packs that cite it.
3. If anything else is stale, the runtime starts one bounded **upkeep task** for the pack's owner (or Researcher), on a fast model, with only the stale items and the diff's file list. It may edit the pack files and nothing else (its lane is `.relay/knowledge/**`). It ends by marking each item *still true* or *updated*.
4. The engine stamps `verified:` on the topic files it confirms; the agent does not write dates.
5. The pack edits show in the run's Changes with the code, are reviewed in the same diff, and are merged with it or dropped with it. The knowledge change and the code change that caused it travel together.

Outside runs:

- **Health** keeps running daily without a model, and its findings feed the Knowledge tab and the Dashboard.
- **"Refresh this pack"** stays as the manual trigger. It is the same upkeep task, started by the user, in a small run of its own.
- **Notes and new packs** (`propose_note`, `propose_knowledge`, `propose_agent`) come back as tools. Their results go to the Inbox for approval, as before.

A setting chooses how far this goes. **Decided (decision 6):** Automatic is the default.

| Mode | Renamed paths | Stale content | New packs and notes |
|---|---|---|---|
| Automatic (the default) | Fixed | Upkeep task in the run; edits in the run's diff | Inbox |
| Ask | Fixed | A card per run: "3 packs are stale. Update them?" | Inbox |
| Off | Not touched | Reported only, as v0.6 | Inbox |

### The Knowledge tab

As v0.6: packs with health, scope, badges, pin, refresh, a filter, and nudges for modules with no pack. Added: when each pack was last verified and by which run; how often it was injected and fetched; what it cost in tokens this week. This turns the tab into what the owner's report asked for: "the map of the project: what is covered, what is stale, what is missing."

### Acceptance

- A run that renames a file a pack cites leaves the pack citing the new path, with no model turn spent.
- A run that changes behaviour a pack describes ends with the pack updated in the same diff, and removing the run removes the pack edit.
- With the mode set to Ask, nothing in a pack changes until the card is answered.
- An upkeep task that edits anything outside `.relay/knowledge/` is sent back.

## 10. Goals 7 and 8: seeing what agents do, why, and how they are connected

These two goals are one design. The same structure is drawn at three depths, always with the same words, icons and colours.

### 10.1 One vocabulary

| Thing | Always shown as |
|---|---|
| A piece of work for an agent | Its **task headline** (the task's title). This alone answers "what is Coder #2 doing" |
| Who gave it | "Lead → Coder" with an arrow; never "handed off" in one place and "dispatched" in another |
| State | The Relay mark (working), bell (waiting for you), tick (done), cross (failed), slashed circle (stopped), question mark (unknown) |
| What it is doing now | One activity line: "Thinking", "Editing src/a.ts", "Running npm test", "Waiting for you: run npm test?" |
| Why | Small reason tags: the route ("Opus · rival of Gemini"), the knowledge ("ingest: path rule"), the round ("round 2: 2 findings to fix") |
| Result | The Requested → Done summary, files changed, the verdict |

All of it is read from the store. The activity line is derived from the session's latest items; nothing new has to be recorded except the route reason (5.2) and the knowledge reason (section 8).

### 10.2 Depth one: in the chat

Under the turn that started it, each worker is a card: `Lead → Coder · Add the parser`, state, activity line, reason tags, and, when open, its plan, its files and its result, with *Open its chat*, *Nudge* and *Stop*.

A review loop is **one card**, as in the owner's report, not a card per step:

```
▾ Build → Check → Review   approved after 2 rounds · 3m 40s
   Round 1   Coder edited 4 files · check failed (2) → sent back
   Round 2   Coder fixed · check passed · Reviewer approved · Security approved
   [Open the run]
```

A swarm is one card with a row per lane: agent, lane, files, in or out of lane, and the combined check.

### 10.3 Depth two: the Dashboard

- **Needs you**: every open question, gate, consent card, pending change set, proposal and stale-pack notice, each with the one button that deals with it.
- **Happening now**: one work tree per run or chat. The coordinator's row, and under it, nested with a line down the left as v0.6 drew it, each worker with its headline, state, activity line and elapsed time. Workers of workers nest further. Finished work stays (it is in the store) under *Recent*, not for 30 minutes but until it is cleared.
- **Milestone pulse** and the **team and quota strip**, as v0.6.

### 10.4 Depth three: the run view

The run view is the Run Theater's successor. The owner's Theater review listed what was wrong: no task text, stages without status, rounds apart from their agents, raw event codes. The v0.6 roadmap planned a pipeline graph with a side inspector (slices 14 to 16). On the new engine the graph does not need a separate model: **it is the run's task graph in the store**.

- Nodes: tasks, checks, reviews and gates. Edges: who started what, and what depends on what. A review loop is a group with its rounds. A swarm fans out and joins at the merge.
- Each node shows the agent, the headline, the state and the round. Colours and icons as everywhere else.
- Clicking a node opens the inspector: the task, the lane, the route and why, the knowledge and why, the live activity, the tools used (as counts and titles), the files, the check, the verdict, and a link to that session's chat.
- Below the graph, a timeline in plain words ("Lead gave *Add the parser* to Coder", "Check failed: 2 failing", "Reviewer asked for changes"), built from store rows. No event codes.
- On a narrow pane the graph gives way to a vertical story of the same nodes.

The Plan board already uses React Flow, so the graph reuses it. **Decided (decision 5):** the graph.

### 10.5 The team's standing structure

Who *may* give work to whom is the Agents tab's structure view (6.2). It is the same drawing as the live trees, without the state.

### Acceptance

- With two Coders working, the chat, the Dashboard and the run view each show which task each one has.
- A failed round shows as failed in all three, from the same rows.
- Closing the window mid-run and reopening shows the run where it was, with interrupted work marked.
- The timeline contains no internal event names.

## 11. Goal 4: planning roadmaps and slices, and building them

### What exists

Roadmap, milestone and spec parsing; derived status; receipt reading; the verification rules; the Plan board's React source (kept, not built). A slice can be started with a run and a kickoff, and a restart is told what failed before.

### The design

- **The Plan tab**: the board folded into the app, fed by a runtime request. Its actions return: Build slice, Open spec, Open receipt, Open run, Tick done, Plan milestone.
- **Status from the store.** `building` is "a run with this spec is active". This fixes the v0.6 trap where `building` stuck after a reload, because runs are durable.
- **Sign-off before build.** A draft or drifted spec stops at a card (not a modal): *Sign off and build*, *Have it reviewed first*, *Cancel*. Sign-off writes `agreed-hash` again; today's `spec_signoff_start` records verdicts but stamps nothing.
- **Acceptance verification** returns as a step of the slice's run after the loop approves: a read-only verifier from another model family claims each item with evidence paths, and the engine rules on each claim (the rules in `Verification.ts` survive). The receipt gets its acceptance section back, which is what moves a slice to `verified`.
- **Commit before the receipt.** The owner's review found that a receipt written before the commit records the wrong head and the slice never shows as shipped. The run commits on its branch, then writes the receipt, then offers the merge.
- **Milestone branches and slice pull requests** (v0.6 slices 10 to 13) fit the worktree-per-run model well, but are new scope. They are left for after this design is built (decision 9).

### Acceptance

- Building a draft spec asks for sign-off first, and signing off stamps the hash.
- A slice whose loop is approved and whose acceptance items are all met with evidence shows `verified`; one with an unmet item does not.
- A slice shows `building` while its run is active and stops showing it when the run ends, across a reload.

## 12. Goal 9: rock solid infrastructure

The engine's design is sound and tested against a scripted runner. It is not yet proven. This goal is met by evidence, in this order:

1. **A live matrix, before any UI work.** For each of Claude Code, Antigravity and Codex: open a session, run a turn with tool calls, stop a turn, answer a permission card, resume after a restart, call a Relay tool through the MCP server, hit a usage limit. Each cell is run by the owner or with the owner's yes, and each failure becomes a dialect fix and a test.
2. **Sign-in.** The runner sign-in flow is ported, as a card.
3. **Recovery in the UI.** Interrupted and failed sessions show *Resume*; abandoned work says what happened.
4. **Webview failures are logged**, which v0.6's notes list as missing (a blank page left no trace).
5. **Budgets.** The Dashboard with 200 sessions and a transcript with 5,000 items stay responsive; measured, with a test.
6. **Usage as a service.** Claude's pushed limit events and `/usage` probe, Codex's session file, Antigravity's `agy -p /usage`, all on a timer and after turns, so routing never uses stale numbers (v0.6 refreshed Antigravity only when the Quota tab was open).
7. **The installed 0.5.0 stays the owner's working Relay** until the matrix passes and the milestones below have been seen in a dev window.

## 13. Decisions for the owner

**Decided on 2026-11-19:**

| # | Decision | The owner's answer |
|---|---|---|
| 1 | Keep the engine and rebuild the product on it, or revert to v0.6? | **Keep the engine and rebuild the product on it, goal by goal.** |
| 2 | The Cockpit's look | **v0.6 as the baseline. Clean it up and make it more intuitive and easier to read and use where possible. Use non-technical words wherever possible, so that someone new to AI agents knows what Relay is doing** (sections 4.2 and 4.3). |
| 3 | The Tasks tab | **Fold it into the Dashboard.** |
| 5 | The run view | **The graph**, with a side inspector (and the story layout when the pane is narrow). |
| 6 | Knowledge upkeep by default | **Automatic**: renamed paths fixed with no model; out-of-date content updated by one bounded task on a fast model, only when something is out of date, with its edits in the job's own changes. |

| 14 | Permissions | **Automatic across the board.** Agents get on with the work; Relay never asks the owner to allow an action. A chat starts in its runner's automatic mode, any permission request that still arrives is allowed at once and recorded in the chat, and a project's own commands (tests, setup) run without a card. The setting `relay.permissions: ask` brings the cards back. Agents marked "can look, cannot change" are still refused, and still checked after every reply. |

| 15 | A window reload or close mid-job | **Carry on automatically.** When the window is back, Relay continues each chat that was working, with its memory, and tells the agent it was cut off and to pick up where it left off. Chats that were idle are started again when a message arrives for them. A build, check and review saves its progress at every step and picks up where it was, with the same builder and reviewers; only one that cannot be picked up is handed back to the agent in charge to start again, with the files kept. The setting `relay.continueAfterRestart` turns this off. (This replaces the brief's "never resume without the user".) |

**Still open** (each has a recommendation; work can start on milestone A without them):

| # | Decision | Recommendation |
|---|---|---|
| 4 | The team as a tab of its own in the Cockpit? | Yes |
| 7 | How much knowledge to give an agent up front: 8,000 tokens per chat, the rest when it asks? | Yes, and tune from the measurements |
| 8 | One runner process per chat with a warm spare, or shared per job? | One per chat with a warm spare |
| 9 | Milestone branches and slice pull requests (v0.6 slices 10 to 13): in this work, or after? | After |
| 10 | Old chats: bring them into the new store, or start clean? | Start clean |
| 11 | Removed in the rewrite and not covered above: remote servers, the side question pane, the model picker's provider and version chooser, external CLI sessions in History. Which of these do you want back? | Side questions and external sessions yes; the others on request |
| 12 | Order of work (section 14) | As listed |
| 13 | The plain-language words and tab names in section 4.3 | As listed; change any you dislike |

## 14. Proposed order of work

Each milestone ends with the owner trying it in a dev window. Nothing is removed along the way.

| Milestone | Contents | Goals |
|---|---|---|
| **A. Prove the engine** | The live matrix; sign-in; apply model, effort and mode; read-only in three layers; usage service; measurements | 9, 1 |
| **B. The Cockpit and visibility** | Cockpit shell in the right-hand bar with the v0.6 visual language; Dashboard (Needs you, Happening now); enriched worker, loop and swarm cards in chat; activity lines and reason tags | 7, 8 |
| **C. Agents and routing** | Agents tab (roster, structure, editor, reset); every front-matter key effective; routing, fallbacks, thoroughness; Quota tab | 2, 1 |
| **D. Knowledge** | Resolver-driven injection with budget and reasons; Knowledge tab; health; upkeep in the run; proposals and the Inbox | 6, 5 |
| **E. Planning** | Plan tab; sign-off gate and hash; acceptance verification; receipt acceptance; tick; plan a milestone | 4 |
| **F. Working together, fully** | Run view graph and inspector; consult; swarm with merge; workflows; steering; History; composer commands and skills | 3, 7, 8 |
| **G. Hardening and release** | Budgets, soak, docs, version | 9 |

Milestone A comes first on purpose. Every later milestone draws on a real runner, and it is cheaper to find out now what a real runner does differently than after six tabs depend on it.

## 15. What this design does not cover

Terminal-hosted agents, a daemon, remote hosts, mobile, cloud, accounts, bots, a plugin system, a built-in browser. Direct Claude and Codex adapters (the brief's decision 4) stay open and are not needed for anything above.
