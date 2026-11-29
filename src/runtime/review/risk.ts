/**
 * How big a check a slice gets (docs/plans/relay-app.md, D.4): the one rule, `riskOf`. Decided before the build,
 * from the plan's lanes, and again after it, from the change itself; the higher of the two counts, and it is
 * recorded on the slice (`slices.tier`) so the thresholds can be tuned from real results.
 *
 * | Tier   | When                                                                                         |
 * | ------ | -------------------------------------------------------------------------------------------- |
 * | small  | at most 3 files and 150 changed lines, no path rule, no UI file, nothing risky                |
 * | normal | anything else that is not UI or risky                                                        |
 * | ui     | any UI file changed                                                                          |
 * | risky  | a path rule names reviewers, a file in a money, data, settings or security area, or > 15 files |
 */
export const TIERS = ['small', 'normal', 'ui', 'risky'] as const;
export type Tier = (typeof TIERS)[number];

/** What a change is, as far as its tier goes: its files with their lines (lines unknown before the build). */
export interface RiskChange {
  files: { path: string; added?: number; removed?: number }[];
  /** Before the build the files are the plan's lanes (paths and patterns), and how many lines is not known yet. */
  planned?: boolean;
}

/** What the project says about its paths. */
export interface RiskRules {
  /** Path rules that name reviewers for what they cover (knowledge packs with `require-review:`): their covered paths. */
  reviewed?: string[];
  /** The project's own UI areas (the paths of topics its UI designer looks after), beside the usual UI files. */
  uiPaths?: string[];
  /** The project has no tests Relay can run: its slices are not proven by tests, so they get at least one reviewer. */
  noTests?: boolean;
  /** Reviewers the plan names beside the usual one: more than one pair of eyes is never a quick check. */
  namedReviewers?: number;
}

export const SMALL_FILES = 3;
export const SMALL_LINES = 150;
export const WIDE_FILES = 15;

/** Files a person sees: pages, styles, components and the folders screens are kept in. */
const UI_FILE = /\.(tsx|jsx|vue|svelte|html?|css|scss|sass|less)$|(^|\/)(ui|webview|components?|pages|screens|views|styles)\//i;
/** Money, data, settings and security: a mistake there costs the owner more than a look. */
const RISKY_FILE = /(^|[/._-])(pay|payments?|billing|money|price|prices|invoices?|wallet|ledger|migrations?|schema|database|settings|secrets?|auth|security|crypto|permissions?|passwords?|credentials?)([/._-]|$)/i;

const covered = (file: string, paths: string[]) => paths.some((path) => {
  const base = path.replace(/\/?\*\*?$/, '').replace(/\/+$/, '');
  return !!base && (file === base || file.startsWith(`${base}/`) || base.startsWith(`${file.replace(/\/?\*\*?$/, '')}/`));
});

const RANK: Record<Tier, number> = { small: 0, normal: 1, ui: 2, risky: 3 };
/** The bigger of two tiers. */
export const higherTier = (a: Tier | undefined, b: Tier | undefined): Tier => (RANK[a ?? 'small'] >= RANK[b ?? 'small'] ? (a ?? 'small') : (b as Tier));
export const isTier = (value: unknown): value is Tier => typeof value === 'string' && (TIERS as readonly string[]).includes(value);

/** The tier of a change, with the reason in a few words (said on the slice's Activity at its Check step). */
export function riskOf(change: RiskChange, rules: RiskRules = {}): { tier: Tier; why: string } {
  const paths = change.files.map((file) => file.path.replace(/\\/g, '/'));
  const lines = change.files.reduce((sum, file) => sum + (file.added ?? 0) + (file.removed ?? 0), 0);
  const ruled = paths.find((path) => covered(path, rules.reviewed ?? []));
  if (ruled) {
    return { tier: 'risky', why: `a path rule names reviewers for ${ruled}` };
  }
  const risky = paths.find((path) => RISKY_FILE.test(path));
  if (risky) {
    return { tier: 'risky', why: `${risky} is in a money, data, settings or security area` };
  }
  if (!change.planned && paths.length > WIDE_FILES) {
    return { tier: 'risky', why: `${paths.length} files changed` };
  }
  const ui = paths.find((path) => UI_FILE.test(path) || covered(path, rules.uiPaths ?? []));
  if (ui) {
    return { tier: 'ui', why: `${ui} is seen on screen` };
  }
  if (!change.planned && paths.length > SMALL_FILES) {
    return { tier: 'normal', why: `${paths.length} files changed` };
  }
  if (!change.planned && lines > SMALL_LINES) {
    return { tier: 'normal', why: `${lines} lines changed` };
  }
  if (rules.noTests) {
    return { tier: 'normal', why: 'not proven by tests' };
  }
  if ((rules.namedReviewers ?? 0) > 1) {
    return { tier: 'normal', why: 'the plan names more than one reviewer' };
  }
  return { tier: 'small', why: change.planned ? 'nothing in its lanes asks for more' : `${paths.length} ${paths.length === 1 ? 'file' : 'files'}, ${lines} lines` };
}

/**
 * How hard an agent thinks for a check of this size (D.7): the quick evidence check on a fast model at low effort,
 * a Risky check at high effort, anything else as the agent's own file says. Only for a check: building is never
 * hurried. Used by `routeFor` when `review.effortFollowsSize` is on and the owner has not chosen the agent's model.
 */
export function effortFor(role: 'build' | 'review', tier: Tier | undefined): { fast?: boolean; effort?: 'low' | 'high' } | undefined {
  if (role !== 'review' || !tier) {
    return undefined;
  }
  return tier === 'small' ? { fast: true, effort: 'low' } : tier === 'risky' ? { effort: 'high' } : undefined;
}
