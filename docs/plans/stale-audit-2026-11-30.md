# Stale-state audit of `feat/final` (a8e68a2)

This was read only. I changed no code and ran no tests. I opened the tiktok and wan-editor stores read-only, and removed the temporary worktree.

Four sub-auditors each took one area. I re-checked the main findings myself in the code (1, 2, 3, 5a and 7) and in the stores.

Line numbers refer to `feat/final`.

## What the real stores show now

- **Usage limits (both projects):**
  - `claude | Weekly limit (incl. extra usage) | 100 | rejected` was last updated about 8.5 hours ago. Its reset is about 4 days away, so expiry alone will not clear it. This is known item 3 and it is still there. A fix that only waits for the reset time is not enough.
  - In wan-editor, `Weekly · Fable 11%` (28 hours old) sits next to `Weekly Fable limit 100%` (current). That is two labels for one limit, and the old one is never removed.
- **wan-editor Run page:** `product_runs` says `failed`, "port 5174 is already in use by another program (com.docker.backend)", from 25 hours ago. The product is being served on 5174 right now by Docker. This is a live example of known item 6. Use it to check that fix.
- **wan-editor chat steps:** one `tool_call` item is still `running` inside a chat that is `stopped` (finding 15).
- **tiktok knowledge:** five deep-research topics are queued and deep research is limited to one a day, so some will show "waiting" for days (finding 13). Separately, a knowledge health flag says `current-state.md` points to `host.docker.internal`, "which no longer exists". That is a hostname, not a file, so the check itself is wrong. It is a false alarm rather than stale state.
- **Clean:**
  - No open questions or gates anywhere.
  - Each "working" chat matched a live `agy acp` process.
  - Both baselines are on main's current commit.
  - No releases are in `releasing`.
  - The tiktok slice with 36 `not-met` checks on merged work is real: you approved the outcome of R1 despite them. It is not stale.

## Findings, most serious first

**1. A slice that fixes a failing baseline waits for that same baseline for ever. CONFIRMED (code path traced).**
- **State:** the slice is held as `baseline`.
- **Where it is set:**
  - `pipeline.ts:1113-1124`: `recipeAtFault` is true whenever `!newCore.passing`.
  - `pipeline.ts:1428`: every merge failure that is not a clash is sent to `holdForBaseline`.
- **Missing release:** the hold is released only by a newer baseline that passes (`:512-524`). That can only happen after this slice merges. `NewCore.exempt` is read only in `holds:412`.
- **Scenario:**
  1. A test fails on main.
  2. You press "Ask Lead to fix it".
  3. The fix slice's first test run fails, or its merge is blocked once.
  4. It shows "Waiting for the baseline…" for good, and every other slice waits behind it.
- **Fix:** when the slice is exempt, skip the baseline route in `recipeAtFault` and at `:1428`. A test failure goes back to its builder, and a merge failure is retried or asked about.

**2. A failed baseline is not run again after the fix merges, or after main is fixed outside Relay. CONFIRMED (code path traced).**
- **Where it is set:** `NewCore.ts:664`. While it is failed, every build is held.
- **Missing refresh:**
  - `adoptMerge` only takes over a baseline that has `passed` (`:860`).
  - `due()` (`:445`) re-runs only on: `none`, a run cut short, changed `recipeInputs` (`recipe.ts:123-145`), or a day passing.
  - `recipeInputs` covers manifests, lockfiles and run.json. It does not cover source or test files.
  - The docs (around line 624) say the baseline "is run again" after the fix merges. No code does this.
- **Scenario:** a test-file fix merges, or is committed in a terminal. The project still says "Not ready" and the queue is held for up to 24 hours.
- **Fix:**
  - `due()` is also true when the state is not passing and main's head differs from `commit_sha`.
  - A merge whose own tests passed becomes the passing baseline, whatever the state before.

**3. Relay's own cards stay open after the slice is stopped, deleted or Relay restarts. CONFIRMED (code path traced).** Two auditors found this independently.
- **The card:** the `coreHold` question, asked at `pipeline.ts:1536-1557` ("Try again, or stop it?" / "Put it back to Planned / Build it again").
- **What closes it today:** only `closeQuestion` (`:476`), and only from `retry` and `putBack`.
- **Where it is missed:**
  - `stop_` (`pipeline.ts:392-402`) does not close it.
  - `withdrawSliceQuestions` (`Runtime.ts:3360`) and the start-up sweep `withdrawStaleQuestions` (`:3370`) only take `ownQuestion` items, and that filter excludes `coreHold` (`src/shared/questions.ts:11`). The sweep also skips slices that have no record.
  - `SliceRecords.forget` (`:126`), used to delete a slice or milestone, never ends its questions.
  - The same filter and `cancelOpenQuestions` (which skips `origin:'runtime'`) leave other Relay cards on a slice's chats open after a stop, merge or put-back: `consent`, `changeReview`, `workflow`, `ownerGo` and `upkeep`.
