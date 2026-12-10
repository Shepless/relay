// The built-in `agy` plugin: Antigravity's own CLI speaks ACP (`agy acp`), prints its usage with `agy -p /usage`, and
// updates itself in place with the static `agy update`.
import { cliUpdateCheck, runsProgram } from './acp';
import type { ProviderPlugin, ProviderTools } from './types';
import { parseAntigravityUsage } from './usage-parsers';

const USAGE_TIMEOUT_MS = 60_000;

export function agyPlugin(tools: ProviderTools): ProviderPlugin {
  return {
    key: 'agy',
    description: "Google's Antigravity CLI, which speaks ACP itself.",
    resolveLaunch: (subscription) => subscription.launch,
    signInCommand: ({ auth }) => auth.signInCommand ?? 'agy',
    readUsage: async (subscription) => {
      const { code, stdout } = await tools.run(subscription.launch.command, ['-p', '/usage'], USAGE_TIMEOUT_MS);
      if (code !== 0) throw new Error(`${subscription.label} could not print its usage (exit ${code})`);
      return { supported: true, windows: parseAntigravityUsage(stdout) };
    },
    checkUpdate: async (subscription, listed) => {
      const checked = await cliUpdateCheck(tools, subscription.launch.command, null);
      return { ...checked, current: checked.current ?? subscription.version.current, available: listed.get('agy') ?? null };
    },
    cliUpdateCommand: (subscription) => (runsProgram(subscription, 'agy') ? { command: 'agy', args: ['update'] } : null),
  };
}
