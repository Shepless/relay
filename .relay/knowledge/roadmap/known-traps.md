# Known traps

Read 2026-11-18 (working tree on `fa5add6`). Each item was read in the code; where the effect was not seen in a running window it says "inferred". Read the code at the reference before changing anything near it.

## Status surprises

- **A later turn can take `verified` away.** Only the newest receipt of a slice counts (`src/roadmap/Roadmap.ts:314`), and every turn in a bound chat that changes files or leaves ledger items writes a new one (`src/chat/RelayChatSessions.ts:951`). A small follow-up turn without a check and review gives `unreviewed`, and an unticked slice falls back to `agreed`, `drifted` or `draft`. Inferred.
- **`fast` thoroughness never reaches `verified`.** The review loop's fast path approves after a passing check without writing a review item (`src/workflows/ReviewLoop.ts:523`), so the receipt's verdict is `unreviewed` (`src/roadmap/Receipts.ts:81`) and `receiptVerified` is false. The verdict `clean` ("nothing needed review", `src/roadmap/Roadmap.ts:303`) is parsed and accepted, but nothing in `src/` writes it. Uncertain whether `clean` was meant for this case; ask before relying on either reading.
- **`building` outranks a tick.** It is the first rule (`src/roadmap/Roadmap.ts:317`). A chat counts as running while `pendingPrompt` is set (`src/chat/RelayChatSessions.ts:1254`), which is cleared only when the turn ends (`:1099`) or fails to start (`:836`). A turn cut off by a window reload leaves it set, so the slice stays `building` until that chat finishes a turn. Archived chats are not left out. Inferred.
- **A binding that misses is silent.** One slot, 120 seconds, a chat with no turns, and the first prompt must contain the spec path (`src/chat/RelayChatSessions.ts:742`). Starting two slices quickly overwrites the first slot. A chat that did not bind runs normally: no `building`, no receipt, no warning.
- **Shipped from a receipt needs commits.** Without a commit made during the run, `head-sha` equals `base-sha` and only the user's tick ships the slice (`src/roadmap/Roadmap.ts:318`). The team commits only when asked, so this is the usual case.
- **Dependencies stop at the milestone.** A `depends:` on a slice of another milestone is "not a slice of this milestone" and blocks the slice for good (`src/roadmap/Roadmap.ts:341`). File names are matched without folders, so two specs with the same file name in one milestone are confused (`:337`); the `building` match by file name does the same across milestones (`:316`).
- **Declared status is a fallback only.** With slices present, `status: shipped` in the project roadmap is overridden as soon as any slice is building, verified or shipped but not all are (`src/roadmap/Roadmap.ts:348`).

## Parsing

- **A summary bullet can be eaten as metadata.** In the project roadmap, a first bullet such as `- swarms: across repositories` matches `key: value` and lands in `meta` instead of the summary; and `- status:` written after a summary bullet is summary text, not the status (`src/roadmap/Roadmap.ts:115`). Start summary bullets with a capital letter or a word without a colon.
- **No commas, `|` or parentheses in a lane.** The slice line splits on them (`src/roadmap/Roadmap.ts:151`-`:157`), and `lanes: [a, b]` in a spec splits on commas (`src/team/AgentDefinitions.ts:104`), so a brace glob such as `src/{a,b}/**` breaks into two lanes.
- **Lanes on the slice line replace the spec's `lanes`**, they are not merged (`src/roadmap/RoadmapCommands.ts:98`, `src/roadmap/BoardModel.ts:79`).
- **A trailing `(...)` without `depends:` or `lanes:` is part of the title** (`src/roadmap/Roadmap.ts:152`).
- **`planned-slices: 0` shows no delta** (truthiness at `src/roadmap/Roadmap.ts:170`).
- **`rollUpMilestone` adds to the `errors` of the roadmap it is given** (`src/roadmap/Roadmap.ts:333`): rolling the same parsed object up twice doubles them.
- **`sub-roadmap` is relative to the workspace root.** A path written relative to `.relay/` is "not found".

## The hash

