// Disposable: reads the old saved build recipe (`recipe:build`) into the new Workspace setup and local files. It is the one
// place that still knows the old recipe's keys; it goes once every project has been imported.

/** What an old build recipe becomes. `check` is its fallback test command, kept only while the project has no checks. */
export interface ConvertedRecipe {
  readonly workspaceCommand: string | null;
  readonly localFiles: string[];
  readonly check: string | null;
}

/** A single-quoted shell word that holds `text` exactly, whatever it contains. */
const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []);

/**
 * Symlinks `path` in from the main checkout when there is one on this computer, the file is there and the copy has none
 * yet; on a remote worker `PROJECT_ROOT` is unset and it does nothing.
 */
function linkGuard(path: string): string {
  const p = quote(path);
  return `[ -z "\${PROJECT_ROOT:-}" ] || [ ! -e "$PROJECT_ROOT"/${p} ] || [ -e ${p} ] || [ -L ${p} ] || { mkdir -p "$(dirname ${p})" && ln -s "$PROJECT_ROOT"/${p} ${p}; }`;
}

export function convertLegacyRecipe(recipe: Record<string, unknown>, options: { hasChecks: boolean }): ConvertedRecipe {
  // A dependency folder is rebuilt by its installer, never linked to the main checkout's.
  const links = strings(recipe['link']).filter((path) => !path.split(/[\\/]/).includes('node_modules')).map(linkGuard);
  const steps = [...links, ...strings(recipe['install'])];
  const test = typeof recipe['test'] === 'string' ? recipe['test'].trim() : '';
  return {
    workspaceCommand: steps.length < 2 ? (steps[0] ?? null) : steps.map((step) => `( ${step} )`).join(' && '),
    localFiles: [...new Set(strings(recipe['copy']))],
    check: options.hasChecks || test === '' ? null : test,
  };
}
