// The OS safety box on a worker: the same job-box builder the main computer uses, told about this machine's own folders.
// A job is boxed only when its input asks for it (the project's switch, sent by the main computer) AND this worker
// probed that it can enforce one; otherwise it runs as before, with a note saying why, and is never stalled by it.
import { ENVIRONMENTS_FOLDER } from '@relay-v3/storage/machine-probe';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sweepBoxTemp, type CommandBoxer } from '../sandbox/box';
import { boxTempRoot, commandBoxFactory, jobBoxFactory, toolReadRoots, type JobBoxDeps, type SessionBoxer } from '../sandbox/job-box';
import { readdirSync } from 'node:fs';

/** What a job may start its processes in; both are absent for an unboxed job. */
export interface JobBoxes {
  /** Boxes the job's installs, tool setup scripts and checks. */
  readonly command?: CommandBoxer | undefined;
  /** Opens the box for the AI tool `provider` once its session folders exist; undefined runs that tool unboxed. */
  readonly step?: ((provider: string) => Promise<SessionBoxer | undefined>) | undefined;
  /** Why a job that asked for a box has none: shown with the job's output. */
  readonly skipped?: string | undefined;
}

/** Where a run's boxes are made once its checkout folder is known. */
export type BoxesFor = (dir: string) => Promise<JobBoxes>;

export interface WorkerBoxesOptions {
  readonly home: string;
  /** Whether this machine's own probe found it can enforce a box. */
  readonly enforces: () => Promise<boolean>;
  /** The folder holding the worker's program, readable by boxed jobs. */
  readonly programDir: string;
  readonly log?: (message: string) => void;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly realHome?: string;
}

/** A project id as the main computer names it: one folder name, since it becomes a folder here. */
const SAFE_PROJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const projectsRoot = (home: string): string => join(home, 'projects');

export function createWorkerBoxes({ home, enforces, programDir, log, hostEnv = process.env, realHome = homedir() }: WorkerBoxesOptions) {
  return {
    /** The boxes of one job that asked for one in project `projectId`. */
    boxesFor(projectId: string | undefined): BoxesFor {
      return async (dir) => {
        const skip = (reason: string): JobBoxes => {
          log?.(`Safety box off for a job: ${reason}`);
          return { skipped: `The safety box is off for this job: ${reason}` };
        };
        if (projectId === undefined || !SAFE_PROJECT.test(projectId)) return skip('the job did not name its project');
        if (!(await enforces())) return skip('this worker cannot enforce it (an older kernel or an unsupported system), so the job runs without it');
        const projectDir = join(projectsRoot(home), projectId);
        const deps: JobBoxDeps = {
          enabled: () => true, ownCheckout: true, projectDir, repoDir: dir, runtimeRoot: join(home, 'jobs', 'sessions'), recordsDir: join(projectDir, 'records'),
          // the worker's own folder (its pairing, tools, every run) is the data root: hidden but for what a job is granted
          dataRoot: home,
          read: [join(home, 'tools'), join(home, ENVIRONMENTS_FOLDER), join(dirname(dir), 'inputs'), ...toolReadRoots(hostEnv, realHome, process.execPath, programDir)],
          available: enforces, hostEnv, realHome, ...(log ? { log } : {}),
        };
        return { command: await commandBoxFactory(deps)(), step: (provider) => jobBoxFactory(deps)({ provider, workDir: dir, worktree: null, writable: true, subscriptionEnv: {} }) };
      };
    },
    /** At start, before any job: removes the temp folders a killed worker left in each project's box. */
    sweep(): void {
      let projects: string[] = [];
      try { projects = readdirSync(projectsRoot(home)); } catch { /* none yet */ }
      for (const project of projects) sweepBoxTemp(boxTempRoot(join(projectsRoot(home), project)));
    },
  };
}
