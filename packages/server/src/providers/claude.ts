// The built-in `claude` plugin: Claude Code's ACP adapter, preferred from PATH, its usage read from the adapter's own
// `/usage` command (answered without a model call), and the `claude` CLI's static self-update.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ADAPTER_PACKAGES, cliUpdateCheck, packageUpdateCheck, preferInstalled, runsProgram } from './acp';
import type { ProviderPlugin, ProviderTools, UsageReadResult } from './types';
import { parseClaudeAccount, parseClaudeUsage } from './usage-parsers';

const ADAPTER_PACKAGE = ADAPTER_PACKAGES['claude-agent-acp']!;
const AUTH_STATUS_TIMEOUT_MS = 10_000;

async function readClaudeStatusJson(tools: ProviderTools, env: Readonly<Record<string, string>>): Promise<unknown> {
  try {
    const { code, stdout } = await tools.run('claude', ['auth', 'status'], AUTH_STATUS_TIMEOUT_MS, env);
    return code === 0 ? JSON.parse(stdout) : null;
  } catch {
    return null;
  }
}

async function readClaudeConfigJson(tools: ProviderTools, env: Readonly<Record<string, string>>): Promise<unknown> {
  const path = join(env['CLAUDE_CONFIG_DIR'] || tools.homeDir, '.claude.json');
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

async function readClaudeAccount(tools: ProviderTools, env: Readonly<Record<string, string>>): Promise<UsageReadResult['account'] | undefined> {
  const [statusJson, configJson] = await Promise.all([readClaudeStatusJson(tools, env), readClaudeConfigJson(tools, env)]);
  return parseClaudeAccount(statusJson, configJson, env) ?? undefined;
}

export function claudePlugin(tools: ProviderTools): ProviderPlugin {
  const resolveLaunch: ProviderPlugin['resolveLaunch'] = (subscription) => preferInstalled(tools, subscription, ADAPTER_PACKAGE, 'claude-agent-acp');
  return {
    key: 'claude',
    description: "Anthropic's Claude Code, through its ACP adapter.",
    resolveLaunch,
    signInCommand: ({ auth }) => auth.signInCommand ?? 'claude',
    readUsage: async (subscription, env) => {
      const effectiveEnv = env ?? subscription.launch.env;
      const probe = await tools.probe(resolveLaunch(subscription), { prompt: '/usage' });
      if (!probe.signedIn) return { supported: true, signedIn: false, windows: [] };
      if (probe.transcript === null) throw new Error(`${subscription.label} did not answer /usage`);
      const account = await readClaudeAccount(tools, effectiveEnv);
      return { supported: true, signedIn: true, windows: parseClaudeUsage(probe.transcript, Date.now()), ...(account === undefined ? {} : { account }) };
    },
    checkUpdate: (subscription, listed) =>
      runsProgram(subscription, 'claude') ? cliUpdateCheck(tools, subscription.launch.command, '@anthropic-ai/claude-code') : packageUpdateCheck(tools, subscription, listed),
    cliUpdateCommand: (subscription) => (runsProgram(subscription, 'claude') ? { command: 'claude', args: ['update'] } : null),
  };
}
