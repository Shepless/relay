import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { PlanData } from '../shared/planData';

/**
 * Where a project's plan pages are read and written (docs/plans/relay-core.md, rule 2). Every change to a plan goes
 * through these few operations, so it is made one way wherever the plan lives:
 *
 * - a project whose plan is still files: the files themselves, exactly as before;
 * - a project whose plan is in Relay's store (`StoredPlan`): the page's text is put together from the store's rows,
 *   and a page that is written becomes rows again. No file is read.
 *
 * Which of the two a project is is said by the one who keeps the store (`useStoredPlans`, called once by
 * `src/plan/PlanStore.ts`).
 */
export interface PlanFiles {
  /** Whether there is a page at this full path. */
  exists(file: string): boolean;
  /** The page's text. Throws when it cannot be read, as reading a file does. */
  read(file: string): string;
  /** Writes the page, making its folder when it is new. */
  write(file: string, text: string): void;
  /** Takes one page away; nothing happens when it is not there. */
  remove(file: string): void;
  /** Takes a folder of pages away, with everything in it. */
  removeFolder(folder: string): void;
}

/** A project's plan in the store: what it holds now, and its pages as text. */
export interface StoredPlan {
  data(): PlanData;
  files: PlanFiles;
}

const disk: PlanFiles = {
  exists: (file) => fs.existsSync(file),
  read: (file) => fs.readFileSync(file, 'utf8'),
  write: (file, text) => {
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  },
  remove: (file) => fs.rmSync(file, { force: true }),
  removeFolder: (folder) => fs.rmSync(folder, { recursive: true, force: true }),
};

let stored: (project: string) => StoredPlan | undefined = () => undefined;

/** Said once by whoever keeps the store: the plan of a project that was moved into it, undefined for any other. */
export function useStoredPlans(of: ((project: string) => StoredPlan | undefined) | undefined): void {
  stored = of ?? (() => undefined);
}

/** The project's plan in the store, when it was moved there. */
export function storedPlanOf(project: string): StoredPlan | undefined {
  return stored(project);
}

/** Where this project's plan pages are read and written. */
export function planFiles(project: string): PlanFiles {
  return stored(project)?.files ?? disk;
}
