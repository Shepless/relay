// Whether and how one local AI delivery step runs inside the OS safety box. Everything filesystem-related lives in
// `box.ts`; this file only decides if a box applies (the project's switch AND a host that really enforces one) and
// describes the project's fixed site to it. Chats, pairing workspaces, previews and release commands never ask for one.
import type { Worktree } from '../git/worktrees';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { findProgram, openBox, type BoxSite, type CommandBoxFactory, type JobBox } from './box';

/** One AI step as its caller knows it: the box depends on the tool, where it works and whether it may write. */
interface BoxedStep {
  /** The runner's provider key (`claude`, `codex`, `agy`); a tool without a sign-in entry runs unboxed. */
  readonly provider: string;
  readonly workDir: string;
  /** Relay's own record of the step's worktree; null for the main checkout. */
  readonly worktree: Pick<Worktree, 'id' | 'branch'> | null;
  /** False for reviews and read-only main-checkout steps. */
  readonly writable: boolean;
  /** The subscription's own launch env, never merged with what the project prepared. */
  readonly subscriptionEnv: Readonly<Record<string, string>>;
}

/** What only the session knows once it has written its credential files. */
interface SessionBoxRequest {
  readonly command: string;
  readonly cwd: string;
  readonly sessionDirs: readonly string[];
}

/** Opens the launch's box once the session's own folders exist; undefined runs the tool unboxed. */
export type SessionBoxer = (request: SessionBoxRequest) => JobBox | undefined;

/** Null (not async work) for a project whose switch is off or a host that cannot enforce: nothing is set up then. */
export type BoxFactory = (step: BoxedStep) => Promise<SessionBoxer | undefined>;

export interface JobBoxDeps {
  /** The project's switch, read at each use (the engine reads its database; a worker is told per job). */
  readonly enabled: () => boolean;
  /** True where `repoDir` is a disposable checkout the jobs may write whole (a worker's run folder), not a main checkout kept read-only. */
  readonly ownCheckout?: boolean;
  readonly projectDir: string;
  readonly repoDir: string;
  readonly runtimeRoot: string;
  readonly recordsDir: string;
  /** Relay's data root: the folder holding `global.db` and every project's folder. */
  readonly dataRoot: string;
  /** Read-only folders every job needs: `$RELAY_TOOLS`, Relay's program folder, Node. */
  readonly read: readonly string[];
  /** Resolves true once this host is known to enforce a box (the cached `probeSandbox`). */
  readonly available: () => Promise<boolean>;
  readonly gitIdentity?: BoxSite['gitIdentity'];
  readonly realHome?: string;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly log?: (message: string) => void;
}

