import { getAgentConfigs } from './AgentConfig';

/**
 * Which provider's CLI a runner is, for the few things only that provider can do
 * (reading its usage limits, signing in). Every chat feature works on any runner;
 * this is never used to gate one.
 */
export type RunnerKind = 'claude' | 'codex' | 'antigravity' | 'other';

/**
 * A runner's kind from what it reports about itself (`agentInfo.name`, once connected),
 * else from its name and launch command.
 */
export function runnerKind(name: string, reportedName?: string): RunnerKind {
  const config = getAgentConfigs()[name];
  const text = reportedName ?? `${name} ${[config?.command, ...(config?.args ?? [])].join(' ')}`;
  if (/claude/i.test(text)) { return 'claude'; }
  if (/codex/i.test(text)) { return 'codex'; }
  if (/antigravity|\bagy\b/i.test(text)) { return 'antigravity'; }
  return 'other';
}

/** The provider's own CLI to sign in with (Claude Code's agent adapter signs in through `claude`). */
export function signInCli(name: string): string {
  const config = getAgentConfigs()[name];
  if (config?.args?.some(a => /claude-agent-acp/.test(a))) { return 'claude'; }
  // (Codex's adapter signs in through the `codex` CLI)
  if (config?.args?.some(a => /codex-acp/.test(a))) { return 'codex login'; }
  return config?.command ?? name;
}
