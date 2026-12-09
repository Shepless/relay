// Each runner session's own runtime folder (M42 Decision #2): the provider's roots (`~/.claude`, `~/.codex`, ...) stay
// read-only, never opened up with a sticky-bit `1770`, and everything a runner must write lives in narrow folders made
// for it alone and removed when it exits:
//
//   <root>/<session>-<random>/      0700, the session's runtime grant
//     tmp/                          TMPDIR, TMP, TEMP
//     cache/                        XDG_CACHE_HOME (and `cache/npm` for npm_config_cache)
//     claude/                       CLAUDE_CONFIG_DIR (Claude): its mutable `.claude.json`, its sign-in
//                                   (`.credentials.json`) and its `settings.json` / `CLAUDE.md` copied in, never linked;
//                                   only its transcripts (`projects/`) are linked from the real root
//     codex/                        CODEX_HOME (Codex): its sign-in (`auth.json`), `config.toml` and `models_cache.json`
//                                   copied in, never linked, so Codex's sqlite state, history, logs and tmp files stay in
//                                   the session folder; only its transcripts (`sessions/`) are linked from the real root
//     token/                        0700 (Option B 2730): holds only the token file, so its bridge may unlink it
//       tool-token-<random>         0600: the session's ToolServer token, read once and unlinked by relay-mcp
//
// Nothing the runner can write reaches the real root except its transcripts (`projects/` or `sessions/`, the one narrow
// writable subfolder it keeps there, for resume) and a refreshed sign-in, which the engine itself copies back on disposal
// (`syncBack`) after checking it is a JSON object. Hooks, agents, commands, skills and plugins are not carried into a
// session at all until the Landlock slice can enforce `readOnly` on the real root: a link to them would let a runner
// write through it into the real root (hook or settings poisoning, a look-only to builder escalation).
//
// Option B (runners as `relay-agent`, `launch.ts`): the session folder is handed over through the shared group
// (`handoff`, group `relay-agent`, under a root both UIDs reach, `RELAY_RUNTIME_DIR` or `AGENT_WORK_ROOT/.runtime`):
// the root and the session folder are 2710 (the group may pass through but never list them, so no runner can find a
// sibling session's folder or token file), what the runner writes in (tmp/, cache/, claude/, codex/) is 2770, and the
// token file 0640 under an unguessable name in `token/`, 2730: the group may unlink it there (relay-mcp, as
// `relay-agent`, removes the token once read) but never list the folder. relay-mcp then trusts a 0640 token file only of its own group and owned by
// the engine's UID it is told (`RELAY_TOOL_TOKEN_SHARED=<uid>`). Claude and Codex still get session config dirs
// (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), writable copies of `relay-agent`'s own sign-in, state and settings made as
// `relay-agent` (`agentFiles`: the engine's UID cannot read that home), and a refreshed sign-in goes back the same way;
// Landlock keeps `relay-agent`'s real roots read-only.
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
 * The narrow runtime paths under the home a provider without a session config env var must write to keep working (its
 * conversations for resume, its logs, its sign-in when it refreshes it): writable, and only when they already exist.
 * Everything else in its roots (`settings.json`, `mcp/`, `builtin/`, `bin/`, ...) stays read-only.
 */
const PROVIDER_RUNTIME_PATHS: Readonly<Record<string, readonly string[]>> = {
  agy: [
    '.gemini/antigravity-cli/brain',
    '.gemini/antigravity-cli/conversations',
    '.gemini/antigravity-cli/annotations',
    '.gemini/antigravity-cli/cache',
    '.gemini/antigravity-cli/log',
    '.gemini/antigravity-cli/crashes',
    '.gemini/antigravity-cli/implicit',
    '.gemini/antigravity-cli/scratch',
    '.gemini/antigravity-cli/antigravity-oauth-token',
    '.gemini/oauth_creds.json',
  ],
  gemini: ['.gemini/tmp', '.gemini/oauth_creds.json'],
};

