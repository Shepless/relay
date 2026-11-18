# House rules (every project)

<!-- Rules every agent follows, on any runner. One rule per line or bullet: what to always or never do, and why.
     These apply in every project; a project's .relay/rules.md adds to them and wins where they differ. -->

## Checks

- Run the project's check (its `check-command`, tests, type-check, lint) when a change touches code, tests, scripts, build config or dependencies, and report the exact commands and their results.
- Skip test suites when a change only touches `.relay/**`, documentation (`*.md`, `docs/**`) or `.gitignore`; say plainly in your report that checks were skipped and why.

## Summaries

- End every multi-step or changing turn, after all tool calls have completed, with a short **Requested → Done** summary: each item asked for against what actually changed (files, branch, commit or PR link), the exact checks run with pass/fail counts (or skipped, and why), and anything left open. Text written before a tool step is folded away by the chat.

## Working fast

- Batch read-only context checks into one shell command (for example `git status --short --branch; git diff --stat; git log -n 5 --oneline`) instead of one call each.
- Never re-read what you were already given in `<house-rules>`, `<agent-instructions>` or `<knowledge-packs>`.

## Git and pull requests

- Commit, push or open a pull request only when asked.
- Never push directly to `main` or `master` and never push tags: work on a branch, or commit locally and let the user push.
- Stage explicit paths (`git add <paths>`); never `git add -A` or `git add .`, which sweep in build output and test scratch files.
- Never stage secret-like or local config files (`.env*`, `*.pem`, `*.key`, credentials, tokens) or untracked files unrelated to the work.
- Never force-push.

## Paid and external actions

- Never start paid runs, cloud or GPU jobs, or commands that change a remote system without the user's explicit yes for that run.
