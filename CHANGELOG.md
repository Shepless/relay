# Changelog

## Unreleased: the rewrite

Relay's internals were rebuilt (design: `docs/design/relay-rewrite-brief.md`). Agent files, knowledge packs, rules,
the roadmap, specs and reports are read as before.

- **Its own chat**, in an editor tab, drawn from a durable session journal: one row per tool call, question cards
  instead of dialogs, queued messages, per-turn edits, and the Requested → Done summary always shown whole. The VS
  Code chat participant and the five proposed APIs are gone; Relay needs no start-up flags.
- **Non-blocking orchestration.** `handoff`, `handoff_wait`, `handoff_parallel`, `consult`, `review_loop`,
  `signoff_spec` and `submit_result` are replaced by `run_create`, `task_create`, `worker_start`, `report_done`,
  `ask`, `gate_create`, `review_loop_start`, `spec_signoff_start`, `check_start` and friends. No call waits for
  another agent's work: a coordinator ends its turn and is woken by mail.
- **A git worktree per run**, with linked folders, copied files and a setup command from `.relay/worktrees.json`.
- **Evidence tied to the tree.** Relay runs the project check itself; checks and verdicts count only for the state
  of the files they were made on; receipts are written from the same rows the board shows.
- **Process ownership.** Every child process is recorded and closed with its session; orphans from an earlier
  window are killed only when pid, start time and command all match.
- **A board** (Needs you, Working, Done, Idle), a run view, settings with your standing answers, and notes on diffs.
- **Knowledge once.** A session gets an index of the packs that concern it; pack text is sent at most once per
  content.
- Removed: telemetry code, the install script, the old webview panels, workflows, the side question pane, the
  model and quota routing screens, proposals (`propose_*`), remote servers and chat import. Built-in agent files
  were rewritten for the new tools; your own agent files are told what replaced each old tool.

## 0.2.0 (2026-11-15)

First Relay release.

- Agent files (`~/.relay/agents`, `<project>/.relay/agents`): named agents with their own provider, model, effort,
  fallbacks, icon, instructions and hand-off targets.
- Hand-offs between agents from different providers, shown as collapsible subagent blocks that report back the
  final message, changed files and status.
- Agent picker lists your agents; model picker with a Provider → Model → Version chooser.
- Works without Copilot (Relay provides its own chat model); no telemetry.

Earlier history (from the extensions Relay grew from) is in the git log.
