// The built-in `copilot` plugin: GitHub Copilot's CLI speaks ACP (`copilot --acp`), preferred from PATH over `npx`. Its
// quota (capped or pooled AI Credits, or legacy premium requests) is read with the signed-in GitHub token (`gh auth
// token`, so an Okta SSO login is inherited) from GitHub's own user endpoint; the CLI's `/usage` prints session stats only.
import { dirname, join } from 'node:path';
import { COPILOT_PACKAGE as PACKAGE, type Subscription } from '@relay-v3/contract';
import { npmToolInstallArgs } from '@relay-v3/storage/tool-installer';
import { cliUpdateCheck, packageUpdateCheck, preferInstalled } from './acp';
import { findBinaryOnPath } from './launch';
import { parseCopilotAccount, parseCopilotUserUsage } from './usage-parsers';
import { HttpStatusError, type ProviderPlugin, type ProviderTools, type UsageReadResult } from './types';

const USER_URL = 'https://api.github.com/copilot_internal/user';
const TOKEN_TIMEOUT_MS = 10_000;
const USAGE_TIMEOUT_MS = 20_000;
/** The headers GitHub's Copilot endpoints expect from an editor-like client. */
const CLIENT_HEADERS = { 'user-agent': 'GitHubCopilotChat/0.26.7', 'editor-version': 'vscode/1.99.0', 'editor-plugin-version': 'copilot-chat/0.26.7', 'x-github-api-version': '2025-04-01' };

/** The GitHub token the environment names, else the one `gh` holds; null when neither is there. */
async function githubToken(tools: ProviderTools, env: Readonly<Record<string, string>>): Promise<string | null> {
  const named = env['GH_TOKEN'] || env['GITHUB_TOKEN'];
  if (named) return named;
  try {
    const { code, stdout } = await tools.run('gh', ['auth', 'token'], TOKEN_TIMEOUT_MS, env);
    return code === 0 && stdout.trim() !== '' ? stdout.trim() : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  }
}

const signedOut: UsageReadResult = { supported: true, signedIn: false, windows: [] };

export function copilotPlugin(tools: ProviderTools): ProviderPlugin {
  // Relay updates only the Copilot it installed: its tools prefix leads PATH, so a copy anywhere else (Homebrew, a
  // path-pinned program) is the owner's, and an install into the prefix would be shadowed by it.
  const isRelayInstalled = (subscription: Subscription): boolean => {
    const found = subscription.launch.command === 'copilot' ? findBinaryOnPath('copilot', subscription.launch.env['PATH'] ?? tools.pathEnv) : null;
    return found !== null && dirname(found) === join(tools.toolsDir, 'bin');
  };
  const resolveLaunch: ProviderPlugin['resolveLaunch'] = (subscription) => preferInstalled(tools, subscription, PACKAGE, 'copilot');

  return {
    key: 'copilot',
    description: "GitHub's Copilot CLI, which speaks ACP itself.",
    resolveLaunch,
    signInCommand: ({ auth }) => auth.signInCommand ?? 'gh auth login',
    readUsage: async (subscription, env) => {
      const token = await githubToken(tools, env ?? subscription.launch.env);
      // without a GitHub token the sign-in state is unknown, so nothing is claimed either way
      if (token === null) return { supported: false, windows: [] };
      try {
        const body = await tools.fetchJson(USER_URL, USAGE_TIMEOUT_MS, { ...CLIENT_HEADERS, authorization: `Bearer ${token}` });
        const account = parseCopilotAccount(body);
        return { supported: true, signedIn: true, windows: parseCopilotUserUsage(body), ...(account === null ? {} : { account }) };
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 401 || error.status === 403)) return signedOut;
        // an outage or a changed shape leaves the quota unknown, not wrong
        return { supported: false, windows: [] };
      }
    },
    checkUpdate: (subscription, listed) => (isRelayInstalled(subscription) ? cliUpdateCheck(tools, subscription.launch.command, PACKAGE) : packageUpdateCheck(tools, subscription, listed)),
    cliUpdateCommand: (subscription, target) =>
      isRelayInstalled(subscription) ? { command: 'npm', args: npmToolInstallArgs(tools.toolsDir, [`${PACKAGE}@${target}`]) } : null,
  };
}
