# Changelog

## 0.2.0 (2026-11-15)

First Relay release.

- Agent files (`~/.relay/agents`, `<project>/.relay/agents`): named agents with their own provider, model, effort,
  fallbacks, icon, instructions and hand-off targets.
- Hand-offs between agents from different providers, shown as collapsible subagent blocks that report back the
  final message, changed files and status.
- Agent picker lists your agents; model picker with a Provider → Model → Version chooser.
- Works without Copilot (Relay provides its own chat model); no telemetry.

Earlier history (from the extensions Relay grew from) is in the git log.
