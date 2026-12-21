// The built-in `codex` plugin: Codex's ACP adapter, preferred from PATH, and its usage read from what `codex app-server`
// answers (no model call), else from the rate-limit events Codex writes to its newest session file.
import type { Subscription } from '@relay-v3/contract';
import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ADAPTER_PACKAGES, cliUpdateCheck, packageUpdateCheck, preferInstalled, runsProgram } from './acp';
import type { ProviderPlugin, ProviderTools, UsageReadResult } from './types';
import { parseCodexAccount, parseCodexAppServerRateLimits, parseCodexRateLimits } from './usage-parsers';

const ADAPTER_PACKAGE = ADAPTER_PACKAGES['codex-acp']!;
/** How much of a session file's end is read first: its last rate-limit event is near the end. */
const TAIL_BYTES = 64 * 1024;
/** The most of a session file's end ever read: bounds memory and parsing however long the session has run. */
const TAIL_CAP_BYTES = 1024 * 1024;
const LOGIN_STATUS_TIMEOUT_MS = 10_000;
const APP_SERVER_TIMEOUT_MS = 10_000;
const CODEX_AUTH_LOSS = /not logged in|unauthenticated|expired|401/i;

/** The entry of `dir` that sorts last (Codex names its day folders and session files by time); null when empty or missing. */
async function newest(dir: string): Promise<string | null> {
  try {
    const names = (await readdir(dir)).filter((name) => !name.startsWith('.')).sort();
    return names.length === 0 ? null : join(dir, names.at(-1)!);
  } catch {
    return null;
  }
}

/** The newest session file under `sessions/YYYY/MM/DD/`; null when Codex has written none. */
async function newestSession(sessions: string): Promise<string | null> {
  let path: string | null = sessions;
  for (let depth = 0; depth < 4 && path !== null; depth += 1) path = await newest(path);
  return path;
}

/**
 * The windows of the last rate-limit event in `file`, reading only its last 1 MiB: 64 KB first, then four times more
 * each time none is found, each pass taking only the bytes before those already read. A line cut at a read boundary is
 * completed by carrying the leading partial line of the later bytes into the next pass; a line cut at the start of the
 * capped range is not JSON, so it is skipped.
 */
async function lastRateLimits(file: string): Promise<UsageReadResult['windows']> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const floor = Math.max(0, size - TAIL_CAP_BYTES);
    let carry = Buffer.alloc(0);
    for (let end = size, length = TAIL_BYTES; ; length *= 4) {
      const start = Math.max(floor, end - length);
      const chunk = Buffer.alloc(end - start);
      await handle.read(chunk, 0, chunk.length, start);
      const text = Buffer.concat([chunk, carry]);
      const windows = parseCodexRateLimits(text.toString('utf8'));
      if (windows.length > 0 || start === floor) return windows;
      const firstLineEnd = text.indexOf(0x0a);
      carry = firstLineEnd === -1 ? text : text.subarray(0, firstLineEnd);
      end = start;
    }
  } finally {
    await handle.close();
  }
}

/** The Codex home a subscription runs with: its env's `CODEX_HOME`, else `~/.codex`, so each account reads its own. */
const codexHome = (tools: ProviderTools, subscription: Subscription, env?: Readonly<Record<string, string>>): string =>
  env?.['CODEX_HOME'] ?? subscription.launch.env['CODEX_HOME'] ?? join(tools.homeDir, '.codex');

/**
 * The live `account/rateLimits/read` answer `codex app-server` reports (no model call); null when it cannot answer: an
 * older Codex without it, an API-key-only account, or a hang.
 */
async function liveRateLimits(tools: ProviderTools, env: Readonly<Record<string, string>>): Promise<unknown> {
  if (!tools.rpc) return null;
  try {
    return await tools.rpc('codex', ['app-server'], 'account/rateLimits/read', APP_SERVER_TIMEOUT_MS, env);
  } catch {
    return null;
  }
}

async function liveAccount(tools: ProviderTools, env: Readonly<Record<string, string>>): Promise<unknown> {
  if (!tools.rpc) return null;
  try {
    return await tools.rpc('codex', ['app-server'], 'account/read', APP_SERVER_TIMEOUT_MS, env);
  } catch {
    return null;
  }
}

async function readAuthJson(home: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(join(home, 'auth.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function readCodexAccount(
  tools: ProviderTools,
  home: string,
  env: Readonly<Record<string, string>>,
  rateLimitsResult: unknown,
): Promise<UsageReadResult['account'] | undefined> {
  const authJson = await readAuthJson(home);
  const initial = parseCodexAccount(rateLimitsResult, undefined, authJson, env);
  if (initial?.plan != null || rateLimitsResult === null) return initial ?? undefined;
  const accountResult = await liveAccount(tools, env);
  return parseCodexAccount(rateLimitsResult, accountResult, authJson, env) ?? undefined;
}

async function codexLoginStatus(tools: ProviderTools, env: Readonly<Record<string, string>>): Promise<boolean | undefined> {
  try {
    const status = await tools.run('codex', ['login', 'status'], LOGIN_STATUS_TIMEOUT_MS, env);
    if (status.code === 0) return true;
    return CODEX_AUTH_LOSS.test(`${status.stdout}\n${status.stderr ?? ''}`) ? false : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export function codexPlugin(tools: ProviderTools): ProviderPlugin {
  return {
    key: 'codex',
    description: "OpenAI's Codex, through its ACP adapter.",
    resolveLaunch: (subscription) => preferInstalled(tools, subscription, ADAPTER_PACKAGE, 'codex-acp'),
    signInCommand: ({ auth }) => auth.signInCommand ?? 'codex login',
    readUsage: async (subscription, env) => {
      const effectiveEnv = env ?? subscription.launch.env;
      const signedIn = await codexLoginStatus(tools, effectiveEnv);
      if (signedIn === false) return { supported: true, signedIn: false, windows: [] };
      const home = codexHome(tools, subscription, effectiveEnv);
      const rateLimitsResult = await liveRateLimits(tools, effectiveEnv);
      const live = rateLimitsResult === null ? [] : parseCodexAppServerRateLimits(rateLimitsResult);
      const account = await readCodexAccount(tools, home, effectiveEnv, rateLimitsResult);
      const withAccount = account === undefined ? {} : { account };
      if (live.length > 0) return { supported: true, signedIn: true, windows: live, ...withAccount };
      const file = await newestSession(join(home, 'sessions'));
      const windows = file === null ? [] : await lastRateLimits(file);
      // no session, or a new one with no rate-limit event yet, says nothing: the windows recorded are kept
      if (windows.length === 0) return { supported: false, windows: [], ...withAccount };
      return { supported: true, ...(signedIn === undefined ? {} : { signedIn }), windows, ...withAccount };
    },
    checkUpdate: (subscription, listed) =>
      runsProgram(subscription, 'codex') ? cliUpdateCheck(tools, subscription.launch.command, '@openai/codex') : packageUpdateCheck(tools, subscription, listed),
  };
}
