// `project.onboarding`: how ready the project is for its first real work, what its legacy `.relay/` folder holds and
// whether Relay reads it. Read live on each ask (keyed rows, the check list and one folder of docs), so nothing goes stale.
import { DIFF_LIMITS, type LegacyRelay, type RpcHandlerMap, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { readLegacyRelay, readOnboarding, readProjectChecks, readSetup, writeOnboarding, type SqlConnection } from '@relay-v3/storage';
import { listProjectFiles } from '../files/store';
import { draftOwners } from '../guardrails/draft';
import { currentBranch, runGit } from '../git/git';

type Onboarding = RpcOutput<'project.onboarding'>;

const SETTINGS = 'SELECT target_branch AS branch, owners_configured AS configured FROM project_settings WHERE id = 1';

async function repositoryStatus(repo: string | undefined, target: string | null) {
  if (repo === undefined) return { branch: target, hasCode: null };
  try {
    const signal = AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs);
    const head = await currentBranch(repo, signal);
    const branch = target ?? head?.replace(/^refs\/heads\//, '') ?? null;
    // HEAD also covers an unborn branch. A different checkout must not decide target readiness.
    const base = target === null || head === `refs/heads/${target}` ? 'HEAD'
      : (await runGit(repo, ['--no-replace-objects', 'rev-parse', '--verify', `refs/heads/${target}^{commit}`], signal)).trim();
    // The scan times out on standing still, not on this short budget for the two lookups above.
    const { hasCode } = await draftOwners(repo, base);
    return { branch, hasCode };
  } catch {
    return { branch: target, hasCode: null };
  }
}

const copiesEnv = (conn: SqlConnection): boolean => readSetup(conn).localFiles.some((path) => /(^|\/)\.env(\.[^/]*)?$/.test(path));

const inventory = (legacy: LegacyRelay | null): Onboarding['legacyRelay'] => (legacy === null ? null : { ...legacy, files: [...legacy.files] });

export function onboardingHandlers(conn: SqlConnection, repoDir: string | undefined, recordsDir: string | undefined, now: () => number = Date.now): Pick<RpcHandlerMap, 'project.onboarding'> {
  const read = async (): Promise<Onboarding> => {
    const { branch: target, configured } = conn.prepare(SETTINGS).get() as { branch: string | null; configured: number };
    const [repository, legacy, docs] = await Promise.all([
      repositoryStatus(repoDir, target), repoDir === undefined ? null : readLegacyRelay(repoDir), recordsDir === undefined ? null : listProjectFiles(conn, recordsDir, 'doc'),
    ]);
    const { mode, state } = readOnboarding(conn);
    const checksCount = readProjectChecks(conn).length;
    const livingDocsCount = docs?.files.length ?? 0;
    // a folder the owner chose to ignore waits for nothing
    const migrationPending = legacy !== null && mode === 'paused' && state.legacyChoice !== 'ignore';
    return {
      ...repository, ownersConfigured: configured === 1, checksCount, worktreeEnv: copiesEnv(conn), livingDocsCount, legacyRelay: inventory(legacy), migrationPending, mode, dismissedAt: state.dismissedAt,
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
