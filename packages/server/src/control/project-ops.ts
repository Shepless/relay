import type { RpcHandler, RpcInput } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { projectDataDir } from '../http/layout';
import { CodedError } from '../ws/project-served';
import { removeProjectIconFile } from './project-icon';
import type { ProjectBackups } from './server-ops';

/** The longest name a project may be given. */
const MAX_PROJECT_NAME = 80;

/** The `global.*` procedures on one project's engine and files. */
export type ProjectOpsName = 'global.projects.rename' | 'global.projects.remove' | 'global.projects.restartEngine' | 'global.projects.backups';

export interface ProjectOpsPlane {
  readonly store: Pick<GlobalStore, 'projects' | 'tokenUsage'>;
  readonly engines: {
    restart(projectId: string): Promise<void>;
    whileStopped<T>(projectId: string, work: () => Promise<T>): Promise<T>;
  };
  readonly backups: ProjectBackups;
  /** Relay's home: each project's data under `projects/<id>/`, its snapshots under `project-backups/<id>/`. */
  readonly home: string;
  /** Applies a change of name and moves what is addressed by it (running previews); answers the project's preview address, null when none runs. */
  readonly onProjectRenamed?: (projectId: string, rename: () => void) => Promise<string | null>;
  /** Stops what the server holds for a project about to be unregistered (its running preview and that preview's proxy port). */
  readonly onProjectRemoved?: (projectId: string) => Promise<void>;
}

/** Removes, restarts and backs up one project; nothing here reads more than the project it names. */
export function projectOpsHandlers({ store, engines, backups, home, onProjectRemoved, onProjectRenamed = async (_, rename) => (rename(), null) }: ProjectOpsPlane): { readonly [N in ProjectOpsName]: RpcHandler<N> } {
  const projectOf = (projectId: string) => {
    const project = store.projects.get(projectId);
    if (!project) throw new CodedError('notFound', `No project ${projectId}`);
    return project;
  };
  return {
    'global.projects.rename': async ({ projectId, name }: RpcInput<'global.projects.rename'>) => {
      projectOf(projectId);
      const trimmed = name.trim();
      if (trimmed === '') throw new CodedError('invalid', 'A project name cannot be blank');
      if (trimmed.length > MAX_PROJECT_NAME) throw new CodedError('invalid', `A project name may be at most ${MAX_PROJECT_NAME} characters`);
      const rename = (): void => void store.projects.rename(projectId, trimmed);
      return { name: trimmed, previewUrl: await onProjectRenamed(projectId, rename) };
    },
    /** The engine is stopped and kept stopped while the project is unregistered, so nothing wakes it half-removed. */
    'global.projects.remove': async ({ projectId, deleteFiles }: RpcInput<'global.projects.remove'>) => {
      const project = projectOf(projectId);
      await engines.whileStopped(projectId, async () => {
        await onProjectRemoved?.(projectId);
        store.projects.remove(projectId);
      });
      await Promise.all([
        rm(projectDataDir(home, projectId), { recursive: true, force: true }),
        rm(join(home, 'project-backups', projectId), { recursive: true, force: true }),
        removeProjectIconFile(home, projectId),
        deleteFiles ? rm(project.path, { recursive: true, force: true }) : undefined,
      ]);
      return { ok: true };
    },
    'global.projects.restartEngine': async ({ projectId }: RpcInput<'global.projects.restartEngine'>) => {
      projectOf(projectId);
      await engines.restart(projectId);
      return { ok: true };
    },
    'global.projects.backups': async (input: RpcInput<'global.projects.backups'>) => {
      projectOf(input.projectId);
      if (input.op === 'list') return { backups: await backups.list(input.projectId) };
      if (input.op === 'create') return { backups: await backups.create(input.projectId) };
      return { backups: await backups.restore(input.projectId, input.backupId, (install) => engines.whileStopped(input.projectId, async () => {
        await install();
        // the restored turns' ids no longer follow the ledger's watermark; the engine stays down until this is reset
        store.tokenUsage.resetWatermark(input.projectId);
      })) };
    },
  };
}