- **Scenario:** the slice is held for you and you press Stop on the Board.
  1. The card falls out of its slice and becomes a "Chat" card in Needs you.
  2. It is counted in the Dock.
  3. "Try again" does nothing, because `retry` sees it as stopped.
- **Fix:** one "the slice's questions end" path that closes every open card on the slice's chats, of any kind or origin. Call it from `stop_`, `forget`, merge, put-back and the start sweep, including slices with no record.

**4. A full usage reading never removes limits it no longer mentions. CONFIRMED (code path and store).** This is the general case behind known item 3.
- **Where it is set:** `UsageService.note` (`UsageService.ts:88-99`) only inserts or updates. Nothing deletes a row.
- **Why rows linger:** labels that only arrive as events, such as "Extra usage" and "Weekly limit (incl. extra usage)" (`claudeUsage.ts:52-59`), are never written by `/usage`. So they stay "rejected" until their reset, which can be days away (seen in both stores now). They feed `limitStanding` and `blockingLimit` (`ModelRouting.ts:32`).
- **Misleading age:** `SubsDrawer.tsx:64` shows "Read X ago" from the newest row, which hides the old ones.
- **Fix:**
  - A full reading of a tool replaces all of that tool's rows. Only event rows a few minutes old with a reset still ahead are kept.
  - Show the oldest row's age.

**5. Restart leaves transient states that never finish. CONFIRMED (code paths traced).**
- **(a) Releases:** `releases.state='releasing'` is set at `Releases.ts:250` and nothing resets it at start. After a restart, `release()` refuses (`:240`), `sync` skips the row (`:194`), and `needs.ts:83` shows "Releasing" for good, with no button.
- **(b) Usage-limit carry-on:** `Runtime.limitsSeen` (`:423`) is kept only in memory. If Relay restarts while a limit is in force, a chat stopped by that limit is never carried on: after the reset, `resetsAt` is null and the map is empty, so the wait is `?? Infinity` (`:3149-3150`, `usage/stopped.ts:31`). The slice stays held for usage.
- **(c) Consent and workflow cards:** `checks.cancelWaiting()` and `workflows.cancelWaiting()` (`Runtime.ts:3664`) refuse the waiters in memory but leave their cards open in the chat. After a restart, answering a card does nothing, and it still counts in Needs you.
- **(d) Run page refresh note:** `refreshed:<project>` (`ProductRuns.ts:307`, written by `ProductRefresh.ts`).
  - If Relay quits mid-refresh, the note keeps `at:null`, which counts as current for ever (`:411`), so "Refreshing it after X merged…" shows on every later run.
  - `looking:true` loses its diagnosis on restart, so the "Reading what it printed…" spinner never stops and hides the box's buttons (`Product.tsx:381,400`).
  - A run started outside Relay has `startedAt:0`, so any old refresh failure is shown on it.
- **Fix:**
  - At engine start, turn every in-between state into a final one with a reason: `releasing`→`failed`, `refreshing`→cut short, `looking`→false, open cards whose waiter is gone→cancelled.
  - Keep the reset time for a limit stop in the store.
  - Compare the refresh with `beganAt`, and never attach one to an outside run.

**6. A ready or failed release outlives a new slice in its milestone, and Release still goes ahead. CONFIRMED (code path traced).**
- **Where it is set:** `Releases.sync` (`:171-215`).
- **Missing refresh:**
  - `sync` runs only on a `slices` table event or at start. Saving a slice to the plan emits no such event.
  - When a milestone is incomplete it only deletes `ready` rows, never `failed`.
  - It returns early when there is no release recipe.
  - `release()` (`:236`) does not check that every slice is merged.
  - `releaseWaits` (`needs.ts:138`) ignores whether the milestone is complete, while `milestoneStanding` (`needs.ts:76`) does not, so Needs you and the milestone page disagree.
- **Scenario:** Lead adds slice 05 to milestone M2, which is ready. "Ready to release" stays, and `release_go` tags a release without 05.
- **Fix:** decide whether a release waits from the milestone's completeness on read, and re-check it inside `release()`. Run `sync` on plan changes too, and drop both `failed` and `ready` rows when the milestone is incomplete.

