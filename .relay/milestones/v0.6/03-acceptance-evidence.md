---
title: Acceptance Evidence in Receipts and Derived Status
milestone: v0.6
slice: 03
lanes:
  [
    src/roadmap/**,
    eslint.config.mjs,
    src/test/verification.test.ts,
    src/test/roadmap.test.ts,
    .vscode-test.mjs,
  ]
agreed-hash: 4803c#ba4fcf80
---

# Acceptance Evidence in Receipts and Derived Status

## Summary

The pure core of verification, with no agent and nothing run: how a claim about an acceptance item is checked, how the result is kept in a run receipt, and how a slice's status is derived from it.

New `src/roadmap/Verification.ts` (no `vscode`, no network, no file access):

- `acceptanceItems(spec)`: each item of the spec's `## Acceptance` list with its number (position, from 1) and the fingerprint of its text.
- `parseAcceptanceClaims(text)`: a verifier's claims from reply lines of the form `ACCEPTANCE <n>: MET | NOT MET | UNKNOWN (evidence: path, path)`, for a verifier that did not use the tool of slice 04.
- `checkAcceptance({ items, claims, checkPassed, pathExists })`: per item `met`, `not-met` or `unknown`, with one reason from a fixed list (`no-claim`, `claimed-not-met`, `no-evidence`, `evidence-missing`, `evidence-outside`, `check-not-passed`). The engine has the last word: an item is `met` only when the project check passed, the claim says met, it names at least one evidence path, and every path is relative with `/`, has no `..` or empty segment, is at most 200 characters, and exists according to the caller's `pathExists`. At most five paths per item are kept.

`src/roadmap/Receipts.ts` records the result. The front matter gains `acceptance-met`, `acceptance-total` and `acceptance-spec` (the spec's body hash when it was verified); the body gains an Acceptance table of item number, item hash, status, reason, evidence paths and the verifier's agent name. Never an item's text. A receipt without these fields reads as before.

`src/roadmap/Roadmap.ts` derives from it, storing nothing:

- `receiptVerified(receipt, spec)`: as today (check passed and verdict `approved` or `clean`), and, when the receipt has acceptance results made for the spec's current body hash, every item met as well. Results made for an older body are ignored. Acceptance results add a condition; they never stand in for the critics' approval, so a `fast` run stays unverified (open question 3).
- The receipt a slice is judged by is the newest one that is evidence: it lists changed files, or has a check outcome, or a verdict other than `unreviewed`, or acceptance results. A later receipt with none of these (a turn that only asked or answered) no longer takes `verified` away. A later receipt with changed files still does: changes landed after the review.
- `readSliceSpec(wsRoot, specPath)`: a spec read and parsed through the existing guard (`outsideRelayReason`), exported for slice 04.

`BoardReceipt` (`src/roadmap/BoardModel.ts`), `receiptLine` and `formatRoadmapStatus` carry the met and total counts.

Deliberately left out: the verifier's turn (slice 04); running anything at the end of a turn (slice 05); ticking acceptance items or writing to a spec at all (open question 4); writing the verdict `clean`.

## Acceptance

- [ ] `src/roadmap/Verification.ts` imports neither `vscode` nor `node:fs`; `pathExists` is given by the caller. It is added to the files under the no-network rule in `eslint.config.mjs`.
- [ ] `src/test/verification.test.ts` (new, added to the `unit` list in `.vscode-test.mjs`) covers every reason: no claim; claimed not met; met without evidence; a path that does not exist; a path that is absolute, starts with `~` or a drive letter, or holds `..`; and a failed or missing check, where no item is `met` whatever is claimed.
- [ ] A claim for an item number the spec does not have is dropped; of two claims for one item the last counts; `parseAcceptanceClaims` reads the line format in any letter case and ignores every other line.
- [ ] A receipt written with acceptance results reads back with the same met count, total and spec hash. A marker placed in an acceptance item's text is not in the receipt file. A v0.5 receipt parses exactly as before.
- [ ] `receiptVerified`: approved, check passed and all items met is verified; the same with one item unmet is not; the same with results made for an older spec body is verified as today; check passed, verdict `unreviewed` and all items met is not verified.
- [ ] A verified receipt followed by a newer one with no files, no check, verdict `unreviewed` and no acceptance results leaves the slice `verified`; followed by a newer one with changed files and verdict `unreviewed` it does not.
- [ ] Deriving status adds no file read and starts no process: `deriveSliceStatus` takes what `listRunReceipts` already parsed, shown by a test that derives from receipts in memory with a root that does not exist on disk.
- [ ] No status field is added to any file format, and `tickSliceChecklistItem` has no new caller.
- [ ] `src/test/roadmap.test.ts` is updated for the new fields and still builds its roadmap in a temporary folder; `npm test` passes.
