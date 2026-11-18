---
name: Feature
description: Plan, build with automatic check & rival-model review loop, then ship
command: feature
---

## Plan

agent: Lead
gate: you
Write a short plan for the request: what changes, which files, the steps in order, the risks, and the tests that will prove it.
Name the Knowledge Packs it touches (for example chat-surface, test-harness, security-boundaries) and follow their conventions.
Do not change any files. Ask the user (ask_user) about anything that is theirs to decide.

## Build

agent: Coder
loop: review
check: npm test
critic: Reviewer
max-rounds: 3
Implement the approved plan. Keep the change small and focused; follow the house rules and the conventions of every Knowledge Pack the change touches.
Add or update tests for the new behaviour; a new unit test file goes into the `unit` list in `.vscode-test.mjs`.
Report what you changed, file by file, and anything you could not do.

## E2E

agent: Tester
gate: check npm run test:e2e
on-fail: Build
max-rounds: 2
Run `npm run test:e2e` and report the exact command, pass and fail counts, and the duration.
If it fails, say which tests failed and the likely cause. Say whether the change also needs a UI suite and which one; do not run UI or live suites.

## Ship

agent: Coder
gate: confirm
Commit the work on its own branch (never `main`) with a Conventional Commit message, push it and open the pull request.
Never commit files left in `test-fixtures/ws/`. Never run `npm run setup` or `npm run release`.
Reply with the PR link and a one-paragraph summary.