**7. The "What Relay did" note loses its button within 30 seconds of a project being added. CONFIRMED (code path traced).**
- **Where it is set:** `adding.ts:173` posts `ADDED_NOTE` as open.
- **What closes it wrongly:** `syncNotes` (`screenRequests.ts:263-265`, every 30 seconds) marks as `gone` every open note not in `suggested()`, and `suggested()` never includes `ADDED_NOTE`. `DidNote` shows the button only while the note is open (`Exchange.tsx:125`).
- **Fix:** each note has an owner, and only that owner may settle it. `syncNotes` touches only its own notes.

**8. Chats that are already open keep the old agent settings. CONFIRMED (code paths traced).**
- **(a) Access level:**
  - `live.access` and `live.readOnly` are set once in `applySettings`, when the chat starts (`SessionManager.ts:668-669`).
  - Relay's own tools read the access level live (`Runtime.ts:1075`).
  - The after-reply check (`SessionManager.ts:1510-1527`) and the permission decision (`:2146`) use the copy from the chat's start.
  - Scenario: Reviewer is switched to Read only while a Reviewer chat is open. Its edits are still allowed, and the after-reply check does not flag them.
- **(b) Route:** `runner.route` is fixed when the chat is created (`:354`) and is never re-routed. An undefined route model overrides the agent's model (`:657-661`). A chat routed to Antigravity when Claude was at 96% stays on Antigravity for good.
- **(c) Instructions:** the preamble (instructions, house rules, knowledge index) is sent only when `!opened.resumed` (`:516`). A chat that resumes never gets edited instructions.
- **Fix:**
  - Work out access, and the permission mode, at the start of every turn.
  - Re-route on each fresh start unless you chose the route.
  - Store a hash of the preamble each chat was given, and send an "instructions changed" block when it differs.

**9. Two engine settings are read only when a project's engine starts. CONFIRMED (code path traced).**
- **The settings:** `permissions` (`runtimeDeps.ts:295`; also used by `Consents`, `Runtime.ts:604`) and `chatsDoneAfterMs` (`runtimeDeps.ts:185`) are passed in as values when the engine starts.
- **Effect:** the settings file is watched and reloaded, but open projects do not pick up these two changes until they are restarted.
- **Fix:** pass them as functions, as `releaseByItself` already is.

**10. Answered Needs-you cards stay hidden when the same need comes back. CONFIRMED (code path traced).**
- **Where it is set:** `sent` in `Home.tsx:160-180` is keyed by the need's key (`slice:<path>`, `need:<chat>:questions`, `need:<chat>:failed`). It is pruned only on the next send.
- **Scenario:** the same slice asks a new question later. The card is hidden, but the heading, the rail and the Dock all count it.
- **Fix:** key by question id, and prune whenever `actions` no longer has the entry.

**11. The Dock and menu-bar count keeps a removed or dead project's needs. CONFIRMED (code path traced).**
- **Where:** `main.ts:142-147`. `takeOut` (`:275-311`) and engine death (`:349-355`) never recount.
- **Fix:** one `recountNeeds()` that runs whenever the set of engines changes, and counts only engines that are up.

**12. A view whose rebuild fails keeps serving its old value. CONFIRMED (code path); PLAUSIBLE that it happens.**
- **Where:** `ViewHub.ts:182-190,217-233`. `tryAgain` gives up when the view already has a value, and leaves it marked fresh.
- **Effect:** a withdrawn question can stay in Needs you and the Dock until some unrelated change.
- **Fix:** a failed rebuild marks the view stale and always retries while it is watched.

**13. Knowledge "Waiting for deep research" is never re-checked against its cause. CONFIRMED (code path and store).**
- **Where it is set:** `want()` (`plan/knowledge.ts:51-61`).
- **What removes an entry:** only a deleted topic or a run starting.
- **Missing clear:** a quick check that ends `updated`/`still_true`, a hand edit or verify, and the daily `check()` never remove an entry that no longer has a plan.
- **Settings gap:** with `deepPerDay=0`, entries wait for ever.
- **Health flags:** these refresh only daily (`:155`), so a flag such as "file is gone" stays up to a day after the file is restored.
- **Store:** tiktok has five deep items queued with one run a day.
- **Fix:**
  - Rebuild each waiting entry from `planFor` on every check and after each upkeep.
  - Say "Deep research is off" when the limit is 0.
  - Re-check a topic's health from the folder watch (`touched`).

