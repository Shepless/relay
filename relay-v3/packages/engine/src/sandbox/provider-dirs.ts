// Each runner session's own runtime folder (M42 Decision #2): the provider's roots (`~/.claude`, `~/.codex`, ...) stay
// read-only, never opened up with a sticky-bit `1770`, and everything a runner must write lives in narrow folders made
// for it alone and removed when it exits:
//
//   <root>/<session>-<random>/      0700, the session's runtime grant
//     tmp/                          TMPDIR, TMP, TEMP
//     cache/                        XDG_CACHE_HOME
//     claude/                       CLAUDE_CONFIG_DIR (Claude only): its mutable `.claude.json`, its sign-in
//                                   (`.credentials.json`) and its `settings.json` / `CLAUDE.md` copied in, never linked;
//                                   only its transcripts (`projects/`) are linked from the real root
//     tool-token-<random>           0600: the session's ToolServer token, read once and unlinked by relay-mcp
//
// Nothing the runner can write reaches the real root except its transcripts (`projects/`, the one narrow writable
// subfolder it keeps there, for resume) and a refreshed sign-in, which the engine itself copies back on disposal
// (`syncBack`) after checking it is a JSON object. Hooks, agents, commands, skills and plugins are not carried into a
// session at all until the Landlock slice can enforce `readOnly` on the real root: a link to them would let a runner
// write through it into the real root (hook or settings poisoning, a look-only to builder escalation).
//
// Option B (runners as `relay-agent`, `launch.ts`): the session folder is handed over through the shared group
// (`handoff`, group `relay-agent`, under a root both UIDs reach, `RELAY_RUNTIME_DIR` or `AGENT_WORK_ROOT/.runtime`):
// the root and the session folder are 2710 (the group may pass through but never list them, so no runner can find a
// sibling session's folder or token file), what the runner writes in (tmp/, cache/, claude/) is 2770, and the token
// file 0640 under an unguessable name. relay-mcp then trusts a 0640 token file only of its own group and owned by the
// engine's UID it is told (`RELAY_TOOL_TOKEN_SHARED=<uid>`). Claude still gets a session `CLAUDE_CONFIG_DIR`, a writable
// copy of `relay-agent`'s own sign-in, state and settings made as `relay-agent` (`agentFiles`: the engine's UID cannot
// read that home), and a refreshed sign-in goes back the same way; Landlock keeps `relay-agent`'s real roots read-only.
//
// Besides its own folder, a session may write only a provider's narrow runtime paths (`PROVIDER_RUNTIME_PATHS`), each
// granted only when it already exists: the rest of every provider root (`PROVIDER_ROOTS`) stays read-only under Landlock.
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, constants, type Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** The variable relay-mcp finds the session's token file in. */
export const TOOL_TOKEN_FILE_VAR = 'RELAY_TOOL_TOKEN_FILE';
/**
 * Set to the engine's UID for a relay-mcp that runs as another UID (Option B): it then trusts a 0640 file of its own
 * group owned by exactly that UID.
 */
export const TOOL_TOKEN_SHARED_VAR = 'RELAY_TOOL_TOKEN_SHARED';

/** Each provider's roots under the home (or `CLAUDE_CONFIG_DIR`): read-only to its runner, where they exist. */
const PROVIDER_ROOTS: Readonly<Record<string, readonly string[]>> = {
  claude: ['.claude'],
  codex: ['.codex'],
  agy: ['.gemini', '.antigravity', '.agy'],
  gemini: ['.gemini'],
};
/** Every runner's shared package and tool caches under the home: read-only, its own `cache/` used instead. */
const SHARED_ROOTS: readonly string[] = ['.npm', '.cache'];
/**
 * The narrow runtime paths under the home a provider must write to keep working (its session logs, its sign-in when it
 * refreshes it): writable, and only when they already exist. Everything else in its roots stays read-only.
 */
const PROVIDER_RUNTIME_PATHS: Readonly<Record<string, readonly string[]>> = {
  codex: ['.codex/sessions', '.codex/log', '.codex/auth.json'],
  agy: ['.gemini/antigravity-cli/brain', '.gemini/oauth_creds.json'],
  gemini: ['.gemini/tmp', '.gemini/oauth_creds.json'],
};

