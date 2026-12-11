// Knowledge upkeep, only ever when asked: by the owner (`knowledge.upkeep`), on the Research workflow's models.
// There is no scheduler and no setting that runs it in the background. `check` is git alone (no model call);
// `refresh` says which packs to rewrite and on which ordered models, for the caller to dispatch like any step.
import type { RpcInput, StepSlotConfig, Workflow } from '@relay-v3/contract';
import { gitTest, runGit } from '../git/git';
import { pathMatches } from './match';
import type { KnowledgePack } from './packs';

type Standing = 'fresh' | 'stale' | 'unverified' | 'orphaned';
type RefreshInput = Extract<RpcInput<'knowledge.upkeep'>, { op: 'refresh' }>;

/**
 * How each pack stands against `HEAD`: `unverified` when it was never verified, `orphaned` when its verified commit is no
 * longer in the repository (rebased, squashed or a shallow clone), `stale` when a file it covers changed since.
 */
interface PackStanding {
  readonly pack: string;
  readonly standing: Standing;
  /** The changed files under the pack's paths, sorted; empty unless stale. */
  readonly changed: readonly string[];
}

/** The packs `pack` names (all of them when it names none); an unknown name throws. */
function chosen(packs: readonly KnowledgePack[], pack: string | undefined): readonly KnowledgePack[] {
  if (pack === undefined) return packs;
  const found = packs.filter((candidate) => candidate.name === pack);
  if (found.length === 0) throw new Error(`No knowledge pack named "${pack}"`);
  return found;
}

/**
 * Checks packs against `HEAD` in `repoDir`: one `git diff --name-only` per distinct verified commit that still exists,
 * however many packs share it, then each pack's paths are matched against that commit's changed files.
 */
export async function checkPacks(repoDir: string, packs: readonly KnowledgePack[], pack?: string): Promise<PackStanding[]> {
  const targets = chosen(packs, pack);
  const commits = [...new Set(targets.map((target) => target.verified).filter((commit) => commit !== null))];
  const changedSince = new Map<string, string[]>();
  for (const commit of commits) {
    if (await gitTest(repoDir, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])) {
      const out = await runGit(repoDir, ['diff', '--name-only', '-z', '--no-renames', commit, 'HEAD', '--']);
      changedSince.set(commit, out.split('\0').filter(Boolean));
    }
  }
  return targets.map((target) => {
    if (target.verified === null) return { pack: target.name, standing: 'unverified', changed: [] };
    const since = changedSince.get(target.verified);
    if (since === undefined) return { pack: target.name, standing: 'orphaned', changed: [] };
    const changed = since.filter((file) => target.paths.some((path) => pathMatches(path, file))).sort();
    return { pack: target.name, standing: changed.length > 0 ? 'stale' : 'fresh', changed };
  });
}

/** What a refresh will do: rewrite `packs` on the first of `models` that is available. */
interface RefreshPlan {
  readonly packs: readonly string[];
  readonly models: readonly StepSlotConfig[];
}

const stepModels = (workflows: readonly Workflow[], slug: string, step: string): readonly StepSlotConfig[] =>
  workflows.find((workflow) => workflow.slug === slug)?.steps.find((candidate) => candidate.step_name === step)?.models ?? [];

/**
 * Plans a refresh: the slot asked for, else the project's effective `research` workflow's `investigate` models, else
 * those of a `knowledge` step an owner kept on the `feature` workflow (built-in workflows no longer ship one). No
 * models at all throws, so the owner is told rather than a refresh silently doing nothing.
 */
export function planRefresh(input: RefreshInput, packs: readonly KnowledgePack[], workflows: readonly Workflow[]): RefreshPlan {
  const targets = chosen(packs, input.pack).map((target) => target.name);
  const investigate = stepModels(workflows, 'research', 'investigate');
  const models = input.slot ? [input.slot] : investigate.length > 0 ? investigate : stepModels(workflows, 'feature', 'knowledge');
  if (models.length === 0) throw new Error('No model is set for knowledge refresh: set one on the Research workflow\'s investigate step');
  return { packs: targets, models };
}
