import { globMatches } from '../shared/refresh';

/** More concrete files than this in a slice's lanes is a slice to split (the house rule: about 5–6 core files). */
export const SLICE_FILES_MAX = 6;
/**
 * A project file named in a line: a relative path of folders and a file with an extension (`src/team/RoutePick.ts`).
 * Not a piece of a longer path (an absolute record path, a URL, `.relay/…`): what comes before it is no letter, dot,
 * slash or `~`.
 */
const NAMED_FILE = /(?<![\w./~\\-])((?:[\w-]+\/)+[\w-]+(?:\.[\w-]+)*\.[A-Za-z][A-Za-z0-9]{0,4})(?![\w/*])/g;

/** The lines of a plan's `## Acceptance` and `## Tasks`, where the files a slice changes are named. */
export function planScopeLines(plan: string): string[] {
  const lines: string[] = [];
  let inside = false;
  for (const line of plan.split(/\r?\n/)) {
    const heading = /^##\s+(.*)$/.exec(line);
    if (heading) {
      inside = /^(acceptance|tasks)\b/i.test(heading[1].trim());
    } else if (inside) {
      lines.push(line);
    }
  }
  return lines;
}

/**
 * What saving a slice warns about, without refusing it: project files its plan names (in `lines`, see
 * `planScopeLines`) that no lane covers, and a scope too big for one pass (more than `SLICE_FILES_MAX` concrete files
 * in its lanes, or production code both in `src/` and in `webview/app/`). Empty: nothing to say.
 */
export function sliceScopeWarnings(lines: readonly string[], lanes: readonly string[]): string[] {
  const warnings: string[] = [];
  const named = new Set<string>();
  for (const line of lines) {
    for (const found of line.matchAll(NAMED_FILE)) {
      const file = found[1];
      if (!file.startsWith('.relay/')) {
        named.add(file);
      }
    }
  }
  const uncovered = [...named].filter((file) => !lanes.some((lane) => globMatches(lane, file)));
  if (uncovered.length) {
    warnings.push(`Its plan names ${uncovered.join(', ')}, which ${uncovered.length === 1 ? 'is' : 'are'} not in its lanes: add ${uncovered.length === 1 ? 'it' : 'them'} to lanes if the slice changes ${uncovered.length === 1 ? 'it' : 'them'}, or say in the plan which later slice does, so its review does not reject it for missing work.`);
  }
  const concrete = lanes.filter((lane) => !/[*?]/.test(lane));
  const production = (prefix: string) => lanes.some((lane) => lane.replace(/^\.\//, '').startsWith(prefix) && !/\.test\.[A-Za-z]+$/.test(lane));
  if (concrete.length > SLICE_FILES_MAX) {
    warnings.push(`Its lanes list ${concrete.length} files (more than ${SLICE_FILES_MAX}): split it into smaller single-purpose slices (one page or one subsystem each) so each lands on its first build.`);
  }
  if (production('src/') && production('webview/app/')) {
    warnings.push('Its lanes change both backend code (src/) and the UI (webview/app/): split it into a backend slice and a UI slice so each is small and checked on its own.');
  }
  return warnings;
}
