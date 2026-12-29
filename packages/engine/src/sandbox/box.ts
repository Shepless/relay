// One job's OS safety box: every filesystem rule lives here. A box hides the real Home, Relay's data root and other
// projects; gives the job a per-project scratch Home and a per-launch temp folder; and leaves Git native (no wrapper,
// no shadow GIT_DIR). Git folders come only from Relay's own worktree records, never from a `.git` the job can rewrite.
import { accessOf, PROVIDER_HOME_ENTRIES, type SandboxPolicy } from '@relay-v3/contract';
import { isExecutableFile } from '@relay-v3/storage/cdp';
import { effectivePolicy, realSandboxHost, sandboxLauncher, type SandboxHost } from '@relay-v3/storage/sandbox';
import { closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';

/** Fixed per engine or worker and project. */
export interface BoxSite {
  /** The project's writable scratch Home (`HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`). */
  readonly homeDir: string;
  /** Relay-owned, never job-writable: each launch's temp folder is made here. */
  readonly tempRoot: string;
  /** Relay-owned read-only git config the job sees as `GIT_CONFIG_GLOBAL`; kept outside the scratch Home. */
  readonly gitConfigPath: string;
  readonly gitIdentity?: { readonly name?: string; readonly email?: string };
  readonly realHome: string;
  /** Relay's data root: databases, secrets, every project's records. Hidden except what a job is granted. */
  readonly dataRoot: string;
  /** The databases and secrets inside the data root: always hidden, and nothing extra may be granted in or around them. */
  readonly secretRoots: readonly string[];
  /** This project's own session runtime folder: the only place under the data root (or Home) an extra grant may be. */
  readonly sessionRoot: string;
  /** More hidden folders, such as other projects' checkouts. */
  readonly protect: readonly string[];
  /** Always read-only: `$RELAY_TOOLS`, Relay's program folder, Node. */
  readonly read: readonly string[];
  /** This project's own `records/` and `uploads/`: read-only for AI steps. */
  readonly projectRecords: readonly string[];
  /** The host's own environment: the only place (with `BoxPlace.subscriptionEnv`) sign-in override variables are read from. */
  readonly hostEnv: NodeJS.ProcessEnv;
}

/** One launch. */
export interface BoxPlace {
  readonly workDir: string;
  readonly writable: boolean;
  /** A writable folder that is not a worktree (for example a merge or setup staging area); Git is then read-only. */
  readonly stagingDir?: string;
  /** Git stays read-only even though `workDir` is writable (a project command in a worktree: it never commits). */
  readonly gitReadOnly?: boolean;
  /** From Relay's worktree records. `branch` is null for a look clone or main-checkout step. */
  readonly git?: { readonly commonDir: string; readonly worktreeDir: string; readonly branch: string | null };
  /** An AI step's tool; one without a known sign-in entry runs unboxed. */
  readonly provider?: string;
  /** The AI program as resolved on this machine (it may live under the hidden Home). */
  readonly executable?: string;
  /** The AI subscription's own launch env (trusted), never the project's env. */
  readonly subscriptionEnv?: Readonly<Record<string, string>>;
  /** Private directories created by Relay for this launch under sessionRoot, independent of requested grants. */
  readonly sessionDirs?: readonly string[];
  readonly extraRead?: readonly string[];
  readonly extraWrite?: readonly string[];
}

export interface JobBox {
  readonly boxed: true;
  readonly host: SandboxHost;
  /** Canonical targets that no explicit grant may reopen, even below an otherwise readable folder. */
  readonly privateRoots: readonly string[];
  /** Already effective: resolved, with the OS's own writable folders added. */
  readonly policy: SandboxPolicy;
  /** Set over the job's environment; an undefined value removes the variable. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** `[target, link]` sign-in links the launch preamble makes inside the scratch Home. */
  readonly links: ReadonlyArray<readonly [string, string]>;
  /** Removes the launch's temp folder; safe to call twice, never throws. */
  release(): void;
}

const SLICE_BRANCH = /^relay\/([\w][\w.-]*)\/[\w][\w.-]*$/;
const SAFE_ENV = /^(?:PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TERM|COLORTERM|NO_COLOR|FORCE_COLOR|CI|USER|LOGNAME|SHELL|NODE_ENV|NODE_OPTIONS|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE)$/;
const PROXY_ENV = /^(?:http_proxy|https_proxy|all_proxy|no_proxy)$/i;
/** The only Relay variables a job inherits: where its tools are, and what a check is scoped to. */
const RELAY_HINTS: ReadonlySet<string> = new Set(['RELAY_TOOLS', 'RELAY_CHANGED_FILES', 'RELAY_VERSION']);
/** Credential folders and files under Home that no sign-in grant may lie in or contain, compared by canonical target. */
const HOME_CREDENTIALS = [
  '.ssh', '.gnupg', '.aws', '.azure', '.config/gcloud', '.kube', '.docker', '.netrc', '.git-credentials', '.gitconfig',
  '.config/git', '.config/gh', '.npmrc', '.pypirc', '.password-store', 'Library/Keychains',
] as const;

const inside = (root: string, path: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

function canonical(path: string, host: SandboxHost): string {
  const full = resolve(path);
  return host.realpath(full) ?? full;
}

const overlaps = (a: string, b: string): boolean => inside(a, b) || inside(b, a);

/** The folders an extra grant may neither sit in nor contain, by kind; every one compared canonically. */
function extraForbidden(site: BoxSite, place: BoxPlace, write: boolean): string[] {
  const hidden = [...site.protect, site.tempRoot];
  const readOnly = [site.gitConfigPath, ...site.projectRecords, ...site.read, ...(place.git === undefined ? [] : [place.git.commonDir])];
  return write ? [...hidden, ...readOnly] : hidden;
}

/**
 * An absolute extra folder that overlaps none of `forbidden` nor any secret root, and lies either in this project's
 * session runtime folder (a session's own files) or outside both the data root and Home (a recipe's link target);
 * anything else, such as another project's runtime folder or a folder of the owner's Home, is a caller's mistake.
 */
function checkedGrant(path: string, site: BoxSite, sessionDirs: readonly string[], forbidden: readonly string[], host: SandboxHost): string {
  if (!isAbsolute(path)) throw new Error(`The safety box refused a relative folder: ${path}`);
  const real = canonical(path, host);
  if (site.secretRoots.some((secret) => overlaps(canonical(secret, host), real))) {
    throw new Error(`The safety box refused ${path}: it holds or sits inside Relay's databases or secrets`);
  }
  // one session's folder inside it, never the whole runtime folder holding every session
  const sessions = canonical(site.sessionRoot, host);
  const ownSession = sessionDirs.some((dir) => {
    const target = host.realpath(dir);
    return target !== null && dirname(target) === sessions && target === join(sessions, basename(dir)) && inside(target, real);
  });
  const elsewhere = ![site.dataRoot, site.realHome, site.sessionRoot].some((root) => overlaps(canonical(root, host), real) || overlaps(resolve(root), resolve(path)));
  if (!(ownSession || elsewhere) || forbidden.some((root) => overlaps(canonical(root, host), real))) {
    throw new Error(`The safety box refused ${path}: it overlaps a folder jobs must not see or change`);
  }
  return real;
}

/** Where `provider` keeps its sign-in under Home on `platform`. */
function entriesOf(provider: string, platform: NodeJS.Platform): readonly string[] {
  const spec = PROVIDER_HOME_ENTRIES[provider as keyof typeof PROVIDER_HOME_ENTRIES];
  return platform === 'darwin' && spec.darwinEntries ? spec.darwinEntries : spec.entries;
}

/** Keep host profiles hidden even when a subscription overrides the same variable. */
function signInPaths(site: BoxSite, place: BoxPlace, host: SandboxHost, except?: string): string[] {
  return Object.entries(PROVIDER_HOME_ENTRIES).filter(([name]) => name !== except).flatMap(([name, spec]) => {
    const key = spec.envVar;
    const moved = key === undefined ? [] : [site.hostEnv[key], place.subscriptionEnv?.[key]];
    const overrides = moved.filter((path): path is string => !!path && isAbsolute(path) && !inside(canonical(path, host), canonical(site.realHome, host)));
    return [...entriesOf(name, host.platform).map((entry) => join(site.realHome, entry)), ...overrides];
  });
}

function credentials(site: BoxSite): string[] {
  return HOME_CREDENTIALS.map((entry) => join(site.realHome, entry));
}

/**
 * An AI tool's sign-in: the folders it writes (token refreshes, transcripts), the links into the scratch Home that lead
 * to them, and its override variable. A validated override (from trusted env only) is granted and passed as its
 * variable rather than linked, so the shared scratch Home never keeps a link that only one launch was granted.
 */
function signIn(site: BoxSite, place: BoxPlace, provider: string, host: SandboxHost) {
  const spec = PROVIDER_HOME_ENTRIES[provider as keyof typeof PROVIDER_HOME_ENTRIES];
  const trusted = { ...site.hostEnv, ...place.subscriptionEnv };
  const raw = spec.envVar === undefined ? undefined : trusted[spec.envVar];
  const override = raw !== undefined && isAbsolute(raw) ? canonical(raw, host) : undefined;
  const forbidden = [
    site.dataRoot, site.homeDir, site.tempRoot, site.gitConfigPath, ...site.secretRoots, ...site.protect, ...site.projectRecords,
    ...credentials(site), ...signInPaths(site, place, host, provider),
  ].map((root) => canonical(root, host));
  const allowed = (target: string) => !inside(target, canonical(site.realHome, host)) && !forbidden.some((root) => overlaps(root, target));
  const usable = override !== undefined && allowed(override);
  const write: string[] = usable ? [override] : [];
  const links: Array<readonly [string, string]> = [];
  entriesOf(provider, host.platform).forEach((entry, i) => {
    if (i === 0 && usable) return;
    const target = host.realpath(join(site.realHome, entry));
    if (target === null || !allowed(target)) return;
    write.push(target);
    links.push([target, join(site.homeDir, entry)]);
  });
  return { write, links, envVar: spec.envVar, envValue: usable ? override : undefined };
}

/** Where a job may touch the repository: native Git, narrowed to this worktree's own branch folder. */
function gitGrants(place: BoxPlace): { read: string[]; write: string[] } {
  const git = place.git;
  if (git === undefined) return { read: [], write: [] };
  const lookOnly = !place.writable || place.stagingDir !== undefined || place.gitReadOnly === true;
  if (lookOnly) return { read: [git.commonDir, git.worktreeDir], write: [] };
  const write = [join(git.commonDir, 'objects'), git.worktreeDir];
  const slice = git.branch === null ? null : SLICE_BRANCH.exec(git.branch)?.[1];
  if (slice !== undefined && slice !== null && slice !== '..') {
    for (const base of [join(git.commonDir, 'refs', 'heads', 'relay'), join(git.commonDir, 'logs', 'refs', 'heads', 'relay')]) {
      mkdirSync(join(base, slice), { recursive: true });
      write.push(join(base, slice));
    }
  }
  return { read: [git.commonDir], write };
}

function quoted(value: string): string {
  return `"${value.replace(/[\r\n]/g, ' ').replace(/[\\"]/g, '\\$&')}"`;
}

/** Relay's own git config, replaced atomically only when its content changes. */
function writeGitConfig(site: BoxSite): void {
  const { name, email } = site.gitIdentity ?? {};
  const user = [name === undefined ? '' : `\tname = ${quoted(name)}\n`, email === undefined ? '' : `\temail = ${quoted(email)}\n`].join('');
  const text = `[safe]\n\tdirectory = *\n${user === '' ? '' : `[user]\n${user}`}`;
  try {
    if (readFileSync(site.gitConfigPath, 'utf8') === text) return;
  } catch { /* missing or unreadable: written below */ }
  mkdirSync(join(site.gitConfigPath, '..'), { recursive: true, mode: 0o700 });
  const next = `${site.gitConfigPath}.${process.pid}.tmp`;
  writeFileSync(next, text, { mode: 0o444 });
  renameSync(next, site.gitConfigPath);
}

/** The one folder a job may write besides its Home: a staging area, else the worktree of a build. */
const writableWork = (place: BoxPlace): string[] => (place.stagingDir !== undefined ? [place.stagingDir] : place.writable ? [place.workDir] : []);

/** The protect, read and write roots of one launch, before the OS's own folders are added. */
function policyRoots(
  site: BoxSite, place: BoxPlace,
  parts: { privateRoots: readonly string[]; tmp: string; git: { read: string[]; write: string[] }; ai: ReturnType<typeof signIn> | undefined; extraRead: string[]; extraWrite: string[] },
): SandboxPolicy {
  const lookOnly = !place.writable || place.stagingDir !== undefined;
  return {
    protect: [site.realHome, site.dataRoot, site.sessionRoot, ...parts.privateRoots, ...site.protect],
    read: [...site.read, site.gitConfigPath, ...parts.git.read, ...parts.extraRead, ...(lookOnly ? [place.workDir] : []), ...(parts.ai === undefined ? [] : site.projectRecords)],
    write: [site.homeDir, parts.tmp, ...(parts.ai?.write ?? []), ...parts.git.write, ...parts.extraWrite, ...writableWork(place)],
  };
}

/** Only a job's own worktree program may be writable. A host program must remain read-only. */
function withProgram(policy: SandboxPolicy, place: BoxPlace, host: SandboxHost): SandboxPolicy {
  const real = place.executable === undefined ? null : host.realpath(place.executable);
  if (real === null || writableWork(place).some((root) => inside(canonical(root, host), real))) return policy;
  return { ...policy, read: [...policy.read, real] };
}

/** What a box sets over a job's environment; an undefined value removes the variable. */
function boxEnv(site: BoxSite, tmp: string, ai: ReturnType<typeof signIn> | undefined): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    HOME: site.homeDir, XDG_CACHE_HOME: join(site.homeDir, '.cache'), XDG_DATA_HOME: join(site.homeDir, '.local', 'share'),
    TMPDIR: tmp, TMP: tmp, TEMP: tmp, GIT_CONFIG_GLOBAL: site.gitConfigPath, RELAY_SANDBOX: '1', SSH_AUTH_SOCK: undefined,
  };
  if (ai?.envVar !== undefined) env[ai.envVar] = ai.envValue;
  return env;
}

