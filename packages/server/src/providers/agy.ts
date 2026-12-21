// The built-in `agy` plugin: Antigravity's own CLI speaks ACP (`agy acp`), prints its usage with `agy -p /usage`, and
// updates itself in place with the static `agy update`.
import { cliUpdateCheck, runsProgram } from './acp';
import type { ProviderPlugin, ProviderTools } from './types';
import { parseAntigravityAccount, parseAntigravityUsage } from './usage-parsers';

const USAGE_TIMEOUT_MS = 60_000;
const LOGIN_STATUS_TIMEOUT_MS = 10_000;
const AUTH_LOSS_PATTERN = /not logged in|unauthenticated|auth(?:entication)?\s+(?:required|failed|expired)|login\s+required|token\s+expired|401/i;

async function readAgyLoginStatus(tools: ProviderTools, command: string, env: Readonly<Record<string, string>>): Promise<string | null> {
  try {
    const { code, stdout } = await tools.run(command, ['login', '--status'], LOGIN_STATUS_TIMEOUT_MS, env);
    return code === 0 ? stdout : null;
  } catch {
    return null;
  }
}

export function agyPlugin(tools: ProviderTools): ProviderPlugin {
  return {
    key: 'agy',
    description: "Google's Antigravity CLI, which speaks ACP itself.",
    resolveLaunch: (subscription) => subscription.launch,
    signInCommand: ({ auth }) => auth.signInCommand ?? 'agy',
    readUsage: async (subscription, env) => {
      const effectiveEnv = env ?? subscription.launch.env;
      const { code, stdout, stderr } = await tools.run(subscription.launch.command, ['-p', '/usage'], USAGE_TIMEOUT_MS, effectiveEnv);
      if (code !== 0) {
        if (AUTH_LOSS_PATTERN.test(`${stdout}\n${stderr ?? ''}`)) return { supported: true, signedIn: false, windows: [] };
        throw new Error(`${subscription.label} could not print its usage (exit ${code})`);
      }
      const loginStatus = await readAgyLoginStatus(tools, subscription.launch.command, effectiveEnv);
      const account = parseAntigravityAccount(effectiveEnv, loginStatus, subscription.auth.account);
      return { supported: true, signedIn: true, windows: parseAntigravityUsage(stdout), ...(account === null ? {} : { account }) };
    },
    checkUpdate: async (subscription, listed) => {
      const checked = await cliUpdateCheck(tools, subscription.launch.command, null);
      return { ...checked, current: checked.current ?? subscription.version.current, available: listed.get('agy') ?? null };
    },
    cliUpdateCommand: (subscription) => (runsProgram(subscription, 'agy') ? { command: 'agy', args: ['update'] } : null),
  };
}
