// Disposable: on a project's first start after the upgrade, carries its old saved build recipe (`recipe:build`) and its
// committed `relay.environment.json` into Project Settings, once. The old file is decoded here, privately, because nothing
// else in Relay reads it any more. Preview's run recipe (`recipe:run`) is never touched.
import { environmentOs, relativePath, setupConfig, type MachineSetup } from '@relay-v3/contract';
import { convertLegacyRecipe, markLegacySetupImported, readLegacySetupState, readProjectChecks, writeProjectChecks, writeSetup, type SqlConnection } from '@relay-v3/storage';
import { runGit } from '../git/git';

const RECIPE = 'recipe:build';
const ENVIRONMENT_FILE = 'relay.environment.json';

/** The committed file's machine setup as the new setting takes it; null when it asks for none or is not valid. */
function machineFrom(file: unknown): MachineSetup | null {
  if (typeof file !== 'object' || file === null) return null;
  const { setup, path, os } = file as Record<string, unknown>;
  if (typeof setup !== 'string' || !relativePath.safeParse(setup).ok) return null;
  const quoted = `'${setup.replace(/'/g, `'\\''`)}'`;
  const parsed = setupConfig.safeParse({
    machine: { command: `RELAY_TOOLS="$TOOLS_DIR" sh ${quoted}`, path: Array.isArray(path) ? path : [], os: Array.isArray(os) ? os.filter((each) => environmentOs.safeParse(each).ok) : [] },
    workspaceCommand: null, localFiles: [],
  });
  return parsed.ok ? parsed.value.machine : null;
}

/** The file at `branch`'s tip: undefined when it is not there; git failing to answer throws, so the import is left for the next start. */
async function committedFile(repoDir: string, branch: string): Promise<unknown> {
  const exists = await runGit(repoDir, ['cat-file', '-e', `${branch}:${ENVIRONMENT_FILE}`]).then(() => true, () => false);
  if (!exists) {
    await runGit(repoDir, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
    return undefined;
  }
  try {
    return JSON.parse(await runGit(repoDir, ['show', `${branch}:${ENVIRONMENT_FILE}`])) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Imports once per project; returns whether it did. A repository that cannot be read leaves the import pending. */
export async function importLegacySetup(conn: SqlConnection, repoDir: string, targetBranch: string): Promise<boolean> {
  if (readLegacySetupState(conn) !== 'pending') {
    conn.transaction(() => dropRecipe(conn));
    return false;
  }
  // Git is read before the transaction opens: nothing slow runs while the database is locked.
  let file: unknown;
  try {
    file = await committedFile(repoDir, targetBranch);
  } catch {
    return false;
  }
  return conn.transaction(() => {
    if (readLegacySetupState(conn) !== 'pending') return false;
    const machine = machineFrom(file);
    const row = conn.prepare('SELECT value FROM standing_consents WHERE key = ?').get(RECIPE) as { value: string } | undefined;
    const recipe = row === undefined ? null : parseRecipe(row.value);
    if (recipe !== null) {
      const { workspaceCommand, localFiles, check } = convertLegacyRecipe(recipe, { hasChecks: readProjectChecks(conn).length > 0 });
      // One bad value never loses the others: the files are kept when the command is too long, and the reverse.
      const whole = setupConfig.safeParse({ machine: null, workspaceCommand, localFiles });
      writeSetup(conn, whole.ok ? { workspaceCommand, localFiles } : {
        ...(setupConfig.safeParse({ machine: null, workspaceCommand, localFiles: [] }).ok ? { workspaceCommand } : {}),
        ...(setupConfig.safeParse({ machine: null, workspaceCommand: null, localFiles }).ok ? { localFiles } : {}),
      });
      if (check !== null) writeProjectChecks(conn, [{ cwd: '.', command: check }]);
    }
    if (machine !== null) writeSetup(conn, { machine });
    dropRecipe(conn);
    markLegacySetupImported(conn);
    return true;
  });
}

function parseRecipe(json: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(json) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function dropRecipe(conn: SqlConnection): void {
  if (conn.prepare('DELETE FROM standing_consents WHERE key = ?').run(RECIPE).changes > 0) conn.changed('standing_consents', RECIPE);
}