/**
 * The box for one launch, or `{ boxed: false, reason }` for an AI tool Relay has no sign-in entry for. That check comes
 * first: nothing is created on disk for a launch that will run unboxed. Throws on a refused extra grant, leaving no
 * temp folder behind.
 */
export function openBox(site: BoxSite, place: BoxPlace, host: SandboxHost = realSandboxHost): JobBox | { readonly boxed: false; readonly reason: string } {
  const provider = place.provider;
  if (provider !== undefined && !Object.hasOwn(PROVIDER_HOME_ENTRIES, provider)) {
    return { boxed: false, reason: `Relay has no sign-in entry for the AI tool "${provider}", so its steps run outside the safety box` };
  }
  const extraRead = (place.extraRead ?? []).map((path) => checkedGrant(path, site, place.sessionDirs ?? [], extraForbidden(site, place, false), host));
  const extraWrite = (place.extraWrite ?? []).map((path) => checkedGrant(path, site, place.sessionDirs ?? [], extraForbidden(site, place, true), host));
  mkdirSync(site.homeDir, { recursive: true, mode: 0o700 });
  if (lstatSync(site.homeDir).isSymbolicLink()) throw new Error(`The safety box Home ${site.homeDir} is a link`);
  mkdirSync(site.tempRoot, { recursive: true, mode: 0o700 });
  writeGitConfig(site);
  const git = gitGrants(place);
  const ai = provider === undefined ? undefined : signIn(site, place, provider, host);
  const profiles = signInPaths(site, place, host).map((path) => canonical(path, host)).filter((path) => !ai?.write.includes(path));
  const privateRoots = [...site.secretRoots, ...credentials(site), ...profiles].flatMap((path) => host.realpath(path) ?? []);
  const tmp = mkdtempSync(join(site.tempRoot, 'job-'));
  let policy: SandboxPolicy;
  try {
    const effective = effectivePolicy(policyRoots(site, place, { privateRoots, tmp, git, ai, extraRead, extraWrite }), host);
    policy = ai === undefined ? effective : withProgram(effective, place, host);
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
  let released = false;
  return {
    boxed: true, host, privateRoots, policy, env: boxEnv(site, tmp, ai), links: ai?.links ?? [],
    release() {
      if (released) return;
      released = true;
      try { rmSync(tmp, { recursive: true, force: true }); } catch (error) { console.error(`relay-engine: removing the safety box temp folder ${tmp}:`, error); }
    },
  };
}

/** Where one project command (a check, an install, a tool setup script) runs; it is never an AI step, so no sign-in is granted. */
export interface CommandPlace {
  readonly workDir: string;
  /** The checkout or worktree holding `workDir`: its Git is readable, never writable. */
  readonly root: string;
  /**
   * A separate folder the command writes instead of `root` (a tool setup script's staging folder); `root` is then
   * read-only. Without it a worktree's `root` is writable and the main checkout stays read-only.
   */
  readonly stagingDir?: string;
}

/** Opens one launch's box; the command runner releases it when the run is over. */
export type CommandBoxer = (place: CommandPlace) => JobBox | undefined;

/** Resolves once per use to the boxer, or undefined when the project's switch is off or this host cannot enforce a box. */
export type CommandBoxFactory = () => Promise<CommandBoxer | undefined>;

/** At start: removes every launch temp folder an earlier process left in `tempRoot`. Never throws. */
export function sweepBoxTemp(tempRoot: string): void {
  try {
    for (const name of readdirSync(tempRoot)) rmSync(join(tempRoot, name), { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`relay-engine: sweeping safety box temp folders in ${tempRoot}:`, error);
  }
}

/** Runs inside the box: the OS enforces what it may touch, so a symlink a job planted in its Home cannot lead outside. */
const PREAMBLE = 'mkdir -p "$XDG_CACHE_HOME" "$XDG_DATA_HOME" 2>/dev/null; while [ "$1" != -- ]; do { [ -e "$2" ] || [ -L "$2" ] || { mkdir -p "${2%/*}" && ln -s "$1" "$2"; }; } 2>/dev/null; shift 2; done; shift; exec "$@"';

type Command = { file: string; args: readonly string[]; env: NodeJS.ProcessEnv };

interface Launch {
  /** The job's own program, before any wrapper: checked for visibility when the box is enforced. */
  readonly file: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** Variables the job was explicitly given: kept as they are. Every other variable is treated as inherited. */
  readonly authorized?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * Wraps the program (containment's `nice`/`taskset` and concurrency caps) over the environment the box lets in, so
   * what it derives from that environment never carries a dropped variable. Called exactly once, after every check.
   */
  readonly wrap?: ((file: string, args: readonly string[], env: NodeJS.ProcessEnv) => Command) | undefined;
}

/** Whether inherited variable `key` is one a box carries into a job: an explicit allowlist, credential-free proxies only. */
const safeAmbient = (key: string, value: string): boolean =>
  SAFE_ENV.test(key) || RELAY_HINTS.has(key) || (PROXY_ENV.test(key) && !value.includes('@'));

/**
 * Preserve explicit paths for native script argv. For bare names find the first executable regular file in `path`'s
 * folders, an empty or relative folder counting from `cwd`; null when none is (or `path` is unset).
 */
export function findProgram(name: string, cwd: string, path: string | undefined): string | null {
  if (name.includes('/') || name.includes(sep)) return name;
  if (path === undefined) return null;
  return path.split(delimiter).map((folder) => resolve(cwd, folder, name)).find((file) => isExecutableFile(file)) ?? null;
}

/** The first line of regular file `file`, or null; never opens a FIFO or device, and never blocks. */
export function firstLine(file: string): string | null {
  try {
    if (!statSync(file).isFile()) return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(256);
      return buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0)).split('\n')[0] ?? '';
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The interpreter a `#!` line names (looking through `env`), or null. */
function interpreterOf(file: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
  const shebang = /^#!\s*(\S+)(?:\s+(?:-S\s+)?(\S+))?/.exec(firstLine(file) ?? '');
  if (shebang === null) return null;
  return shebang[1]?.endsWith('/env') ? findProgram(shebang[2] ?? '', cwd, env.PATH) : (shebang[1] ?? null);
}

/** The first hidden file a program needs to start (itself, or the interpreter its `#!` names), or null. */
function hiddenProgram(policy: SandboxPolicy, program: string, cwd: string, env: NodeJS.ProcessEnv, host: SandboxHost): string | null {
  const file = findProgram(program, cwd, env.PATH);
  if (file === null) return null;
  const interpreter = interpreterOf(resolve(cwd, file), cwd, env);
  const paths = interpreter === null ? [file] : [file, interpreter];
  return paths.map((path) => canonical(resolve(cwd, path), host)).find((real) => accessOf(policy, real) === 'none') ?? null;
}

/**
 * A hidden or read-only folder inside a writable one (a shared temp folder holding Relay's data, a host `TMPDIR` around
 * the checkout), or null. Neither Landlock nor Seatbelt can carve it back out, so such a layout is refused.
 */
function uncoveredRoot({ policy, privateRoots }: JobBox): string | null {
  const grants = [...policy.read, ...policy.write];
  for (const root of privateRoots) {
    const grant = grants.find((path) => overlaps(path, root));
    if (grant !== undefined) return `${root} (overlapping the grant for ${grant})`;
  }
  for (const root of [...policy.protect, ...policy.read]) {
    const writer = policy.write.find((write) => inside(write, root));
    if (writer !== undefined) return `${root} (inside the writable ${writer})`;
  }
  return null;
}

/** What a box lets in of `launch.env`: inherited variables outside the allowlist dropped, the job's own kept. */
function jobInput(launch: Launch): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(launch.env)) {
    const given = launch.authorized !== undefined && Object.hasOwn(launch.authorized, key);
    if (value !== undefined && (given || safeAmbient(key, value))) env[key] = value;
  }
  return env;
}

const unwrapped = (file: string, args: readonly string[], env: NodeJS.ProcessEnv): Command => ({ file, args, env });

/**
 * `launch` as it must be spawned inside `box`. On a host that cannot enforce a box the launch is only wrapped, its
 * environment untouched (no Home or temp swap, no `RELAY_SANDBOX`). Otherwise inherited variables outside an allowlist
 * are dropped (credentials, `SSH_AUTH_SOCK`, proxies carrying a password) before the wrapper sees them, anything the job
 * was given explicitly is kept, and the box's variables are set over the result. Throws (`The safety box ...`), before
 * wrapping, when the box cannot hold: a protected folder under a writable one, or a hidden program.
 */
export function boxedLaunch(box: JobBox, launch: Launch, host: SandboxHost = box.host): Command {
  const wrap = launch.wrap ?? unwrapped;
  const render = sandboxLauncher(host);
  if (render === null) return wrap(launch.file, launch.args, launch.env);
  const uncovered = uncoveredRoot(box);
  if (uncovered !== null) throw new Error(`The safety box cannot keep ${uncovered} out of reach. Move the protected path outside the conflicting grant.`);
  const hidden = hiddenProgram(box.policy, launch.file, launch.cwd, launch.env, host);
  if (hidden !== null) throw new Error(`The safety box hides ${hidden}, which this job needs to start. Install it where jobs can read it, or turn the safety box off.`);
  const inner = wrap(launch.file, launch.args, jobInput(launch));
  const env: NodeJS.ProcessEnv = { ...inner.env };
  for (const [key, value] of Object.entries(box.env)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return render(box.policy, '/bin/sh', ['-c', PREAMBLE, 'relay-box', ...box.links.flat(), '--', inner.file, ...inner.args], env);
}
