// Each runner session's own runtime folder (M42 Decision #2): the provider's roots (`~/.claude`, `~/.codex`, ...) stay
// read-only, never opened up with a sticky-bit `1770`, and everything a runner must write lives in narrow folders made
// for it alone and removed when it exits:
//
//   <root>/<session>-<random>/      0700, the session's runtime grant
//     tmp/                          TMPDIR, TMP, TEMP
//     cache/                        XDG_CACHE_HOME
//     claude/                       CLAUDE_CONFIG_DIR (Claude only): its mutable `.claude.json` copied in, its sign-in,
//                                   settings and extensions linked from the real root, its own scratch kept here
//     tool-token                    0600: the session's ToolServer token, read (and closed) by relay-mcp
//
// Claude's conversation transcripts (`projects/`), which a resumed chat needs, stay in the real root as the one narrow
// writable subfolder it keeps there (`readWrite`), with its credentials file, which a sign-in refresh rewrites.
import { randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmSync, symlinkSync, writeFileSync, constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/** The variable relay-mcp finds the session's token file in. */
export const TOOL_TOKEN_FILE_VAR = 'RELAY_TOOL_TOKEN_FILE';

/** What of Claude's real config root a session's `CLAUDE_CONFIG_DIR` links to (read through), not copies. */
const CLAUDE_LINKED = ['.credentials.json', 'settings.json', 'CLAUDE.md', 'agents', 'commands', 'skills', 'plugins', 'projects'] as const;
/** What of Claude's real root a session may still write: its transcripts (for resume) and its sign-in refreshes. */
const CLAUDE_WRITABLE = ['projects', '.credentials.json'] as const;

export interface ProviderRuntimeOptions {
  /** The folder sessions' runtime folders are made in (made 0700 when missing). */
  readonly root: string;
  readonly sessionId: string;
  /** The runner's provider (`claude`, `codex`, `agy`, ...): Claude also gets its own `CLAUDE_CONFIG_DIR`. */
  readonly providerKey: string;
  /** The runner's launch env and the host's, where the provider's real roots are found. */
  readonly launchEnv?: Readonly<Record<string, string>>;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly home?: string;
}

export interface ProviderRuntime {
  /** The session's runtime folder. */
  readonly dir: string;
  /** The variables the runner is started with: its temp, cache and (Claude) config folders. */
  readonly env: Readonly<Record<string, string>>;
  /** The provider's real roots: read-only to the runner. */
  readonly readOnly: readonly string[];
  /** Everything the runner may write: the session's folder and the provider's narrow writable subfolders. */
  readonly readWrite: readonly string[];
  /** Writes the session's ToolServer token into its 0600 file; the path relay-mcp is told (`RELAY_TOOL_TOKEN_FILE`). */
  writeToolToken(token: string): string;
  /** Removes the session's folder; safe to call more than once. */
  dispose(): void;
}

/** Where runtime folders go when none is configured: `RELAY_RUNTIME_DIR`, else a per-user folder under the temp dir. */
export function defaultRuntimeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.RELAY_RUNTIME_DIR;
  if (configured !== undefined && configured !== '') return configured;
  return join(tmpdir(), `relay-runtime-${process.getuid?.() ?? 'user'}`);
}

