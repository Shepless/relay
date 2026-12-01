# What Relay can take from t3code

Reviewed 2026-12-01 against `pingdotgg/t3code @ b4fd7ba` (~1.37M lines across `apps/server`, `apps/web`, `apps/desktop`, `apps/mobile`, `packages/*` and `infra/relay`) and Relay `v2.1.8`.

**Core thesis:** t3code is an open-source control plane for developers who read diffs, run terminals and drive coding agents thread by thread. Relay is an autonomous pipeline for an owner who directs outcomes and judges the running product while agents plan, build, test, check and merge ([what-relay-is.md](../what-relay-is.md)). Most of t3code's developer cockpit does not belong in Relay; the ~35 ideas below survive because they make Relay safer overnight, faster on long-running projects, reachable away from the desk, or clearer to direct.

Items marked **mock-up first** add or change something visible on screen, so a mock-up is signed off before code is written. Items marked **rule change** change an existing written rule in `what-relay-is.md`, `how-relay-works.md` or `look-and-feel.md`.

---

## Suggested order

### Batch 1 — Immediate foundation & overnight wins (all Small / Small–Medium)

1. **Keep the Mac awake while agents work** (`caffeinate -i -w <mainPid>` + 60 s release grace; closing the lid still sleeps).
2. **Tell a resumed agent what was cut off, and cap crash loops** (distinguish pre-prompt failures from mid-turn cut-offs; cap auto-continuations at 3 within 5 minutes, then move to *Needs you*).
3. **Store + app backup and trial-boot commit boundary on updates** (check disk space, copy `relay.db` + `-wal` + `-shm` before migrations, keep `Relay.app.prev` until the new version reports healthy, and offer *"Put the data back as it was before the update"* on failure).
4. **SQLite power-cut safety on macOS APFS** (`PRAGMA checkpoint_fullfsync = ON` and `PRAGMA journal_size_limit = 67108864` in `src/runtime/store/StoreCore.ts`).
5. **Index incremental chat catch-ups** (`CREATE INDEX items_updated ON items (session_id, updated_at, ordinal)` so `JournalStore.listItemsSince` stops scanning the whole Project chat every 50 ms).
6. **Disk-space & host-pressure preflight circuit breaker** (check free disk space before creating slice build copies or pre-merge backups; pause new starts with a plain-English *Needs you* card instead of corrupting overnight builds).
7. **Fold huge pastes (>400 lines) into attached files** (`pasted-1.txt` with line count; `⌘⇧V` pastes raw text).
8. **Typing a message into a stopped or cut-off chat restarts it** (**rule change** — replaces *"press Resume, wait, then type"*; only the owner's own message starts it).

### Batch 2 — Remote & phone access (Stage 1: Direct to Mac over Tailscale HTTPS)

Serve a 3-screen installable Home-Screen web app (**Needs you**, **Projects**, **Lead chat**) directly from Relay over `tailscale serve` HTTPS, with QR `#fragment` pairing, scoped permissions, Web Push notifications, and an authenticated tunnel to try the running product on phone/iPad while the Mac is awake.

### Batch 3 — High-leverage UX, agent reliability & test harnesses

In-turn schema validation on agent reports (`report_done`, `doesNow`, `review_findings`), `#` slice/milestone tag references, `⌘F` / `⌘K` search across chats and slices, *"Send now"* on queued messages, pictures/files in question answers, self-contained HTML mock-up cards + Mermaid diagrams, local Apple Speech dictation, *"Ask aside"*, and recorded ACP provider replay fixtures + prompt evals.

### Batch 4 — Home-server store-and-forward inbox (Stage 2 remote)

Tiny daemon on the always-on Linux home server that mirrors `ViewHub` snapshots, sends Web Push alerts, and holds queued answers/messages with idempotency receipts while the Mac's lid is closed.

---

## 1. Remote access and companion apps

### What NOT to lift from t3code

- **No separate React Native app** (`t3code/apps/mobile` is ~187k lines plus a custom UIKit `react-native-screens` fork). t3code needs native screens because developers browse file trees, diffs, PRs and terminals on a phone. Away from the Mac, Relay's owner only needs three screens: **Needs you**, **Projects**, and **Lead chat**.
- **No cloud relay or third-party auth** (`t3code/infra/relay`: Cloudflare Workers, Durable Objects, Clerk OAuth, T3 Chat plan tiers). Relay is single-owner, with a Mac and an existing Linux home server (`src/app/main/updater.ts`).

### Why Relay's architecture fits a Tailscale PWA cleanly

Relay's renderer (`webview/app`) already talks to its engine over a single message-passing `Bridge` (`{ postMessage, onMessage, getState, setState }` in `webview/app/bridge.ts`) with zero Electron or VS Code imports, and `ViewHub` already pushes compact versioned patches (`applyPatch`). One codebase and kit (`webview/app/kit`) can render both desktop and phone.

### Six concrete pieces to lift from t3code's remote stack

1. **Zero-config `tailscale serve` management** (`packages/tailscale/src/tailscale.ts`):
   - Parse `tailscale status --json`, checking `BackendState === "Running"` (`tailscale down` leaves stale `Self.DNSName` entries behind) and `CapMap` for HTTPS certificate support.
   - Configure `tailscale serve --https=443` automatically and classify errors into safe diagnostic tags (`not-running`, `not-logged-in`, `permission-denied`, `unsupported-target`) without ever logging `tskey-…` secrets.
   - Serving over `https://<host>.<tailnet>.ts.net` unlocks **iOS Safari Home-Screen Web Push (VAPID)** and **microphone access** with zero Apple Developer account or App Store review.

2. **Two-stage rollout (Mac-direct first, Home-server mirror second):**
   - **Stage 1 (Direct to Mac, Effort: M):** With *Keep the Mac awake* active, the Mac is already awake whenever evening roadmaps are building. Serve the 3-screen PWA directly from Relay on the Mac over Tailscale HTTPS, with VAPID Web Push for *Needs you* cards.
   - **Stage 2 (Linux home-server mirror & inbox, Effort: M):** Relay on the Mac keeps an outbound connection to a small daemon on the Linux home server (`docs/plans/relay-app.md` parked plan). The server keeps the latest `dashboard`, `plan` and `projectChat` views, sends Web Push notifications, and holds answers/messages while the Mac sleeps, handing them over when it wakes.

3. **QR pairing with `#fragment` secrets, short-lived WS tickets, and server-enforced scopes** (`docs/internals/04_environment-auth.md`, `apps/web/src/hostedPairing.ts`, `RpcAuthorization.ts`):
   - Put one-time pairing tokens in the URL `#fragment` (never query parameters, keeping secrets out of HTTP logs and history), strip immediately on load, and exchange for a revocable device session.
   - Mint short-lived tickets for WebSocket upgrades so long-lived bearer tokens never appear in socket URLs.
   - Enforce the phone's narrower capability ceiling (**answer, approve release, chat, stop — never edit settings, agents, or access**) on every RPC call on the engine/server side, not merely by hiding buttons.

4. **Flaky-network connection supervisor & command idempotency receipts** (`docs/internals/09_connection-runtime.md`, `CommandReceiptStore.ts`):
   - Today `webview/app/bridge.ts` assumes an immortal local `MessagePort` (`waiting` promises have no timeout or reconnect lifecycle).
   - Over cellular/Wi-Fi handoffs: single retry owner with jittered backoff; **probe the existing socket on phone wake** before replacing it (mobile OS offline flags frequently lie); keep transport state separate from data freshness so cached *Needs you* / *Projects* stay readable offline under a quiet *"Mac asleep · last seen 14m ago"* banner without implying live state.
   - Attach a `commandId` receipt (`CommandReceiptStore`) to remote mutations (answering a question, approving a release, sending a message) so reconnects or double-taps on a poor connection never execute twice.

5. **Authenticated "Open running product" preview tunnel** (`docs/internals/05_remote.md`, `docs/user/remote-access.md`):
   - Because Relay reviews slices *in the running product* (*"Merge first, review after"*) rather than by reading diffs, proxy or expose the active `Run` port over Tailscale behind the paired session so the owner can tap **Open running product** from an iPad or phone to judge a finished milestone.

6. **Shell-owned responsive width classes** (`docs/internals/11_mobile-layout.md`):
   - Feature components never branch on screen width or device. Only the outer shell switches `<600 px` from multi-column panes to push navigation + bottom sheet (`SlideOver` / `QuestionDrawer`).

---

## 2. UI and UX

1. **A huge paste becomes an attached file** (Effort: S)
   - **What you get:** Pasting Docker or server logs into Lead keeps the chat readable and never freezes the composer.
   - **What changes:** Pastes over ~400 lines fold into a `pasted-1.txt` attachment showing its line count; `⌘⇧V` pastes raw text inline.
   - **t3code:** `ChatComposer.tsx` (`foldPastedText`), `docs/user/composer.md`.

2. **Name a slice by its short tag (`M5 · 04`), and Lead understands it** (Effort: S–M)
   - **What you get:** *"Rebuild M5 · 04 with the fix"* reaches that exact slice, and typing `#` lists milestones and slices by tag above file results.
   - **What changes:** Expose milestone/slice short tags (`tagOf`) in Lead's roadmap/plan tool outputs and inputs first, then add `#` tag completion in `Composer.tsx`.
   - **t3code:** `ComposerCommandMenu.tsx`.

3. **Search what was said: `⌘F` in a chat, `⌘K` across chats and slices** (Effort: M · **mock-up first**)
   - **What you get:** Finding what Lead said last week or jumping to a finished slice by tag takes seconds.
   - **What changes:** One search backs `⌘F`, `⌘K`, and Lead's own `chat_history` (extended across the project's chats). Start with direct SQLite queries; add SQLite FTS5 trigram indexing only if measured slow.
   - **t3code:** `ThreadFindBar.tsx`, `CommandPalette*.tsx`, `069_ThreadMessageSearch.ts`.

