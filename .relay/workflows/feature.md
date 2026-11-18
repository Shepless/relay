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
When the feature changes webview or chat UI (`resources/**`, `webview/**`, `src/ui/**`, `src/team/*Panel.ts`), consult or hand off to UIDesigner for layout, tokens and states, and carry them into the plan for Build.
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

agent: Lead
gate: confirm
Commit on its own branch, push and open or update the pull request.
The checks already passed in the earlier stages: do not run the test suite again.
Inspect the work in one batched command (`git status --short --branch; git diff --stat; git log --oneline -n 5`).
If you are on `main` or `master`, switch to a new `feat/`, `fix/` or `chore/` branch first; never push `main`, `master` or tags.
Stage explicit paths only (never `git add -A` or `git add .`, never files in `test-fixtures/ws/`), commit with a Conventional Commit message (`feat(scope): ...`),
`git push -u origin <branch>`, then open the pull request (`gh pr create`, or `gh pr edit` when one is open) with a Summary and a Verification section.
Never run `npm run setup` or `npm run release`.
End with the PR link and a concise Requested → Done summary.