/** `root`, made 0700 when missing; refused when it is a symlink or another user's folder. */
function ensurePrivateDir(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory()) throw new Error(`runtime root ${root} is not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new Error(`runtime root ${root} belongs to another user`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`runtime root ${root} is open to other users (mode ${(stat.mode & 0o777).toString(8)})`);
}

const SAFE_SEGMENT = /[^A-Za-z0-9_.-]/g;

/** Claude's real config root and the `.claude.json` it keeps its mutable state in. */
function claudeRoots(launchEnv: Readonly<Record<string, string>>, hostEnv: NodeJS.ProcessEnv, home: string): { root: string; state: string } {
  const configured = launchEnv.CLAUDE_CONFIG_DIR ?? hostEnv.CLAUDE_CONFIG_DIR;
  if (configured !== undefined && configured !== '') return { root: configured, state: join(configured, '.claude.json') };
  return { root: join(home, '.claude'), state: join(home, '.claude.json') };
}

/** Makes the session's `CLAUDE_CONFIG_DIR` in `dir`: the mutable state copied in, the rest linked from the real root. */
function provisionClaude(dir: string, root: string, state: string): { readWrite: string[] } {
  mkdirSync(dir, { mode: 0o700 });
  if (existsSync(state)) {
    copyFileSync(state, join(dir, '.claude.json'), constants.COPYFILE_EXCL);
  }
  const readWrite: string[] = [];
  if (!existsSync(root)) return { readWrite };
  // transcripts must persist for a resumed chat: made in the real root once, then linked
  try {
    mkdirSync(join(root, 'projects'), { recursive: true, mode: 0o700 });
  } catch {
    // a root Relay may not write: the session's transcripts then stay in its own folder, and resume starts anew
  }
  for (const name of CLAUDE_LINKED) {
    const target = join(root, name);
    if (!existsSync(target)) continue;
    symlinkSync(target, join(dir, name));
    if ((CLAUDE_WRITABLE as readonly string[]).includes(name)) readWrite.push(target);
  }
  return { readWrite };
}

/**
 * Makes session `sessionId`'s runtime folder under `root`. Throws when it cannot be made safely; whatever was made is
 * removed first.
 */
export function provisionProviderRuntime(options: ProviderRuntimeOptions): ProviderRuntime {
  const { root, sessionId, providerKey } = options;
  const launchEnv = options.launchEnv ?? {};
  const hostEnv = options.hostEnv ?? process.env;
  const home = options.home ?? hostEnv.HOME ?? homedir();
  ensurePrivateDir(root);
  const dir = join(root, `${sessionId.replace(SAFE_SEGMENT, '_').slice(0, 64)}-${randomBytes(6).toString('hex')}`);
  mkdirSync(dir, { mode: 0o700 });
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    // `rmSync` removes links, never what they point at: the provider's real root is untouched
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const tmp = join(dir, 'tmp');
    const cache = join(dir, 'cache');
    mkdirSync(tmp, { mode: 0o700 });
    mkdirSync(cache, { mode: 0o700 });
    const env: Record<string, string> = { TMPDIR: tmp, TMP: tmp, TEMP: tmp, XDG_CACHE_HOME: cache };
    const readOnly: string[] = [];
    const readWrite: string[] = [dir];
    if (providerKey === 'claude') {
      const { root: claudeRoot, state } = claudeRoots(launchEnv, hostEnv, home);
      const config = join(dir, 'claude');
      readWrite.push(...provisionClaude(config, claudeRoot, state).readWrite);
      readOnly.push(claudeRoot);
      env.CLAUDE_CONFIG_DIR = config;
    }
    const tokenFile = join(dir, 'tool-token');
    return {
      dir, env, readOnly, readWrite, dispose,
      writeToolToken(token: string): string {
        writeFileSync(tokenFile, token, { mode: 0o600, flag: 'w' });
        return tokenFile;
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/**
 * relay-mcp's ToolServer token: read once from the 0600 file `RELAY_TOOL_TOKEN_FILE` names (never a link, never a file
 * others may read) and closed, so it is never in any process's environment. `RELAY_TOOL_TOKEN` itself is read only
 * when `RELAY_MCP_STANDALONE=1` (a bridge started by hand or in a test). Null when there is no usable token.
 */
export function readToolToken(env: NodeJS.ProcessEnv): string | null {
  const file = env[TOOL_TOKEN_FILE_VAR];
  if (file !== undefined && file !== '') {
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return null;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4096) return null;
      const buffer = Buffer.alloc(stat.size);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      const token = buffer.subarray(0, read).toString('utf8').trim();
      return token === '' ? null : token;
    } finally {
      closeSync(fd);
    }
  }
  if (env.RELAY_MCP_STANDALONE === '1' && env.RELAY_TOOL_TOKEN) return env.RELAY_TOOL_TOKEN;
  return null;
}
