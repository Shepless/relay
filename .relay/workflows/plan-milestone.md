---
name: plan-milestone
description: Break a roadmap milestone into slice specs with rival sign-off
command: plan-milestone
---

## Plan

agent: Architect
loop: signoff
critic: Reviewer
Break the milestone named in the request into slices that can each be built and checked on their own, in build order.
Read `.relay/roadmap.md` and the code the milestone touches first (roadmap_status shows where the project stands).
Give the milestone roadmap `.relay/milestones/<milestone-id>/roadmap.md`: front matter `title`, `milestone`, `planned-slices`, then one line per slice: `- [ ] NN-name.md — Title (depends: none | lanes: src/area/**)`.
Give one spec per slice beside it, `.relay/milestones/<milestone-id>/NN-name.md`: front matter `title`, `milestone`, `slice`, `lanes: [a, b]`, then `## Summary` and an `## Acceptance` checklist of observable results, each one testable.
Leave every line and item unticked. Keep each slice small enough for one review loop.
