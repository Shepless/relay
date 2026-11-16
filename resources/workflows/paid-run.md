---
name: Paid run
description: Spec, review the spec, your explicit yes, run, check the result, keep what was learned
command: paidrun
---
## Spec
agent: Lead
Write the run's spec: what it is for, the exact inputs and settings, what success looks like, the cost estimate,
and every way the result could be lost (and how it is kept). Read the inputs back from where they really are.

## Review spec
agent: Reviewer
gate: verdict
on-fail: Spec
max-rounds: 3
Check the spec against the data it names and the house rules: wrong inputs, missing safeguards, cost, ways to lose the result.

## Run
agent: Coder
gate: paid
on-fail: Spec
Start the run exactly as the approved spec says, watch it, and keep the result safe. Report where the result is and what it cost.

## Check result
agent: Reviewer
gate: verdict
max-rounds: 1
Look at what the run produced against the spec's success criteria. Describe what is actually there; do not grade "closer" as "right".

## Learnings
agent: Lead
Write what this run taught us. Propose each lasting finding as a note for the relevant expert (propose_note).
