// The built-in `copilot` plugin: GitHub Copilot's CLI speaks ACP (`copilot --acp`), preferred from PATH over `npx`. Its
// quota (capped or uncapped AI credits, or legacy premium requests) is read with the signed-in GitHub token (`gh auth
// token`, so an Okta SSO login is inherited) from GitHub's own user endpoint, else from the CLI's `/usage` transcript.
import type { LaunchConfig } from '@relay-v3/contract';
import { cliUpdateCheck, packageUpdateCheck, preferInstalled, runsProgram } from './acp';
import { parseCopilotCliUsage, parseCopilotUserUsage } from './usage-parsers';
import { HttpStatusError, type ProviderPlugin, type ProviderTools, type UsageReadResult } from './types';
import { parsePackageSpec } from './version';

const PACKAGE = '@github/copilot';
const USER_URL = 'https://api.github.com/copilot_internal/user';
const TOKEN_TIMEOUT_MS = 10_000;
const USAGE_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 60_000;
/** The headers GitHub's Copilot endpoints expect from an editor-like client. */
const CLIENT_HEADERS = { 'user-agent': 'GitHubCopilotChat/0.26.7', 'editor-version': 'vscode/1.99.0', 'editor-plugin-version': 'copilot-chat/0.26.7' };

/** Whether `launch` starts Copilot's CLI, directly or as its npm package. */
export const runsCopilot = (launch: LaunchConfig): boolean =>
  launch.command.split(/[\\/]/).at(-1) === 'copilot' || parsePackageSpec(launch)?.packageName === PACKAGE;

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
  const resolveLaunch: ProviderPlugin['resolveLaunch'] = (subscription) => preferInstalled(tools, subscription, PACKAGE, 'copilot');

  /** The CLI's own `/usage` answer, used when GitHub's endpoint cannot be asked or answered. */
  const readTranscript: ProviderPlugin['readUsage'] = async (subscription, env) => {
    const launch = { ...resolveLaunch(subscription), env: env ?? subscription.launch.env };
    const probe = await tools.probe(launch, { prompt: '/usage', timeoutMs: PROBE_TIMEOUT_MS });
    if (!probe.signedIn) return signedOut;
    const windows = probe.transcript === null ? [] : parseCopilotCliUsage(probe.transcript);
    return windows.length === 0 ? { supported: false, windows: [] } : { supported: true, signedIn: true, windows };
  };

  return {
    key: 'copilot',
    description: "GitHub's Copilot CLI, which speaks ACP itself.",
    resolveLaunch,
    signInCommand: ({ auth }) => auth.signInCommand ?? 'gh auth login',
    readUsage: async (subscription, env) => {
      const token = await githubToken(tools, env ?? subscription.launch.env);
      if (token !== null) {
        try {
          const body = await tools.fetchJson(USER_URL, USAGE_TIMEOUT_MS, { ...CLIENT_HEADERS, authorization: `Bearer ${token}` });
          return { supported: true, signedIn: true, windows: parseCopilotUserUsage(body) };
        } catch (error) {
          if (error instanceof HttpStatusError && (error.status === 401 || error.status === 403)) return signedOut;
          // any other failure of the endpoint (an outage, a changed shape) still leaves the CLI's own answer
        }
      }
      return readTranscript(subscription, env);
    },
    checkUpdate: (subscription, listed) =>
      runsProgram(subscription, 'copilot') ? cliUpdateCheck(tools, subscription.launch.command, PACKAGE) : packageUpdateCheck(tools, subscription, listed),
  };
}