- **`agreed-hash` depends on a logging helper.** `specBodyHash` calls `fingerprint()` in `src/utils/Logger.ts:67`. Changing that helper's output, or the normalisation at `src/roadmap/Roadmap.ts:207`, turns every agreed spec in every user's project into `drifted`.
- **Any body edit drifts**, a typo fix included; ticks and front matter do not. Tick normalisation applies to every checklist line in the body, not only under Acceptance.

## Paths and safety

- **Two guards are weaker than the read guard.** `relay.roadmap.tickSlice` checks only that the resolved path starts with `<root>/.relay/` and is named `roadmap.md` (`src/roadmap/RoadmapCommands.ts:148`), then writes with a plain `writeFileSync` (`src/roadmap/Roadmap.ts:431`); `boardPathInRelay` is the same prefix check (`src/roadmap/BoardModel.ts:131`). Neither rejects symbolic links as `outsideRelayReason` does. The tick changes one character on a matching line and the board only opens files, so the reach is small, but a change here should go to Security. Not exploited or tested; flagged from reading.
- **Receipts are written under the chat's working folder** (`chat.sessionCwd`, else the first workspace folder, `src/chat/RelayChatSessions.ts:846`), while the board reads receipts of the first workspace folder (`src/roadmap/RoadmapCommands.ts:23`). When they differ, the receipt is not seen by the board. Inferred.
- **`listRunReceipts` is not behind the read guard**: it reads every `.md` in `.relay/reports/` (`src/roadmap/Receipts.ts:190`).

## Cost on the extension host

- Loading is synchronous file I/O: all roadmaps, all specs, and every report in `.relay/reports/` whether a receipt or not. It runs on each board redraw, each Dashboard draw (`src/roadmap/RoadmapBoard.ts:202`) and each `roadmap_status` call.
- `gitIsAncestorOfMain` runs `git merge-base` with `execFileSync`, up to 2 s for `main` and again for `master` per commit (`src/roadmap/Roadmap.ts:444`). Its cache lives for one load only, because `workspaceRoadmap` makes a new one each time (`src/roadmap/RoadmapCommands.ts:30`). It is reached only for unticked slices whose latest receipt is verified with commits.

## The page and its bundle

- **`FlowGraph.ts` and `BoardModel.ts` are compiled twice**: by the extension build and into the browser bundle (`webview/plan/PlanFlow.tsx:13`). They must stay free of `vscode` and of Node-only modules at run time. `BoardModel.ts` imports `node:path`, which is safe only while the page imports its types alone.
- **`resources/roadmap/flow.bundle.js` is a build output**, git-ignored (`.gitignore:11`) and made by `npm run compile`. A fresh checkout has no Plan page until it is compiled. `webview/**` is left out of the `.vsix` (`.vscodeignore:21`).
- **`resources/roadmap/xyflow.css` is a hand copy** of `@xyflow/react/dist/style.css` (`src/roadmap/RoadmapBoard.ts:50`). No script copies it: after upgrading `@xyflow/react`, copy it again.
- **`webview/` is not linted.** `npm run lint` covers `src` only; the page is type-checked by its own `webview/tsconfig.json` during webpack.
- **The page's CSP allows inline styles** (`inlineStyles: true`, `src/roadmap/RoadmapBoard.ts:68`) because React Flow positions nodes with `style=`. Scripts stay nonce-only; keep it that way (no eval source maps, no style-loader, `webpack.config.js:37`).
- **Set the page's HTML after the message listener** (`src/roadmap/RoadmapBoard.ts:136`), or the page's first `ready` can be missed and the board stays empty.
- Flow nodes must list a container before its children (`src/roadmap/FlowGraph.ts:135`), and node data must have no undefined fields because it crosses as JSON (`:80`).

## Three places, again

`resources/workflows/plan-milestone.md` is the product's workflow; `.relay/workflows/plan-milestone.md`, `.relay/roadmap.md` and `.relay/milestones/` are how this team plans Relay. Tests must build their own roadmap in a temporary folder, never read the repo's.
