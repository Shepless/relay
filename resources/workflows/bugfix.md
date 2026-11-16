---
name: Bug fix
description: Reproduce with a failing test, fix, check, review, then the PR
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
Fix the bug with the smallest change that makes the failing test pass. Do not change the test.

## Check
agent: Tester
gate: verdict
on-fail: Fix
max-rounds: 3
Run the new test and the rest of the suite. Approve only if the new test passes and nothing else broke.

## Review
agent: Reviewer
gate: verdict
on-fail: Fix
max-rounds: 3
Review the fix: is it the real cause, could it break anything else, is the test a good one?

## Ship
agent: Coder
Commit on its own branch (fix(scope): …), push and open the pull request. Reply with the link.