**14. A put-back slice keeps `state='stopped'` in its record. CONFIRMED that the two readings disagree; PLAUSIBLE that a reader acts on it wrongly.**
- **Where it is set:** `SliceRecords.putBack` (`:155-166`) writes `run_id=NULL, state='stopped'`.
- **The two readings:**
  - `list()` hides the record, so the screens show the slice as Planned.
  - Every `get()` reader sees "stopped": `PlanService` (around `:934`, `:1044`, `:1709`), `Runtime.sliceState` (`:1051`) and `activity.ts:68`.
- **Fix:** write `planned`, or have `get()` return nothing when `run_id` is null.

**15. Steps of a cut-off turn keep spinning. CONFIRMED (code and store: one in wan-editor).**
- **State:** `tool_call` items stay `running` or `pending` when a turn ends stopped, failed or interrupted. `Timeline.ts:178-208` writes only what the AI tool sends, and `JournalStore.recover` (`:505`) fixes turns and chats but not their steps.
- **Where it shows:** the old `Steps` view (`Items.tsx:131`) shows "now: …" for ever. The main chat is safe because it goes by the turn's state.
- **Fix:** when a turn ends any other way than normally, finish its open steps as stopped.

**16. Smaller ones. Mostly PLAUSIBLE; the 3-minute Health delay, the "Done" milestone link and the stale-evidence stamp are CONFIRMED in the code.**
- **Time-based dashboard:** "Your turn" depends on `nowMs` (`dashboard.ts:301`), but the view has no timed refresh. A quiet chat stays under "Your turn" past `chatsDoneAfterMs`. Fix: a slow `refreshMs`.
- **Milestone link under a reply:** it says "Done" by counting merged slices itself (`webview/app/shell/model.ts:626`), not from `milestoneStanding`. That breaks one rule per fact.
- **Test command edits:** an edit to `check-command` in rules.md is used up to an hour late (`NewCore.testCommand` reads `recipe_json`). Fix: check `recipeInputs` in `holds()`.
- **Reopened pull requests:** a pull request reopened on GitHub is never seen again (`PullRequests.ts:164` only checks open ones).
- **Health and Git timing:**
  - Health findings can be up to 3 minutes old (`plan/health.ts:11`).
  - The Git view does not listen to `runs`, and its watch covers only HEAD, refs and stash. A project whose `.git` is a file, or that got `git init` later, has only the 30-second backstop.
- **Notifications:** macOS notifications are never withdrawn when their need goes (`main.ts:663-686`).
- **Deck answers in the drawer:** `KEPT` (`Deck.tsx`) is keyed by the deck's first question id. Answers are lost or misplaced when the deck changes.
- **Old-loop `relay.plan.finished`:** it is matched by the slice's file name and not cleared when a slice is deleted (`PlanService.ts:475`). It is still in the wan-editor store, 27 hours old, on a new-core project.
- **Release notes:** they keep a slice deleted after the release was prepared.
- **Evidence after a rebuild:** `attach` (`SliceRecords.ts:403`) does not clear `stamp`, so the old build's evidence reads as current until the first check of the new build.
- **Line notes:** the `drafts` map in `Slices.tsx:1391` is keyed by the slice's file name, not by build, so notes survive a rebuild onto different code.
- **Subscriptions host memory:** `failed` and `notes` in `plan/subscriptions.ts:16-19` are never cleared. An old failure says the tool "is not starting at all", and an undo note can roll back to an out-of-date version.
- **Antigravity setting:** `antigravityToolPermission` is read only when a chat starts.
- **Possible baseline loop:** when the test command "could not start" in a slice's copy (`pipeline.ts:1080`), the slice is held, the baseline passes, the slice is released, and the cycle repeats with no limit. It needs a counter, as usage holds have.

## The few mechanisms behind all of these

1. **One end path per subject.** Every card, note and hold about a slice, chat or release is closed through one function keyed by that subject, whatever its kind or origin. It is called on merge, stop, put-back, delete and at start. (Covers 3, 5c, 7 and 10.)
2. **Nothing in between survives a restart.** Every in-between state (`releasing`, `refreshing`, `looking`, waiting for consent, waiting on a limit) either keeps in the store everything needed to finish it, or is turned into a final state with a reason at start. A stored state never depends on a map that lives only in memory. (Covers 5 and 15.)
3. **A reading replaces; it does not merge.** A full reading of a source replaces every row from that source, and the screen shows the age of the oldest row. (Covers 4 and the Subscriptions host memory.)
4. **Derive on read, or tie to the cause.** States that sum up other facts are computed on read: release waits, knowledge waiting, a slice's record state, a milestone's word. Where one must be stored, it records its cause (the commit, the inputs, the start time) and is re-checked when that cause changes. (Covers 1, 2, 6, 13, 14 and the "Done" link.)
5. **Settings are read live.** No engine or chat keeps its own copy of a setting, access level, route or preamble. They are read at each turn or call, or kept with a hash and compared. (Covers 8 and 9.)
6. **Screen state is keyed by the thing itself and pruned.** Screen-side state is keyed by the id of the thing (question id, run id), not a key that comes back. It is dropped as soon as the source list no longer has it. (Covers 10, the Dock count, the deck answers and the line notes.)
7. **Views never serve a failed value, and time-based views refresh.** A failed rebuild marks the view stale and retries. A view that depends on time declares when it must next rebuild. (Covers 12 and the time-based dashboard.)

