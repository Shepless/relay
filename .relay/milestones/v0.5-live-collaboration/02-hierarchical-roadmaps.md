---
title: 3-Level Roadmapping, Specs & Run Receipts
milestone: v0.5-live-collaboration
slice: 02
lanes: [src/roadmap/**, src/reports/**]
---

# 3-Level Roadmapping, Specs & Run Receipts

## Summary

Relay reads a project's `.relay/roadmap.md`, each milestone's `roadmap.md` and its slice specs (the format this folder uses), and links work to them: a run started from a slice carries its `spec` in the journal's envelope, and when it ends Relay writes a run receipt (stages, rounds, checks, verdicts, files) to `.relay/reports/<date>-receipt-<slug>.md`, linked to the slice by `spec:` in its front matter (`src/roadmap/Receipts.ts`). Nothing in `src/` assumes Relay's own repo.

## Acceptance

- [x] A parser for the three levels (Relay's line front matter, `## <version>: <title>` headings, `- key: value` bullets, slice checklists), returning errors instead of throwing.
- [x] A run can be started from a slice; its turns carry `spec` in `TurnTrace`.
- [x] A run receipt is written from the journal and the run ledger when the run ends, without any text from prompts or replies.
- [x] A slice's checklist line is ticked only on the user's yes.
- [x] Unit tests for the parser and the receipt.