/** A provider whose config root can be pointed at a private per-session folder through an env var. */
interface IsolatedConfigSpec {
  readonly envVar: string;
  readonly dirName: string;
  /** Files under the real root copied in (never linked), so a runner cannot poison settings/config in the real root. */
  readonly copied: readonly string[];
  /** Subfolders of the real root linked in (and granted RW), so transcripts persist for resume. */
  readonly linked: readonly string[];
  /** Copied sign-in JSON file synced back atomically on disposal if refreshed. */
  readonly synced: string;
  /** Resolves the real config root and any extra file beside it (e.g. `~/.claude.json`) to copy in. */
  readonly resolve: (launchEnv: Readonly<Record<string, string>>, hostEnv: NodeJS.ProcessEnv, home: string) => ResolvedConfig;
}

interface ResolvedConfig {
  readonly root: string;
  readonly extraFiles: readonly (readonly [source: string, name: string])[];
}

const ISOLATED_CONFIGS: Readonly<Record<string, IsolatedConfigSpec>> = {
  claude: {
    envVar: 'CLAUDE_CONFIG_DIR',
    dirName: 'claude',
    copied: ['.credentials.json', 'settings.json', 'CLAUDE.md'],
    linked: ['projects'],
    synced: '.credentials.json',
    resolve(launchEnv, hostEnv, home) {
      const configured = launchEnv.CLAUDE_CONFIG_DIR ?? hostEnv.CLAUDE_CONFIG_DIR;
      if (configured !== undefined && configured !== '') {
        return { root: configured, extraFiles: [[join(configured, '.claude.json'), '.claude.json']] };
      }
      return { root: join(home, '.claude'), extraFiles: [[join(home, '.claude.json'), '.claude.json']] };
    },
  },
  codex: {
    envVar: 'CODEX_HOME',
    dirName: 'codex',
    copied: ['auth.json', 'config.toml', 'models_cache.json'],
    linked: ['sessions'],
    synced: 'auth.json',
    resolve(launchEnv, hostEnv, home) {
      const configured = launchEnv.CODEX_HOME ?? hostEnv.CODEX_HOME;
      const root = configured !== undefined && configured !== '' ? configured : join(home, '.codex');
      return { root, extraFiles: [] };
    },
  },
};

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

/** The most a sign-in file may be before it is copied back: anything larger is not a sign-in. */
const MAX_SIGN_IN_BYTES = 256 * 1024;

/**
 * `copy`'s bytes, opened without following a link and checked on the open descriptor (so a swap after the check
 * changes nothing): a regular file with one link (never a hard link to another file) of at most `MAX_SIGN_IN_BYTES`;
 * else null.
 */
function readSignInCopy(copy: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(copy, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SIGN_IN_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) return null;
      offset += read;
    }
    return readSync(fd, Buffer.allocUnsafe(1), 0, 1, offset) === 0 ? buffer : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The refreshed sign-in bytes when `copy` is still a safe regular file, changed from `original`, and a JSON object; else null. */
function readRefreshedSignIn(copy: string, original: Buffer | null): Buffer | null {
  if (original === null) return null;
  const now = readSignInCopy(copy);
  return now !== null && !now.equals(original) && isJsonObject(now) ? now : null;
}

/** Copies `source` into `dest` (mode 0600) only when `source` is a regular file (never following symlinks). */
function copyRegularFile(source: string, dest: string): void {
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) return;
  copyFileSync(source, dest, constants.COPYFILE_EXCL);
  chmodSync(dest, 0o600);
}

/**
 * Makes a session's isolated config dir (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) in `dir`: mutable state, sign-in and
 * settings copied in (never linked), transcripts linked. Returns the real root's writable subfolders and `syncBack`,
 * which copies a refreshed sign-in back to the real root (atomically, never through a link) so a token refresh in one
 * session is not lost.
 */
