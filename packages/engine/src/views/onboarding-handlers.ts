// `project.onboarding`: how ready the project is for its first real work, what its legacy `.relay/` folder holds and
// whether Relay reads it. Read live on each ask (keyed rows, the check list and one folder of docs), so nothing goes stale.
import type { LegacyRelay, RpcHandlerMap, RpcInput, RpcOutput } from '@relay-v3/contract';
import { readLegacyRelay, readOnboarding, readProjectChecks, writeOnboarding, type SqlConnection } from '@relay-v3/storage';
import { listProjectFiles } from '../files/store';
import { runGit } from '../git/git';
import { readBuildRecipe } from '../git/worktree-setup';

type Onboarding = RpcOutput<'project.onboarding'>;

const TARGET_BRANCH = 'SELECT target_branch AS branch FROM project_settings WHERE id = 1';

/** The target branch, else the checked-out one; null when neither is known (no repository, or a detached head). */
async function branchOf(conn: SqlConnection, repoDir: string | undefined): Promise<string | null> {
  const { branch } = conn.prepare(TARGET_BRANCH).get() as { branch: string | null };
  if (branch !== null || repoDir === undefined) return branch;
  const head = (await runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
  return head === '' || head === 'HEAD' ? null : head;
}

const copiesEnv = (conn: SqlConnection): boolean => readBuildRecipe(conn).copy.some((path) => /(^|\/)\.env(\.[^/]*)?$/.test(path));

const inventory = (legacy: LegacyRelay | null): Onboarding['legacyRelay'] => (legacy === null ? null : { ...legacy, files: [...legacy.files] });

export function onboardingHandlers(conn: SqlConnection, repoDir: string | undefined, recordsDir: string | undefined, now: () => number = Date.now): Pick<RpcHandlerMap, 'project.onboarding'> {
  const read = async (): Promise<Onboarding> => {
    const [branch, legacy, docs] = await Promise.all([
      branchOf(conn, repoDir), repoDir === undefined ? null : readLegacyRelay(repoDir), recordsDir === undefined ? null : listProjectFiles(conn, recordsDir, 'doc'),
    ]);
    const { mode, state } = readOnboarding(conn);
    const checksCount = readProjectChecks(conn).length;
    const livingDocsCount = docs?.files.length ?? 0;
    // a folder the owner chose to ignore waits for nothing
    const migrationPending = legacy !== null && mode === 'paused' && state.legacyChoice !== 'ignore';
    return {
      branch, checksCount, worktreeEnv: copiesEnv(conn), livingDocsCount, legacyRelay: inventory(legacy), migrationPending, mode, dismissedAt: state.dismissedAt,
      pending: state.dismissedAt === null && state.completedAt === null && (migrationPending || checksCount === 0 || livingDocsCount === 0),
    };
  };
  const change = (input: Exclude<RpcInput<'project.onboarding'>, { op: 'get' }>): void => {
    conn.transaction(() => {
      const { state } = readOnboarding(conn);
      if (input.op === 'setLegacyMode') writeOnboarding(conn, { mode: input.mode });
      else writeOnboarding(conn, { state: { ...state, [input.op === 'dismiss' ? 'dismissedAt' : 'completedAt']: now() } });
    });
  };
  return {
    'project.onboarding': (input) => {
      if (input.op !== 'get') change(input);
      return read();
    },
  };
}