/** What of Claude's real config root a session gets as a private copy: its sign-in and its settings. */
const CLAUDE_COPIED = ['.credentials.json', 'settings.json', 'CLAUDE.md'] as const;
/** What of Claude's real root a session's config links to (and so may write): its transcripts, for resume. */
const CLAUDE_LINKED = ['projects'] as const;
/** The copy a session may refresh and the engine copies back to the real root when the session ends. */
const CLAUDE_SYNCED = '.credentials.json';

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
  /**
   * Option B: the runner runs as another UID of group `gid`. The session folder is handed over (folders 2770, files
   * 0640, group `gid`), and Claude keeps its own config in its home: no `CLAUDE_CONFIG_DIR` copy is made.
   */
  readonly handoff?: { readonly gid: number; readonly agentFiles?: AgentFiles };
}

/**
 * File moves made as the runner's own user (Option B: `relay-agent`, through sudo, `launch.ts` `agentFileOps`), for its
 * home the engine's UID cannot read or write.
 */
export interface AgentFiles {
  /** Copies `source` (the runner's own) to the new file `dest` in a handed-over folder, mode 0660; false when it cannot. */
  copyIn(source: string, dest: string): boolean;
  /** Replaces the runner's own `dest` atomically with the bytes of the engine's `staged` (mode 0600); false on failure. */
  replace(staged: string, dest: string): boolean;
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
  /**
   * Writes the session's ToolServer token into a fresh 0600 file; the path relay-mcp is told (`RELAY_TOOL_TOKEN_FILE`).
   * relay-mcp unlinks it once read, so the engine writes it again before each request that starts a bridge.
   */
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

/**
 * `root`, made 0700 when missing (2710 of group `handoff.gid` under Option B); refused when it is a symlink, another
 * user's folder, or open to others (or readable or writable by its group: under Option B it may only pass through).
 */
function ensureRoot(root: string, handoff: ProviderRuntimeOptions['handoff']): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory()) throw new Error(`runtime root ${root} is not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new Error(`runtime root ${root} belongs to another user`);
  // passable but never listable by the group: no runner can find another session's folder in it
  if (handoff) handOver(root, handoff, 0o2710);
  const open = handoff ? 0o067 : 0o077;
  const mode = lstatSync(root).mode;
  if ((mode & open) !== 0) throw new Error(`runtime root ${root} is open to other users (mode ${(mode & 0o777).toString(8)})`);
}

/** Gives `path` to group `handoff.gid` with `mode` (Option B); a no-op when there is no handoff. */
function handOver(path: string, handoff: ProviderRuntimeOptions['handoff'], mode: number): void {
  if (!handoff) return;
  chownSync(path, -1, handoff.gid);
  chmodSync(path, mode);
}

/** A session folder: 0700, or 2770 of the handoff group. */
function makeDir(path: string, handoff: ProviderRuntimeOptions['handoff']): void {
  mkdirSync(path, { mode: 0o700 });
  handOver(path, handoff, 0o2770);
}

/** The provider's existing roots (read-only) and narrow runtime paths (writable) under `home`. */
function providerPaths(providerKey: string, home: string): { readOnly: string[]; readWrite: string[] } {
  const under = (names: readonly string[]) => names.map((name) => resolve(home, name)).filter((path) => existsSync(path));
  return {
    readOnly: under([...(PROVIDER_ROOTS[providerKey] ?? []), ...SHARED_ROOTS]),
    readWrite: under(PROVIDER_RUNTIME_PATHS[providerKey] ?? []),
  };
}

const SAFE_SEGMENT = /[^A-Za-z0-9_.-]/g;

/** Claude's real config root and the `.claude.json` it keeps its mutable state in. */
function claudeRoots(launchEnv: Readonly<Record<string, string>>, hostEnv: NodeJS.ProcessEnv, home: string): { root: string; state: string } {
  const configured = launchEnv.CLAUDE_CONFIG_DIR ?? hostEnv.CLAUDE_CONFIG_DIR;
  if (configured !== undefined && configured !== '') return { root: configured, state: join(configured, '.claude.json') };
  return { root: join(home, '.claude'), state: join(home, '.claude.json') };
}

/** A file's bytes, or null when it cannot be read. */
function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** Whether `bytes` is a JSON object: all a refreshed sign-in may be before it is copied back. */
function isJsonObject(bytes: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * Makes the session's `CLAUDE_CONFIG_DIR` in `dir`: the mutable state, sign-in and settings copied in, transcripts
 * linked. Returns the real root's writable subfolders and `syncBack`, which copies a refreshed sign-in back to the real
 * root (atomically, never through a link) so a token refresh in one session is not lost.
 */
function provisionClaude(dir: string, root: string, state: string): { readWrite: string[]; syncBack: () => void } {
  mkdirSync(dir, { mode: 0o700 });
  if (existsSync(state)) {
    copyFileSync(state, join(dir, '.claude.json'), constants.COPYFILE_EXCL);
  }
  const readWrite: string[] = [];
  const noSync = { readWrite, syncBack: () => undefined };
  if (!existsSync(root)) return noSync;
  for (const name of CLAUDE_COPIED) {
    const source = join(root, name);
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue;
    copyFileSync(source, join(dir, name), constants.COPYFILE_EXCL);
    chmodSync(join(dir, name), 0o600);
  }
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
    readWrite.push(target);
  }
  const real = join(root, CLAUDE_SYNCED);
  const copy = join(dir, CLAUDE_SYNCED);
  const original = readOrNull(copy);
  const syncBack = (): void => {
    if (original === null) return;
    const now = lstatSync(copy, { throwIfNoEntry: false })?.isFile() ? readOrNull(copy) : null;
    if (now === null || now.equals(original) || !isJsonObject(now)) return;
    const staged = `${real}.relay-${randomBytes(6).toString('hex')}`;
    try {
      writeFileSync(staged, now, { mode: 0o600, flag: 'wx' });
      renameSync(staged, real);
    } catch {
      rmSync(staged, { force: true });
    }
  };
  return { readWrite, syncBack };
}

/**
 * Option B's `CLAUDE_CONFIG_DIR` in `dir`: `relay-agent`'s own state, sign-in and settings copied in as `relay-agent`
 * (`files.copyIn`, mode 0660 so the engine, of its group, can read them back), transcripts kept in the session (resume
 * starts anew), and `syncBack` replacing its real sign-in with a refreshed one (a JSON object), as `relay-agent` again.
 */
function provisionAgentClaude(dir: string, root: string, state: string, handoff: NonNullable<ProviderRuntimeOptions['handoff']>): { syncBack: () => void } {
  makeDir(dir, handoff);
  const files = handoff.agentFiles;
  if (!files) return { syncBack: () => undefined };
  files.copyIn(state, join(dir, '.claude.json'));
  for (const name of CLAUDE_COPIED) files.copyIn(join(root, name), join(dir, name));
  const copy = join(dir, CLAUDE_SYNCED);
  const original = readOrNull(copy);
  const syncBack = (): void => {
    if (original === null) return;
    const now = lstatSync(copy, { throwIfNoEntry: false })?.isFile() ? readOrNull(copy) : null;
    if (now === null || now.equals(original) || !isJsonObject(now)) return;
    // the checked bytes, never the runner's file itself, go back: staged by the engine where relay-agent may read them
    const staged = join(dirname(dir), `.sync-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(staged, now, { mode: 0o600, flag: 'wx' });
      handOver(staged, handoff, 0o640);
      files.replace(staged, join(root, CLAUDE_SYNCED));
    } finally {
      rmSync(staged, { force: true });
    }
  };
  return { syncBack };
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
  const { handoff } = options;
  ensureRoot(root, handoff);
  const dir = join(root, `${sessionId.replace(SAFE_SEGMENT, '_').slice(0, 64)}-${randomBytes(6).toString('hex')}`);
  mkdirSync(dir, { mode: 0o700 });
  let disposed = false;
  let syncBack = (): void => undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    try {
      syncBack();
    } finally {
      // `rmSync` removes links, never what they point at: the provider's real root is untouched
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    handOver(dir, handoff, 0o2710);
    const tmp = join(dir, 'tmp');
    const cache = join(dir, 'cache');
    const npmCache = join(cache, 'npm');
    for (const folder of [tmp, cache, npmCache]) makeDir(folder, handoff);
    // npm (and so `npx`) keeps its cache in the session's own folder, never the read-only `~/.npm`
    const env: Record<string, string> = { TMPDIR: tmp, TMP: tmp, TEMP: tmp, XDG_CACHE_HOME: cache, npm_config_cache: npmCache };
    const paths = providerPaths(providerKey, home);
    const readOnly: string[] = [];
    const readWrite: string[] = [dir];
    if (providerKey === 'claude' && handoff) {
      // the runner's own config: its launch's CLAUDE_CONFIG_DIR, else its home's, never the engine's
      const { root: claudeRoot, state } = claudeRoots(launchEnv, {}, home);
      const config = join(dir, 'claude');
      syncBack = provisionAgentClaude(config, claudeRoot, state, handoff).syncBack;
      env.CLAUDE_CONFIG_DIR = config;
    } else if (providerKey === 'claude') {
      const { root: claudeRoot, state } = claudeRoots(launchEnv, hostEnv, home);
      const config = join(dir, 'claude');
      const claude = provisionClaude(config, claudeRoot, state);
      syncBack = claude.syncBack;
      readWrite.push(...claude.readWrite);
      readOnly.push(claudeRoot);
      env.CLAUDE_CONFIG_DIR = config;
    }
    const granted = { readOnly: [...new Set([...readOnly, ...paths.readOnly])], readWrite: [...readWrite, ...paths.readWrite] };
    let tokenFile: string | null = null;
    return {
      dir, env, ...granted, dispose,
      writeToolToken(token: string): string {
        // a fresh file each time, under a new unguessable name (under Option B the folder is unlistable to the
        // runners' group, so only the bridge told the name finds it): one left unread by an earlier bridge is removed
        if (tokenFile !== null) rmSync(tokenFile, { force: true });
        const file = join(dir, `tool-token-${randomBytes(16).toString('hex')}`);
        tokenFile = file;
        writeFileSync(file, token, { mode: 0o600, flag: 'wx' });
        handOver(file, handoff, 0o640);
        return file;
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/**
 * relay-mcp's ToolServer token: read once from the 0600 file `RELAY_TOOL_TOKEN_FILE` names (never a link, never a file
 * others may read or another user owns), then closed and unlinked, so it is in no process's environment and gone from
 * disk once the bridge holds it. `RELAY_TOOL_TOKEN` itself is read only when `RELAY_MCP_STANDALONE=1` (a bridge started
 * by hand or in a test). Null when there is no usable token.
 *
 * What this does and does not protect: the token is never in `/proc/<pid>/environ` (Gate 2), and it is on disk only
 * between the engine writing it and the bridge starting. Within that window a process of the engine's UID may still
 * read it (the session folder is 0700, so no other user can). Under Option B every runner is `relay-agent`: the root
 * and session folders are 2710 (the group cannot list them) and the file's name is random, so a sibling session's
 * runner cannot find it, and a bridge trusts only a 0640 file owned by the engine's UID it is given. A runner that
 * restarts its bridge mid-session finds no token and its relay tools fail until the session is started again; the
 * engine re-grants the file only before the requests it knows start a bridge (`session/new`, `session/load`).
 */
export function readToolToken(env: NodeJS.ProcessEnv): string | null {
  const file = env[TOOL_TOKEN_FILE_VAR];
  if (file !== undefined && file !== '') return readTokenFileOnce(file, sharedOwner(env[TOOL_TOKEN_SHARED_VAR]));
  if (env.RELAY_MCP_STANDALONE === '1' && env.RELAY_TOOL_TOKEN) return env.RELAY_TOOL_TOKEN;
  return null;
}

/** The engine UID a shared (Option B) token file must be owned by, or null when the file is not shared (or unparsable). */
function sharedOwner(value: string | undefined): number | null {
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
}

/**
 * Whether an open token file is one to trust: a small regular file with one link, private to and owned by this
 * process's user; or, when shared (Option B: `owner` is the engine's UID), exactly 0640, owned by `owner` and of this
 * process's own group. Nothing else of the group (a file another runner left, a link to one) is ever trusted.
 */
function isTrustedTokenFile(stat: Stats, owner: number | null): boolean {
  if (!stat.isFile() || stat.size > 4096 || stat.nlink !== 1) return false;
  const uid = process.getuid?.();
  if (owner !== null && stat.uid === owner && (stat.mode & 0o777) === 0o640) return stat.uid === uid || stat.gid === process.getgid?.();
  return (uid === undefined || stat.uid === uid) && (stat.mode & 0o077) === 0;
}

/** The token in `file`, which is then unlinked; null (and the file left alone) when it is not one to trust. */
function readTokenFileOnce(file: string, shared: number | null): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!isTrustedTokenFile(stat, shared)) return null;
    const buffer = Buffer.alloc(stat.size);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, read).toString('utf8').trim();
  } finally {
    closeSync(fd);
  }
  // single use: once read, the token is no longer on disk for anything else to find
  try {
    unlinkSync(file);
  } catch {
    // already gone (the session ended): the token read is still good until the engine revokes it
  }
  return text === '' ? null : text;
}