## Rules to add to `docs/how-relay-works.md`

- **Every shown state has a clearer.** For every state that is shown or acted on, the "one rule for each fact" table names what clears it. It also names which of these were checked: merge, stop, put-back, delete, restart, change outside Relay, a newer reading, time passing, the owner acting elsewhere, another agent acting.
- **One close path for cards.** Every owner-facing card about a slice or chat is closed by `endSubject(subject)`. No filter by kind or origin.
- **Restart rule.** At engine start, every in-between state is finished or turned into a final state with a reason. Nothing the store shows may depend on memory.
- **Readings rule.** A full reading replaces that source's rows. A limit with no fresh reading is shown with its age, and is never "used up" beyond its reset.
- **Stored derivations name their cause.** A stored summary records its cause (commit, inputs, start time) and is recomputed when the cause changes. Anything cheap to compute is derived on read.
- **Settings rule.** Settings, access, model, route and instructions are read when used. The engine is never handed a copied value.
- **Screen rule.** Screen-side state is keyed by the instance id and pruned when its source no longer lists it.
- **Views rule.** A failed rebuild is never served as current, and a view that depends on time declares its next refresh.

## Areas checked and found sound

- **Needs counts:** `needsOf`, `asksOfSlices`, `needsCount` and `needKinds` are pure functions of the views. `watchNeeds` posting only on change is enough.
- **Chat transcript and reply links:** the transcript merge re-reads on any mismatch. Links under replies (`linkOf`) are recomputed from the live plan.
- **Memory meter and readiness line:** the memory meter is reset on a fresh start. The readiness line is derived from the baseline, and baseline notes are keyed by a hash of the reason.
- **New-core slice display:** the slice chip, steps, "Now:" line and timeline are derived from the event list. The record's state is synced after every event.
- **Old-loop tools on new-core projects:** they are re-checked when called (`tools.ts:688`).
- **Agent text:** `roadmap_status`, `<project-state>` and `roadmap_item` are built fresh from `PlanService.get()`. Nothing is cached.
- **Pipeline memory and build queue:**
  - The pipeline's in-memory maps are rebuilt by poking every slice at start and every minute.
  - The build queue drops slices that are gone or settled.
  - Board drags are released when the card arrives, the move fails, or after 60 seconds.
- **Checks on a rebuild:** they are cleared in `attach`. Rulings are filtered by the plan's hash and the code stamp.
- **Baselines:**
  - A cut-short run is run again.
  - An old-commit baseline is re-run before a failure is blamed on it.
  - A merge's tests are adopted only from `passed`.
  - Both stores are on main's current commit.
- **Product runs and processes:**
  - A start or stop left half-done by a quit is shown as failed or stopped.
  - `lookAgainAll` runs at start.
  - Backup guards are released.
  - `ProcessRegistry.reconcile` closes dead processes by pid and start time.
- **Holds:** `retrying` holds are released by `poke`, and usage holds have a safety net.
- **Pull requests:** a merged pull request is brought in by `landOrPutUp`.
- **Chats after a restart:** `JournalStore.recover` marks working chats interrupted. In the stores, every "working" chat has a live process.
- **Chat runner:** `runnerExited` cancels the chat's questions, and the adapter cancels pending permission requests at the end of each turn.
- **Usage expiry and caches:**
  - `UsageService.list()`, `blockingLimit` and `limitStanding` respect reset times, and the drawer's clock flips the status when a reset passes.
  - The agent-config cache is dropped on file or settings change (2-second maximum age).
  - Models are read again when they are shown and the last reading is over 15 minutes old.
- **Merged slices with `not-met` checks (tiktok):** these follow your own approval of the outcome, so they are not stale.

## Not covered

- `Milestones.ts` and `ReviewLoop.ts` were only looked at briefly.
- Whether `changes.snapshot` throwing inside `runQueue` (`SessionManager.ts:1466`) can leave a chat stuck as working.
- `src/host/chatPanels.ts`, which is VS Code only.