import * as nodePath from 'node:path';

/**
 * Where a project's records live: its roadmap, milestones and slice plans, knowledge, reports, house rules and
 * how to run it. Everything names them by their project path, `.relay/…` (as slice plans are named in the store);
 * these three functions are the one place that says where such a path really is (docs/plans/relay-app.md, A.4b).
 *
 * In the VS Code extension the records are the project's own `.relay/` folder, as they always were. The app
 * keeps them in Relay's own folder for the project, outside the project, and says so once at start.
 */
let rootOf: (project: string) => string = (project) => nodePath.join(project, '.relay');

/** Said once by the app at start: where each project's records are kept. */
export function useRecordsRoot(where: (project: string) => string): void {
  rootOf = where;
}

/** The folder holding a project's records (what `.relay/` names). */
export function recordsRoot(project: string): string {
  return rootOf(project);
}

/** Whether the records are inside the project's own folder (and so in its git): true in the extension only. */
export function recordsInProject(project: string): boolean {
  const rel = nodePath.relative(nodePath.resolve(project), nodePath.resolve(recordsRoot(project)));
  return rel !== '' && !rel.startsWith('..') && !nodePath.isAbsolute(rel);
}

const RELAY = /^\.relay(?:[\\/]|$)/;

/** Where a path named from the project's folder really is: `.relay/…` in the records, anything else in the project. */
export function recordPath(project: string, rel: string): string {
  return RELAY.test(rel) ? nodePath.join(recordsRoot(project), rel.replace(RELAY, '')) : nodePath.resolve(project, rel);
}

/** A file's name from the project's folder: `.relay/…` for a file in the records, its path in the project otherwise. */
export function projectRelative(project: string, file: string): string {
  const inRecords = nodePath.relative(nodePath.resolve(recordsRoot(project)), nodePath.resolve(file));
  if (!inRecords.startsWith('..') && !nodePath.isAbsolute(inRecords)) {
    return nodePath.posix.join('.relay', inRecords.split(nodePath.sep).join('/'));
  }
  return nodePath.relative(project, file).split(nodePath.sep).join('/');
}
