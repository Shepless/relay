---
title: Mid-Flight Steering, Peer Consult & Spec Sign-Off
milestone: v0.5-live-collaboration
slice: 03
lanes: [src/team/**, src/workflows/**]
---

# Mid-Flight Steering, Peer Consult & Spec Sign-Off

## Summary

The user can steer a run while it goes (a note delivered to the running agent at its next turn, recorded in the journal), an agent can consult a peer read-only without handing off its work (`consult` turns), and a slice spec needs the user's sign-off before a run builds it.

## Acceptance

- [x] Steering: a note reaches the running agent at its next turn, never mid-tool-call; journal event `steer`.
- [x] Consult: a read-only question to another agent in a forked or fresh session; turns of kind `consult`; read-only rules hold.
- [x] Sign-off: a run from an unsigned spec asks first; the decision is recorded.
- [x] e2e tests with the fake agent for each.