const SYSTEM_TEMP = ['/tmp', '/var/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];

const realOf = (path: string): string => {
  try { return realpathSync(path); } catch { return resolve(path); }
};
const within = (root: string, path: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** The folder holding the repository, hidden so other checkouts are out of reach; none when it is Home, a temp folder, or contains one. */
export function checkoutParent(repoDir: string, realHome: string): string[] {
  const parent = realOf(dirname(repoDir));
  const shared = [realHome, tmpdir(), ...SYSTEM_TEMP].map(realOf);
  return shared.some((root) => within(root, parent) || within(parent, root)) ? [] : [parent];
}

/**
 * Relay's recorded git folders for a step. A worktree's admin folder is derived from its record (Relay names each
 * worktree's folder by its id, so git names its admin folder the same), never from the `.git` link inside the folder
 * the job may rewrite.
 */
function gitOf(repoDir: string, worktree: BoxedStep['worktree']): NonNullable<Parameters<typeof openBox>[1]['git']> {
  const commonDir = join(repoDir, '.git');
  if (worktree === null) return { commonDir, worktreeDir: commonDir, branch: null };
  if (worktree.id === '' || worktree.id === '.' || worktree.id === '..' || basename(worktree.id) !== worktree.id) {
    throw new Error('The safety box refused a worktree whose recorded name is not a single folder name');
  }
  return { commonDir, worktreeDir: join(commonDir, 'worktrees', worktree.id), branch: worktree.branch };
}

/**
 * Read-only folders every boxed AI tool needs: Relay's own program folder, Node's install (by its real path, never `/`),
 * `$RELAY_TOOLS`, and the AI tool installs Relay manages under Home (`~/.relay/tools` or `$RELAY_INSTALL_DIR/tools`,
 * `~/.npm-global`). Folders that do not exist are dropped by the box.
 */
export function toolReadRoots(env: NodeJS.ProcessEnv, home: string, execPath: string, programDir: string): string[] {
  const nodeRoot = dirname(dirname(realOf(execPath)));
  return [
    programDir, ...(nodeRoot === dirname(nodeRoot) ? [] : [nodeRoot]), ...(env.RELAY_TOOLS ? [env.RELAY_TOOLS] : []),
    join(env.RELAY_INSTALL_DIR || join(home, '.relay'), 'tools'), join(home, '.npm-global'),
  ];
}

/** The owner's git name and email, read once; either may be absent. */
export function readGitIdentity(): BoxSite['gitIdentity'] {
  const get = (key: string): string | undefined => {
    try { return execFileSync('git', ['config', '--get', key], { encoding: 'utf8', timeout: 5_000 }).trim() || undefined; } catch { return undefined; }
  };
  const name = get('user.name');
  const email = get('user.email');
  return { ...(name === undefined ? {} : { name }), ...(email === undefined ? {} : { email }) };
}

function boxSiteOf(deps: JobBoxDeps, extraRecords: readonly string[] = []): BoxSite {
  const { projectDir, repoDir } = deps;
  const realHome = deps.realHome ?? homedir();
  return {
    homeDir: join(projectDir, 'sandbox', 'home'), tempRoot: boxTempRoot(projectDir), gitConfigPath: join(projectDir, 'sandbox', 'gitconfig'),
    ...(deps.gitIdentity === undefined ? {} : { gitIdentity: deps.gitIdentity }),
    realHome, dataRoot: deps.dataRoot,
    secretRoots: [join(deps.dataRoot, 'global.db'), join(projectDir, 'project.db'), join(projectDir, 'blobs')],
    sessionRoot: deps.runtimeRoot, protect: checkoutParent(repoDir, realOf(realHome)), read: deps.read,
    projectRecords: [deps.recordsDir, join(projectDir, 'uploads'), ...extraRecords], hostEnv: deps.hostEnv ?? process.env,
  };
}

/**
 * Where a boxed step's temp folders live; swept once at engine start. A short folder in the OS temp directory (hashed
 * per project) keeps `$TMPDIR/job-XXXXXX/<tool socket>` under Linux's 107-byte Unix socket path limit (Chromium, Playwright).
 */
export const boxTempRoot = (projectDir: string): string => join(tmpdir(), `relay-box-${createHash('sha256').update(projectDir).digest('hex').slice(0, 8)}`);

/** The project's switch is on and this host really enforces a box; the host is only probed once the switch is on. */
const boxApplies = async (deps: JobBoxDeps): Promise<boolean> => deps.enabled() && deps.available();

/**
 * Boxes for the project's own commands: checks, dependency installs and tool setup scripts. They share the AI steps'
 * policy builder, but are given no AI sign-in folder and may write only their staging folder, the scratch Home and temp.
 */
export function commandBoxFactory(deps: JobBoxDeps): CommandBoxFactory {
  return async () => {
    if (!(await boxApplies(deps))) return undefined;
    const site = boxSiteOf(deps);
    return ({ workDir, root, stagingDir }) => {
      const inMain = deps.ownCheckout !== true && realOf(root) === realOf(deps.repoDir);
      // A worker's own checkout is granted as a whole (its `.git` inside it), so it names no separate Git folders.
      const git = deps.ownCheckout === true ? undefined : gitOf(deps.repoDir, inMain ? null : { id: basename(root), branch: null });
      // A writable folder may hold no read-only one (the OS box cannot carve it out), so the whole checkout is the
      // unit: a staging folder beside it, a worktree written as a whole with its Git read-only, or the main checkout
      // (its `.git` inside it) read-only.
      const place = stagingDir !== undefined ? { workDir, writable: true, stagingDir, ...(git === undefined ? {} : { git }) }
        : { workDir: root, writable: !inMain, gitReadOnly: true, ...(git === undefined ? {} : { git }) };
      const box = openBox(site, place);
      if (box.boxed) return box;
      deps.log?.(box.reason);
      return undefined;
    };
  };
}

export function jobBoxFactory(deps: JobBoxDeps): BoxFactory {
  return async (step) => {
    if (!(await boxApplies(deps))) return undefined;
    // Claude Code walks up to Git's common repo root for `.claude/settings.local.json`; a linked worktree must be able
    // to read it. Never listed where the repo itself is writable: a read-only folder inside a writable one is refused.
    const linked = deps.ownCheckout !== true && !(step.writable && realOf(step.workDir) === realOf(deps.repoDir));
    const site = boxSiteOf(deps, linked ? [join(deps.repoDir, '.claude')] : []);
    return ({ command, cwd, sessionDirs }) => {
      const executable = findProgram(command, cwd, process.env.PATH) ?? undefined;
      // a worker's own checkout holds its `.git`: granted with the checkout, never as a read-only folder inside it
      const ownGit = deps.ownCheckout === true && step.worktree === null;
      const box = openBox(site, {
        workDir: step.workDir, writable: step.writable, ...(ownGit ? {} : { git: gitOf(deps.repoDir, step.worktree) }), provider: step.provider,
        ...(executable === undefined ? {} : { executable }), subscriptionEnv: step.subscriptionEnv,
        // the session's credential files are written before launch: the tool only reads them
        sessionDirs, extraRead: sessionDirs,
      });
      if (box.boxed) return box;
      deps.log?.(box.reason);
      return undefined;
    };
  };
}