4. **Per-reply render error boundary** (Effort: S)
   - **What you get:** One malformed markdown block or card falls back to plain text with one quiet line and a Health log entry instead of blanking the whole Project page.
   - **t3code:** `RenderErrorBoundary.tsx`.

5. **Select part of Lead's reply and answer just that** (Effort: S · **mock-up first**)
   - **What you get:** Push back on one sentence of a long plan without retyping it (*"Reply to this"* inserts a clean quote into the message box).
   - **t3code:** `AssistantSelectionToolbar.tsx`.

6. **"Send now" on a message waiting in the queue** (Effort: S–M · **mock-up first**)
   - **What you get:** An urgent queued note (*"stop, wrong table"*) can be steered straight into the running reply alongside its attachments, beside *Edit* and *Cancel*.
   - **t3code:** `QueuedRunsControl.tsx`.

7. **`⌘[` and mouse Back button mean Back** (Effort: S)
   - **What you get:** Moving into and out of slices and chats matches standard macOS navigation, calling the same Back action as the page bar's arrow.
   - **t3code:** `HistorySwipeNavigation.tsx`.

8. **Local voice dictation seeded with project vocabulary** (Effort: M · **mock-up first**)
   - **What you get:** Speak direction or product feedback into the draft box using on-device Apple Speech on macOS (and on-device speech on mobile over Tailscale HTTPS)—zero cloud audio, nothing sent until you press Send. Seed custom vocabulary from the project's name, milestone tags, slice titles and knowledge topics.
   - **t3code:** `native/apple-speech`, `docs/user/voice-input.md`.

