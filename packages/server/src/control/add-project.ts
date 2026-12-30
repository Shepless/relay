// Adding a project: the folder picker, staged clones, and `global.projects.add`, which registers a repository in
// `global.db` after first creating the new project's `project.db` (no engine of it exists yet, so nothing else has the
// file open): with the setup the wizard reviewed, or bare but already marked past any legacy setup import.
import { matchMachine, normalizeProjectChecks, problem, type CheckTrial, type MachineFacts, type ProjectCheck, type ProjectSetupInput, type RpcHandler, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { markLegacySetupImported, openProjectDatabase, writeProjectSetup, type GlobalStore, type ProjectSetup } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { readFile, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { projectDataDir } from '../http/layout';
import { CodedError } from '../ws/project-served';
import { trialChecks } from './check-trial';
import { expandHome, inspectFolder } from './folder-inspect';
import type { LeaseArbiter } from './leases';
import { detectProjectIcon } from './project-icon';
import { checkRepository, cloneRepository, hasLocalBranch, initRepository, listFolder, makeFolder, undoInit } from './projects';
import { stagedClones, type StagedClones } from './staged-clones';

const MAX_AI_DOC_BYTES = 128 * 1024;

export interface AddProjectPlane {
  readonly store: GlobalStore;
  /** The folder `clone` puts repositories in; without it the host refuses to clone. */
  readonly projectsDir?: string | undefined;
  /** Relay's home, where each project's data lives; without it no setup can be written and no clone staged. */
  readonly home?: string | undefined;
  /** The host's test slots, which suggested checks are tried on; without it none is tried. */
  readonly governor?: Pick<LeaseArbiter, 'withHostTestSlot'> | undefined;
  /** This computer, which checks are tried on; defaults to the server process's own. */
  readonly machine?: MachineFacts;
  readonly now?: () => number;
}

type AddHandlers = {
  'global.projects.add': RpcHandler<'global.projects.add'>;
  'global.projects.browse': RpcHandler<'global.projects.browse'>;
};

/** An ordered list of checks as one comparable text. */
const planOf = (checks: readonly ProjectCheck[]): string => JSON.stringify(checks.map(({ cwd, command }) => [cwd, command]));

/** A real folder inside the repository, however its links lead. */
async function insideRepository(top: string, path: string): Promise<string | null> {
  const real = await realpath(join(top, path)).catch(() => null);
  return real === top || real?.startsWith(top + sep) === true ? real : null;
}

async function reviewedChecks(top: string, inputs: NonNullable<ProjectSetupInput['checks']>): Promise<ProjectCheck[]> {
  const normalized = normalizeProjectChecks(inputs);
  if (!normalized.ok) throw new Error(normalized.reason);
  for (const { cwd } of normalized.checks) {
    const folder = await insideRepository(top, cwd);
    if (folder === null || !(await stat(folder)).isDirectory()) throw new Error(`The repository has no folder ${cwd} for a check to run in`);
  }
  return normalized.checks;
}

async function aiDocText(top: string, file: string): Promise<string> {
  const real = await insideRepository(top, file);
  const found = real === null ? null : await stat(real);
  if (real === null || found?.isFile() !== true) throw new Error(`The repository has no ${file} to import`);
  if (found.size > MAX_AI_DOC_BYTES) throw new Error(`${file} is too large to import as House rules (over ${MAX_AI_DOC_BYTES / 1024} KB)`);
  return readFile(real, 'utf8');
}

/** How legacy `.relay/` files are treated from the start, and what the onboarding card begins with. */
function firstRun({ legacyRelayMode, startOnboarding }: ProjectSetupInput, hasLegacy: boolean): Pick<ProjectSetup, 'legacyRelayMode' | 'onboarding'> {
  return {
    legacyRelayMode: legacyRelayMode === 'keep' ? 'keep' : 'paused',
    onboarding: { legacyChoice: hasLegacy ? (legacyRelayMode ?? null) : null, startOnboarding: startOnboarding === true, dismissedAt: null, completedAt: null },
  };
}

/** What the setup takes from the repository's own files: its `.env*` copy list and the House rules imported from it. */
async function carriedOver(top: string, { copyEnvFiles, importAiDoc }: ProjectSetupInput, envFiles: readonly string[]): Promise<Pick<ProjectSetup, 'copy' | 'houseRules'>> {
  return {
    copy: copyEnvFiles === true ? envFiles : [],
    ...(importAiDoc === undefined ? {} : { houseRules: await aiDocText(top, importAiDoc) }),
  };
}

/** The reviewed setup held against the repository: everything that can be refused is, before anything is written. */
async function resolveSetup(top: string, input: ProjectSetupInput): Promise<ProjectSetup> {
  const found = await inspectFolder(top);
  const { targetBranch, checks } = input;
  if (targetBranch !== undefined && !(await hasLocalBranch(top, targetBranch))) throw new Error(`The repository has no local branch ${targetBranch}`);
  // imported House rules replace `.relay/rules.md`, so keeping that file would do nothing, unseen
  if (input.legacyRelayMode === 'keep' && input.importAiDoc !== undefined && found.legacyRelay?.rulesFile === true) {
    throw new Error(`Choose one source of House rules: import ${input.importAiDoc}, or keep the ones in .relay/rules.md`);
  }
  return {
    targetBranch,
    ...(checks === undefined ? {} : { checks: await reviewedChecks(top, checks) }),
    ...(await carriedOver(top, input, found.envFiles)),
    architectureEnabled: input.enableArchitecture === true,
    ...firstRun(input, found.legacyRelay !== null),
  };
}

export function addProjectHandlers({ store, projectsDir, home, governor, machine = { os: process.platform, arch: process.arch }, now = Date.now }: AddProjectPlane): AddHandlers {
  const projectPaths = (): Set<string> => new Set(store.projects.list().map((project) => project.path));
  const staged: StagedClones | undefined = home === undefined ? undefined : stagedClones(home, (path) => projectPaths().has(path), now);
  // abandoned clones of an earlier run go at start; a failure only leaves them for the next clone's sweep
  void staged?.sweep().catch((error: unknown) => console.warn('Could not remove abandoned clones', error));

  const writeSetup = (projectId: string, setup: ProjectSetup | undefined): void => {
    if (home === undefined) {
      if (setup === undefined) return;
      throw new Error('This server was not told its home folder, so the project setup cannot be saved');
    }
    const dataDir = projectDataDir(home, projectId);
    mkdirSync(dataDir, { recursive: true });
    const conn = openProjectDatabase(join(dataDir, 'project.db'), now);
    try {
      // a brand-new project never reads a committed legacy setup, reviewed or not
      if (setup === undefined) conn.transaction(() => markLegacySetupImported(conn));
      else writeProjectSetup(conn, setup);
    } finally {
      conn.db.close();
    }
  };

  /** The project's setup, then its row: a failure of either leaves nothing of the project behind. */
  const insert = (projectId: string, name: string, path: string, setup: ProjectSetup | undefined): void => {
    try {
      writeSetup(projectId, setup);
      // TODO(storage): the store picks MAX(position) + 1 in the INSERT once the storage lane allows it
      const last = store.projects.list().at(-1);
      store.projects.add({ id: projectId, name, path, position: last === undefined ? 0 : last.position + 1 });
    } catch (error) {
      if (home !== undefined) rmSync(projectDataDir(home, projectId), { recursive: true, force: true });
      throw error;
    }
    // the sidebar gates the Architecture screen on this before any engine of the project has run
    if (setup?.architectureEnabled === true) {
      store.projects.setSummary(projectId, { title: name, active: 0, queued: 0, releaseReady: 0, updatedAt: now(), architectureEnabled: true });
    }
  };

  /** Registers the repository at `path`: from the duplicate check on, nothing yields until it is inserted. */
  const register = async (path: string, name: string, input: ProjectSetupInput | undefined): Promise<RpcOutput<'global.projects.add'>> => {
    const setup = input === undefined ? undefined : await resolveSetup(path, input);
    const existing = store.projects.list().find((project) => project.path === path);
    if (existing) throw new CodedError('conflict', `${path} is already a project (${existing.name}): open it from the project list instead of adding it again`);
    const projectId = randomUUID();
    insert(projectId, name, path, setup);
    if (home !== undefined) {
      await detectProjectIcon(store, home, projectId, path).catch((error: unknown) => console.warn('Could not detect a project icon', error));
    }
    // the project is added whatever happens here: a clone still listed is never deleted while it is a project
    await staged?.adopt(path).catch((error: unknown) => console.warn('Could not stop tracking a staged clone', error));
    return { projectId, said: `Added ${name}` };
  };

  const clone = (input: { url: string; folder?: string | undefined; branch?: string | undefined }): Promise<string> => {
    if (projectsDir === undefined) throw problem('no_projects_folder');
    return cloneRepository({ url: input.url, projectsRoot: projectsDir, folder: input.folder, branch: input.branch });
  };

  const inspected = async (path: string): Promise<RpcOutput<'global.projects.browse'>> => {
    const inspection = await inspectFolder(path);
    const listing = await listFolder(inspection.path, projectPaths());
    const { detectedChecks, branches, envFiles, aiDocFiles, legacyRelay, ...rest } = inspection;
    return {
      ...listing,
      inspection: {
        ...rest, detectedChecks: [...detectedChecks], branches: [...branches], envFiles: [...envFiles], aiDocFiles: [...aiDocFiles],
        legacyRelay: legacyRelay === null ? null : { ...legacyRelay, files: [...legacyRelay.files] },
      },
    };
  };

  /** One try per repository at a time: asking again for the same checks while it runs waits for the same answer. */
  const trying = new Map<string, { readonly plan: string; readonly trials: Promise<CheckTrial[]> }>();
  const trial = async ({ path, checks }: Extract<RpcInput<'global.projects.browse'>, { op: 'trial' }>): Promise<RpcOutput<'global.projects.browse'>> => {
    if (governor === undefined) throw new Error('This server has no test slots, so checks cannot be tried');
    const top = await checkRepository(expandHome(path));
    const plan = planOf(checks);
    let running = trying.get(top);
    if (running === undefined) {
      const trials = governor.withHostTestSlot(async (budget) => {
        // read only once the slot is held: the files may change while it is waited for
        const { detectedChecks, environment } = await inspectFolder(top);
        if (planOf(detectedChecks) !== plan) throw new CodedError('conflict', 'The checks in this repository changed since you reviewed them, so none were run. Go back to the first step to review them again.');
        // a check that fails only because this is the wrong kind of computer would be dropped from the project
        if (environment?.status === 'valid' && !matchMachine({ os: environment.os, ...(environment.arch === undefined ? {} : { arch: environment.arch }) }, machine).ok) return [];
        return trialChecks(top, detectedChecks, { budget });
      }).finally(() => trying.delete(top));
      running = { plan, trials };
      trying.set(top, running);
    }
    if (running.plan !== plan) throw new CodedError('conflict', 'A different list of checks is being tried in this repository. Wait for it to finish, then try again.');
    return { path: top, entries: [], trials: await running.trials };
  };

  const stageClone = async (input: Extract<RpcInput<'global.projects.browse'>, { op: 'clone' }>) => {
    if (staged === undefined) throw new Error('This server was not told its home folder, so a clone cannot be staged');
    const path = await clone(input);
    try {
      await staged.stage(path);
      return await inspected(path);
    } catch (error) {
      await rm(path, { recursive: true, force: true });
      throw error;
    }
  };

  return {
    'global.projects.add': async (input: RpcInput<'global.projects.add'>) => {
      if (input.op === 'folder') {
        const top = await checkRepository(expandHome(input.path));
        return register(top, basename(top), input.setup);
      }
      if (input.op === 'init') {
        const real = await initRepository(expandHome(input.path), input.branch);
        try {
          return await register(real, input.name ?? basename(real), input.setup);
        } catch (error) {
          await undoInit(real);
          throw error;
        }
      }
      if (input.op === 'clone') {
        const cloned = await clone(input);
        try {
          return await register(cloned, basename(cloned), input.setup);
        } catch (error) {
          await rm(cloned, { recursive: true, force: true });
          throw error;
        }
      }
      throw new Error(`Adding a project by ${input.op} is not served yet`);
    },
    'global.projects.browse': async (input: RpcInput<'global.projects.browse'>) => {
      if (input.op === 'inspect') return inspected(input.path);
      if (input.op === 'clone') return stageClone(input);
      if (input.op === 'trial') return trial(input);
      const path = expandHome(input.path);
      if (input.op === 'discardClone') {
        if (staged === undefined) throw new Error('This server was not told its home folder, so no clone is staged');
        await staged.discard(path);
        return listFolder(dirname(path), projectPaths());
      }
      if (input.op === 'mkdir') await makeFolder(path);
      return listFolder(path, projectPaths());
    },
  };
}
