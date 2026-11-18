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

agent: Coder
gate: confirm
Commit the fix and its test on their own branch (never `main`) with a Conventional Commit message (`fix(scope): ...`), push it and open the pull request.
Never commit files left in `test-fixtures/ws/`. Never run `npm run setup` or `npm run release`.
Reply with the PR link and a one-paragraph summary.
