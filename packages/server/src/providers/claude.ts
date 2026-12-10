// The built-in `claude` plugin: Claude Code's ACP adapter, preferred from PATH, its usage read from the adapter's own
// `/usage` command (answered without a model call), and the `claude` CLI's static self-update.
import { ADAPTER_PACKAGES, cliUpdateCheck, packageUpdateCheck, preferInstalled, runsProgram } from './acp';
import type { ProviderPlugin, ProviderTools } from './types';
import { parseClaudeUsage } from './usage-parsers';

const ADAPTER_PACKAGE = ADAPTER_PACKAGES['claude-agent-acp']!;

export function claudePlugin(tools: ProviderTools): ProviderPlugin {
  const resolveLaunch: ProviderPlugin['resolveLaunch'] = (subscription) => preferInstalled(tools, subscription, ADAPTER_PACKAGE, 'claude-agent-acp');
  return {
    key: 'claude',
    description: "Anthropic's Claude Code, through its ACP adapter.",
    resolveLaunch,
    signInCommand: ({ auth }) => auth.signInCommand ?? 'claude',
    readUsage: async (subscription) => {
      const probe = await tools.probe(resolveLaunch(subscription), { prompt: '/usage' });
      if (!probe.signedIn) return { supported: true, signedIn: false, windows: [] };
      if (probe.transcript === null) throw new Error(`${subscription.label} did not answer /usage`);
      return { supported: true, signedIn: true, windows: parseClaudeUsage(probe.transcript, Date.now()) };
    },
    checkUpdate: (subscription, listed) =>
      runsProgram(subscription, 'claude') ? cliUpdateCheck(tools, subscription.launch.command, '@anthropic-ai/claude-code') : packageUpdateCheck(tools, subscription, listed),
    cliUpdateCommand: (subscription) => (runsProgram(subscription, 'claude') ? { command: 'claude', args: ['update'] } : null),
  };
}
