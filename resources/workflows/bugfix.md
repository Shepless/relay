---
name: Bug fix
description: Reproduce with a failing test, fix in a review loop, then the PR
command: bugfix
---

## Reproduce

agent: Coder
gate: verdict
max-rounds: 2
Reproduce the bug: write a test that fails because of it (do not fix anything yet).
Reply "VERDICT: APPROVED" when the test fails for the reported reason, with the test's name and output.

## Fix

agent: Coder
loop: review
check: auto
critic: Reviewer
max-rounds: 3
Fix the bug with the smallest change that makes the failing test pass. Do not change the test.
The project check runs after each round; the Reviewer then asks: is it the real cause, could it break anything else, is the test a good one?

## Ship

agent: Coder
Commit on its own branch (fix(scope): …), push and open the pull request. Reply with the link.