function provisionIsolatedConfig(dir: string, resolved: ResolvedConfig, spec: IsolatedConfigSpec): { readWrite: string[]; syncBack: () => void } {
  mkdirSync(dir, { mode: 0o700 });
  for (const [source, name] of resolved.extraFiles) copyRegularFile(source, join(dir, name));
  const readWrite: string[] = [];
  if (!existsSync(resolved.root)) return { readWrite, syncBack: () => undefined };
  for (const name of spec.copied) copyRegularFile(join(resolved.root, name), join(dir, name));
  // transcripts must persist for a resumed chat: made in the real root once, then linked
  for (const name of spec.linked) {
    const target = join(resolved.root, name);
    try {
      mkdirSync(target, { recursive: true, mode: 0o700 });
    } catch {
      // a root Relay may not write: the session's transcripts then stay in its own folder, and resume starts anew
    }
    if (!existsSync(target)) continue;
    symlinkSync(target, join(dir, name));
    readWrite.push(target);
  }
  const real = join(resolved.root, spec.synced);
  const copy = join(dir, spec.synced);
  const original = readOrNull(copy);
  const syncBack = (): void => {
    const now = readRefreshedSignIn(copy, original);
    if (now === null) return;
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
 * Option B's isolated config dir (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) in `dir`: `relay-agent`'s own state, sign-in
 * and settings copied in as `relay-agent` (`files.copyIn`, mode 0660 so the engine, of its group, can read them back),
 * transcripts kept in the session (resume starts anew), and `syncBack` replacing its real sign-in with a refreshed one
 * (a JSON object), as `relay-agent` again.
 */
function provisionAgentConfig(
  dir: string, resolved: ResolvedConfig, spec: IsolatedConfigSpec, handoff: NonNullable<ProviderRuntimeOptions['handoff']>,
): { syncBack: () => void } {
  makeDir(dir, handoff);
  const files = handoff.agentFiles;
  if (!files) return { syncBack: () => undefined };
  for (const [source, name] of resolved.extraFiles) files.copyIn(source, join(dir, name));
  for (const name of spec.copied) files.copyIn(join(resolved.root, name), join(dir, name));
  const copy = join(dir, spec.synced);
  const original = readOrNull(copy);
  const syncBack = (): void => {
    const now = readRefreshedSignIn(copy, original);
    if (now === null) return;
    // the checked bytes, never the runner's file itself, go back: staged by the engine where relay-agent may read them
    const staged = join(dirname(dir), `.sync-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(staged, now, { mode: 0o600, flag: 'wx' });
      handOver(staged, handoff, 0o640);
      files.replace(staged, join(resolved.root, spec.synced));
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
    const isolated = ISOLATED_CONFIGS[providerKey];
    if (isolated && handoff) {
      // the runner's own config: its launch's override, else its home's, never the engine's
      const resolved = isolated.resolve(launchEnv, {}, home);
      const config = join(dir, isolated.dirName);
      syncBack = provisionAgentConfig(config, resolved, isolated, handoff).syncBack;
      env[isolated.envVar] = config;
    } else if (isolated) {
      const resolved = isolated.resolve(launchEnv, hostEnv, home);
      const config = join(dir, isolated.dirName);
      const provisioned = provisionIsolatedConfig(config, resolved, isolated);
      syncBack = provisioned.syncBack;
      readWrite.push(...provisioned.readWrite);
      if (existsSync(resolved.root)) readOnly.push(resolved.root);
      env[isolated.envVar] = config;
    }
    const granted = { readOnly: [...new Set([...readOnly, ...paths.readOnly])], readWrite: [...readWrite, ...paths.readWrite] };
    // the token's own folder: under Option B the bridge (`relay-agent`) must unlink the file, which needs write on its
    // folder; 2730 lets the group remove (and pass) but never list, and nothing else of the session sits beside it
    const tokenDir = join(dir, 'token');
    mkdirSync(tokenDir, { mode: 0o700 });
    handOver(tokenDir, handoff, 0o2730);
    let tokenFile: string | null = null;
    return {
      dir, env, ...granted, dispose,
      writeToolToken(token: string): string {
        // a fresh file each time, under a new unguessable name (under Option B the folder is unlistable to the
        // runners' group, so only the bridge told the name finds it): one left unread by an earlier bridge is removed
        if (tokenFile !== null) rmSync(tokenFile, { force: true });
        const file = join(tokenDir, `tool-token-${randomBytes(16).toString('hex')}`);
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
