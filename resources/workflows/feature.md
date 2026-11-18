---
name: Feature
description: Plan, build in a review loop, test, then the PR
command: feature
---

## Plan

agent: Lead
gate: you
Write a short plan for the request: what changes, which files, the steps in order, and the risks.
Do not change any files. Ask the user (ask_user) about anything that is theirs to decide.

## Build

agent: Coder
loop: review
check: auto
critic: Reviewer
max-rounds: 3
Implement the approved plan. Keep the change small and focused; follow the house rules.
Report what you changed, file by file, and anything you could not do.
The project check runs after each round, then the Reviewer checks the change against the plan and the house rules:
bugs, missed cases, risky code, files that grew too big (file, line, what is wrong, what to do instead).

## Test

agent: Tester
gate: verdict
on-fail: Build
max-rounds: 3
Run the project's tests and checks (and add a test for the new behaviour if there is none).
Report exactly what you ran and what passed or failed.

## Ship

agent: Lead
gate: confirm
Commit on its own branch, push and open or update the pull request.
The checks already passed in the earlier stages: do not run the test suite again.
Inspect the work in one batched command (`git status --short --branch; git diff --stat; git log --oneline -n 5`).
If you are on `main` or `master`, switch to a new `feat/`, `fix/` or `chore/` branch first; never push `main`, `master` or tags.
Stage explicit paths only (never `git add -A` or `git add .`, never scratch files a test run left behind), commit with a Conventional Commit message (`feat(scope): ...`),
`git push -u origin <branch>`, then open the pull request (`gh pr create`, or `gh pr edit` when one is open) with a Summary and a Verification section.
Never stage secret-like or local config files (`.env*`, `*.pem`, `*.key`, credentials, tokens) or untracked files unrelated to the work: list anything left unstaged in the summary. Never force-push.
End with the PR link and a concise Requested → Done summary.
