---
name: Bug fix
description: Reproduce with a failing test, fix with automatic check & rival-model review loop, then ship
command: bugfix
---

## Reproduce

agent: Coder
gate: verdict
max-rounds: 2
Reproduce the bug with a test that fails for the reported reason, at the level that can see it (unit for pure logic, `chat.e2e` / `codex.e2e` for handler behaviour).
Do not fix it yet. Report the test, the command you ran and its failing output, and the likely cause with file and line.
End with `VERDICT: APPROVED` when the failing test reproduces the bug, otherwise `VERDICT: CHANGES NEEDED` and what is missing.

## Fix

agent: Coder
loop: review
check: npm test
critic: Reviewer
max-rounds: 3
Fix the cause, not the symptom, with the smallest change that makes the reproducing test pass without breaking others.
Follow the house rules and the conventions of every Knowledge Pack the change touches.
Report what you changed, file by file, and why it fixes the cause.

## Ship

agent: Lead
gate: confirm
Commit on its own branch, push and open or update the pull request.
The checks already passed in the earlier stages: do not run the test suite again.
Inspect the work in one batched command (`git status --short --branch; git diff --stat; git log --oneline -n 5`).
If you are on `main` or `master`, switch to a new `feat/`, `fix/` or `chore/` branch first; never push `main`, `master` or tags.
Stage explicit paths only (never `git add -A` or `git add .`, never files in `test-fixtures/ws/`), commit with a Conventional Commit message (`fix(scope): ...`, the fix together with its test),
`git push -u origin <branch>`, then open the pull request (`gh pr create`, or `gh pr edit` when one is open) with a Summary and a Verification section.
Never run `npm run setup` or `npm run release`.
End with the PR link and a concise Requested → Done summary.
