---
title: Acceptance Verifier Engine
milestone: v0.6
slice: 04
lanes:
  [
    src/workflows/**,
    src/team/Handoffs.ts,
    src/trace/Trace.ts,
    resources/handoff-mcp.js,
    src/test/**,
    .vscode-test.mjs,
  ]
agreed-hash: 4620c#7f9292e6
---

# Acceptance Verifier Engine

## Summary

The engine that checks a slice's acceptance items, built like the review loop and spec sign-off beside it: `runAcceptanceVerification` in the new `src/workflows/AcceptanceVerify.ts`. Nothing calls it yet (slice 05 does). It never throws and stops when the turn is cancelled.

1. The spec is read with `readSliceSpec` (slice 03), so only from inside the project's `.relay/`. A spec with no acceptance items ends here.
2. The project check. The run's last `check` item on the ledger is used when it is newer than the last `diff` item. Otherwise the engine runs the check itself: the command comes from `resolveProjectCheck` (the project's rules or manifests), never from an agent or the spec, runs through `runProjectCheck`, and is recorded as a `check` item. In a chat that is not on Auto-approve the user is asked first, as the review loop asks (`confirmShellCheck`).
3. A check that failed, was refused or does not exist ends here: every item is `unknown` with `check-not-passed`, and no model turn is spent.
4. One verifier turn. The verifier is a read-only agent (`Reviewer` unless the caller names another); an agent that is not read-only is refused and nothing is verified. Its route is planned on a model family other than the builder's, the way the review loop plans a required reviewer. It gets a session of its own and a prompt holding the spec path, the numbered items, the run's changed files and the check outcome, with the instruction to judge each item from the code and tests, not from the builder's report.
5. The answer. `submit_result` gains an optional `acceptance` list (`item`, `met`, `evidence`), in the tool's schema in `resources/handoff-mcp.js` and validated in `submitResult` (`src/team/Handoffs.ts`): at most 100 entries, whole item numbers, at most five short evidence strings each. It is kept as a ledger item of the new kind `acceptance`, with no verdict, so it is never counted as a critic's review. A verifier that answers in text is read with `parseAcceptanceClaims`.
6. The cross-check: `checkAcceptance` (slice 03), with `pathExists` true only for a path that resolves, links followed, to a file inside the working folder.

The turn is journalled as kind `verify` (added to `TurnTrace` in `src/trace/Trace.ts`), and the result as one `verify.result` event holding the spec path, the met and total counts, the check outcome and the time taken.

`mark_verified` is the knowledge tool and is not touched. Evidence paths are written by a model and the engine runs a shell check on its own: Security reviews this slice.

Deliberately left out: calling the engine at the end of a turn and the receipt (slice 05); runs across repositories (slice 08); sending unmet items back to the builder (the result is reported, and the user or Lead decides); writing to a spec or a roadmap.

## Acceptance

- [ ] `src/test/acceptanceVerify.test.ts` (new, added to the `unit` list in `.vscode-test.mjs`) runs the engine with stubbed sessions and turns, as `src/test/reviewLoop.test.ts` does, on a spec and a git repository it builds in a temporary folder.
- [ ] A verifier that claims every item met with paths that exist gives all items `met`; one that claims an item met with `../outside.txt`, or with a link inside the folder pointing out of it, gives `evidence-outside` for that item.
- [ ] When the ledger's last check is newer than its last diff, no check is run. Otherwise the resolved command runs once and a `check` item is added. When the user refuses the check, or it fails, no verifier turn starts (the stub counts zero turns).
- [ ] The check command is never taken from the spec, the verifier's answer or any tool argument: a spec that names a command in its text still runs only the project's own.
- [ ] A verifier agent that is not read-only is refused with a reason and no turn; a spec path outside `.relay/`, or one that goes through a symbolic link, is refused before anything is read.
- [ ] `submit_result` with `acceptance` is tested by running it: `resources/handoff-mcp.js` is started over stdio as in `src/test/handoffWait.test.ts`, the call is made, and the hub's ledger holds one item of kind `acceptance` with the validated claims and no verdict. Entries with a wrong type are dropped.
- [ ] An `acceptance` item on the ledger does not change the verdict `receiptInputFrom` works out.
- [ ] The journal gets a `verify` turn and one `verify.result` event; a marker placed in an acceptance item's text appears in no event.
- [ ] A cancelled token ends the engine with nothing recorded as met.
- [ ] `npm test` and `npm run test:e2e` pass.
