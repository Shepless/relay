---
name: Pull request
description: Branch, commit, push and open or update a PR fast
command: pr
---

## Ship

agent: Lead
Ship the work in this checkout as a pull request, in as few tool calls as you can.
1. Inspect in ONE read-only shell command: `git status --short --branch; git diff --stat; git log --oneline origin/main..HEAD 2>/dev/null || git log --oneline origin/master..HEAD; gh pr view --json number,url,state 2>/dev/null || true`.
2. Run the project's check only when code, tests, scripts, build config or dependencies have changes nobody has checked yet. Skip test suites when the changes only touch `.relay/**`, documentation (`*.md`, `docs/**`) or `.gitignore`, or when the checks already passed in this run; say which.
3. Batch the git and PR steps: if you are on `main` or `master`, switch to a descriptive `feat/`, `fix/` or `chore/` branch first (never push `main`, `master` or tags). Stage explicit paths only (`git add <paths>`, never `git add -A`, `git add .` or scratch files a test run left behind; never secret-like or local config files such as `.env*`, `*.pem`, `*.key`, credentials or tokens, nor untracked files unrelated to the work, and list anything left unstaged in the summary), commit any uncommitted changes with a Conventional Commit message, `git push -u origin <branch>` (never force-push), then create the PR (`gh pr create`) or update the open one (`gh pr edit`) with a Summary and a Verification section.
4. End with the PR URL and a concise Requested → Done summary: what was asked, what was committed and pushed, the checks run (or skipped, and why), and anything still open.
