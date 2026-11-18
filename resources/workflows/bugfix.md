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

agent: Lead
gate: confirm
Commit on its own branch, push and open or update the pull request.
The checks already passed in the earlier stages: do not run the test suite again.
Inspect the work in one batched command (`git status --short --branch; git diff --stat; git log --oneline -n 5`).
If you are on `main` or `master`, switch to a new `feat/`, `fix/` or `chore/` branch first; never push `main`, `master` or tags.
Stage explicit paths only (never `git add -A` or `git add .`, never scratch files a test run left behind), commit with a Conventional Commit message (`fix(scope): ...`, the fix together with its test),
`git push -u origin <branch>`, then open the pull request (`gh pr create`, or `gh pr edit` when one is open) with a Summary and a Verification section.
Never stage secret-like or local config files (`.env*`, `*.pem`, `*.key`, credentials, tokens) or untracked files unrelated to the work: list anything left unstaged in the summary. Never force-push.
End with the PR link and a concise Requested → Done summary.