9. **"Ask aside" (`/btw` ephemeral question without polluting Lead's permanent chat)** (Effort: S–M · **mock-up first**)
   - **What you get:** Ask a quick side question against Lead's current context without adding turns to the permanent Project conversation or pushing Lead's memory bar toward an 80% *Start fresh* reset.
   - **t3code:** `/side` and `/btw` side chats (`docs/user/composer.md`).

10. **Self-contained visual mock-up cards (`html_render`) and Mermaid diagrams** (Effort: M)
    - **What you get:** Architecture/flow diagrams rendered lazily in theme colours (with source folded underneath) in replies, plans and Knowledge—plus self-contained HTML mock-up snapshots (with local images inlined so they survive worktree cleanup) building on Relay's existing sealed `pageServer.ts` for *"mock-up first"* sign-offs.
    - **t3code:** `MarkdownMermaidCodeBlock.tsx`, `apps/server/src/htmlRender`, `docs/user/html-renders.md`.

---

## 3. Workflow and agent reliability

1. **Tell resumed agents what was cut off, and cap crash-continuation loops** (Effort: S)
   - **What you get:** After an app update or crash, resumed agents stop repeating half-finished state changes (such as a second migration or `docker compose up`), and a poison chat stops crashing an engine in an infinite loop.
   - **What changes:**
     - Distinguish turns that failed *before* the provider accepted the prompt (`continuationFailedBeforePrompt`: safe to retry unless `usage_limit` / `permission_error`) from mid-turn cut-offs.
     - For mid-turn cut-offs, name the in-flight tool steps in the continuation prompt and instruct the agent to verify they did not already take effect before repeating them.
     - Cap auto-continuations at 3 within 5 minutes (2 retries after initial cut-off); beyond that, stop and surface in *Needs you*. Never auto-continue user-stopped chats or chats waiting on an open question/card.
   - **t3code:** `RestartContinuation.ts`, `RestartBackgroundNote.ts`.

2. **Sending a message to a stopped or cut-off chat restarts it** (Effort: S · **rule change**)
   - **What you get:** One step instead of *"press Resume, wait, then type"*.
   - **What changes:** Keep the composer enabled with a quiet banner above it explaining why the chat stopped. Sending an owner message wakes the chat and delivers the message (`sendWhenLive`); nothing else restarts it automatically.
   - **t3code:** `docs/user/composer.md`.

3. **Store + app backup and trial-boot commit boundary on updates** (Effort: S–M)
   - **What you get:** A bad release or failed migration never leaves a project's SQLite store half-upgraded or deletes the working `Relay.app` before the new one proves it can boot.
   - **What changes:**
     - Check free disk space first; before applying new schema migrations, snapshot `relay.db` (plus `-wal` and `-shm`), keeping the last two version boundaries without overwriting on retry.
     - In `src/app/main/updater.ts`, stop deleting `$OLD` (`Relay.app.old`) immediately after `ditto`: keep `Relay.app.prev` until the new version boots and opens its stores cleanly.
     - Offer *"Put the data back as it was before the update"* if startup/migration fails (never silently discarding work), and add a forward-migration smoke test against a fixture store from an older version.
   - **t3code:** `docs/internals/07_server-updates.md`, `serviceLauncher.ts`.

4. **In-turn schema validation on structured agent tool calls (`t3_submit_output` pattern)** (Effort: S)
   - **What you get:** Fewer wasted builds and malformed receipts when builders or reviewers omit required fields.
   - **What changes:** Validate structured agent tool submissions (`report_done` verdicts, `doesNow` one-sentence delivery summaries, `review_findings`, `evidence_record`) strictly and return human-readable schema errors in-turn (*"what did not fit; fix it and call again"*) so the agent self-corrects immediately.
   - **t3code:** `apps/server/src/mcp/toolkits/thread/tools.ts` (`t3_submit_output`).

5. **Bring `main` up to date from GitHub before baselines and releases — safely around `.relay/`** (Effort: M)
   - **What you get:** Slices build on current code and releases stop failing on rejected pushes when commits landed on GitHub outside Relay.
   - **What changes:** Quietly fetch `origin` (no credential prompts) hourly, before test baselines, and before tagging a release. **Relay-specific caveat:** `Worktrees.keepRelay` makes local `.relay/` commits on the checked-out branch, so a naive `git pull --ff-only` will fail whenever GitHub also moved ahead. Fast-forward when clean, rebase local `.relay/`-only commits onto `origin/<branch>` when safe, and hold with a clear note if code commits diverged or history was rewritten.
   - **t3code:** `VcsStatusBroadcaster.ts` (`maybeAutoPull`).

6. **Pull-request mode watches failing checks and conflicts** (Effort: S–M)
   - **What you get:** For projects with `relay.merge.pullRequests` enabled, open PRs with failing CI checks or merge conflicts go back to the builder (up to 3 tries) instead of sitting at *"Pull request open"* forever.
   - **t3code:** `pullRequestWatch.ts`, `PullRequestWatchReactor.ts`.

7. **Start a brand-new project from Add project** (Effort: M · **mock-up first**)
   - **What you get:** *"A new project"* takes a name and one sentence, creates the folder, `git init`, `README.md` and initial commit, then opens *"Plan with Lead"* (never touching existing uncommitted folders).
   - **t3code:** `ManagedProjectFolders.ts`.

8. **Recorded ACP provider replay fixtures & live prompt/tool evals** (Effort: M)
   - **What you get:** Catch Claude Code / Antigravity protocol quirks and Lead tool-selection regressions without burning live subscription quota in CI.
   - **What changes:** Add a replay recorder/runner for real ACP sessions alongside the fake runner, plus a lightweight `evals/` suite that imports live `orchestration/tools.ts` and role prompts to grade real failure cases offline.
   - **t3code:** `packages/provider-testing`, `evals/README.md`, `docs/internals/15_testing.md` (`scenarios:prove`).

---

## 4. Performance

1. **SQLite power-cut durability & WAL size cap** (Effort: S)
   - **What changes:** Add `PRAGMA checkpoint_fullfsync = ON` (required on macOS APFS when `synchronous = NORMAL` in WAL mode so checkpoints issue `F_FULLFSYNC`) and `PRAGMA journal_size_limit = 67108864` in `src/runtime/store/StoreCore.ts`.
   - **t3code:** `apps/server/src/persistence/Sqlite.ts`.

2. **Indexed catch-up on long chats** (Effort: S)
   - **What changes:** New migration adding `CREATE INDEX items_updated ON items (session_id, updated_at, ordinal)` for `JournalStore.listItemsSince`, plus a budget test asserting catch-up query cost does not scale with total chat length.
   - **t3code:** `docs/internals/16_performance-regressions.md`, `TransferBudgetReport.integration.ts`.

3. **Bounded chat window & O(1) stream frame work** (Effort: S, then M)
   - **What changes:** Step 1 (S): sort transcript exchanges once rather than re-sorting on every streamed chunk. Step 2 (M): open huge chats on the newest ~150 exchanges and page older history on demand (allowing gaps when jumping far back via search).
   - **t3code:** `threadHistoryMerge.ts`.

4. **Instant tab flips via warm chat retention — with V8 closure-scope check** (Effort: S)
   - **What changes:** Retain the last 4–5 visited chats in renderer memory and catch up via `afterUpdatedAt` on return; keep cold opens anchored at the newest message (preserving scroll only across in-session tab switches). **Prerequisite from t3code:** audit `ChatView.tsx` and `Composer.tsx` for mixed-lifetime `useCallback` closures so V8's shared render context does not pin old multi-MB transcripts in heap.
   - **t3code:** `threadRetention.ts`, `docs/internals/10_web-ui.md` (*"Handlers in large components"*).

5. **Faster cold launch by caching login-shell environment** (Effort: S)
   - **What changes:** Cache the resolved shell environment on disk and refresh asynchronously after launch (~0.75 s faster from Dock). **Must copy t3code's hygiene (`apps/server/src/os-jank.ts`):** cache only `PATH`, `__MISE_DIFF`, `JAVA_HOME`, and strip stale `FNM_MULTISHELL_PATH` entries (never caching API keys or tokens, and preventing `mise` infinite shim loops).
   - **t3code:** `DesktopShellEnvironment.ts`, `apps/server/src/os-jank.ts`.

6. **Non-blocking `#` file search and async git bookkeeping** (Effort: S–M)
   - **What changes:** Keep workspace file indexing and record-saving off the engine's main turn loop, guarded by an event-loop stall test.
   - **t3code:** `WorkspaceSearchIndex.ts`, `NonBlockingSpawner.ts`.

7. **Zero-repaint working indicator** (Effort: S)
   - **What changes:** Drive spinning/working indicators on the compositor only (no continuous main-thread repaints during multi-hour builds), verified with before/after CPU measurements.
   - **t3code:** `AGENTS.md` (*"No continuously repainting animations"*).

8. **Warm-cache handover window (`<5 min` idle)** (Effort: S)
   - **What changes:** Relay already runs automatic 80% *Start fresh* right after a reply ends while the prompt cache is warm. When closing or compacting high-memory chats on idle, generate handover notes before Anthropic's 5-minute prompt cache TTL expires rather than at the 30-minute idle mark, cutting handover token allowance cost by ~10×.
   - **t3code:** `orchestration-v2/IdleCompaction*.ts`.

9. **Deterministic count gates in `morning` & real-window render probes** (Effort: S, then M)
   - **What changes:** Gate CI/release checks on deterministic counts (view rebuilds, SQL queries, React component renders per streamed reply, leftover processes) using alternating A/B runs rather than noisy wall-clock thresholds.
   - **t3code:** `docs/internals/16_performance-regressions.md`, `scripts/metrics/web/client-metrics.ts`.

---

## 5. Features

1. **Keep the Mac awake while agents work** (Effort: S)
   - Tie `caffeinate -i -w <mainPid>` to Relay's main process whenever any project is at work (build, test, check, merge, active turn), with a 60 s release grace so back-to-back steps never drop the assertion. Closing the lid still sleeps by default.
   - **t3code:** `apps/server/src/background/KeepAwake.ts`.

2. **Disk-space & host-pressure circuit breaker** (Effort: S–M)
   - Check available disk space (and severe memory swap pressure) before creating slice worktrees, Docker runs, or store backups. Pause new slice starts and surface one clear *Needs you* card (*"Mac is nearly out of disk space · 3.1 GB left"*) before builds corrupt at 3 AM.
   - **t3code:** `apps/server/src/resourceTelemetry/HostResources.ts`, `docs/user/background-service.md`.

3. **Byte budget test on role instructions and tool schemas** (Effort: S)
   - Track exact byte/token size of Lead's and workers' system instructions + MCP tool definitions in a test so prompt bloat cannot silently eat subscription allowance every turn.
   - **t3code:** `agentContextBudget.json`, `agent-context-budget.yml`.

4. **Pictures and files in answers to questions** (Effort: S–M)
   - Allow pasting or dropping screenshots/files directly into a question card's/drawer's own-answer box so *"what do you see?"* questions settle cleanly in one step.
   - **t3code:** `docs/user/question-attachments.md`.

5. **Token usage per slice** (Effort: S–M · **mock-up first**)
   - Record reported token and cache-read counts per slice and show one factual line (e.g. *"1.4M tokens · 78% from cache · builder 70%"*, or *"not reported"*), readable by Lead too—never guessing dollar cost or share of weekly subscription caps.
   - **t3code:** `apps/server/src/usage/*`.

---

## 6. Already better in Relay (do not regress)

- **One rule per fact & one status language:** Every status and *Needs you* count comes from one function (`src/shared/needs.ts`), enforced across UI and agent tools.
- **Full outcome pipeline:** Isolated APFS CoW build copies with warm spares (`0.08 s`), test baselines, risk-sized independent checks, post-merge verification, *Revert* as a new slice with data restore, self-maintaining Knowledge, and milestone releases.
- **Actionable failures:** Failures record what was tried and offer named outcome buttons (*Fix it with Lead*, *Try again*) rather than raw states and *Retry*.
- **Automatic cross-model & cross-tool usage-limit fallbacks:** Carries chats forward down the fallback list across Claude Code and Antigravity and resumes when limits reset.
- **Lead parity & read-only enforcement:** Lead can perform every screen action (`OWNER_ACTIONS` parity test), confirmations are durable cards, and read-only turns are verified on disk after every reply.
- **Per-project isolated engines & externalized step blobs:** One `utilityProcess` per project (`src/app/main/main.ts`), and tool outputs >4 KB already live outside SQLite rows (`Blobs.ts`).

---

## 7. Considered and rejected

- **Developer-cockpit surfaces:** Diff viewer, inline code review comments, built-in PTY terminal, in-app Chromium element inspector, rewind / *Edit from here*, custom keybinding JSON, multi-model prompt fan-out, and scheduled cron workflows—all built for someone reading code and driving threads manually.
- **Multi-select tick boxes on questions:** Complicates single-click question decks (`look-and-feel.md`) with an extra Submit state for something typing *"1 and 3"* already handles.
- **V8 `compileCache` before measuring:** Relay runs webpack-bundled `dist/` assets rather than thousands of unbundled ESM files; expected gain is tiny (~15 ms) relative to cache-invalidation risk across ad-hoc signed updates.
- **Reopening chats scrolled up on cold open:** Conflicts with Relay's one permanent Project chat, where opening at the latest state is almost always what the owner wants.
- **Deferred `tool_search` indirection for agents:** Hides what tools agents have and wastes an extra round-trip; trimming verbose tool descriptions + a byte budget test solves context size cleanly.
- **Silent automatic rollback after failed updates:** Would discard work without telling the owner; Relay snapshots first and offers an explicit button instead.
