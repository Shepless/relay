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
  /** Path rules that name non-UI specialist reviewers for what they cover (knowledge packs with `require-review:`): their covered paths. */
  reviewed?: string[];
  /** Path rules paired with their required reviewer agents: paths whose only required reviewer is `UIDesigner` stay in `ui`. */
  required?: { path: string; agents: string[] }[];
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

const isUiOnlyReviewers = (agents: readonly string[]) => agents.length > 0 && agents.every((agent) => agent === 'UIDesigner');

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
  const specialistPaths = (rules.required ?? []).filter((entry) => entry.agents.some((agent) => agent !== 'UIDesigner')).map((entry) => entry.path);
  const ruled = paths.find((path) => covered(path, [...(rules.reviewed ?? []), ...specialistPaths]));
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
  const uiRequiredPaths = (rules.required ?? []).filter((entry) => isUiOnlyReviewers(entry.agents)).map((entry) => entry.path);
  const ui = paths.find((path) => UI_FILE.test(path) || covered(path, [...(rules.uiPaths ?? []), ...uiRequiredPaths]));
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
 * Whether the owner explicitly chose an agent's model or effort: a custom agent (`shipped` is undefined)
 * or a built-in whose `model` or `effort` differs from what Relay shipped.
 */
export function ownAgentChoice(
  shipped: { model?: string; effort?: string } | undefined,
  configured: { model?: string; effort?: string },
): boolean {
  return !shipped || shipped.model !== configured.model || shipped.effort !== configured.effort;
}

export interface EffortOptions {
  /** Review round (1 = initial review, 2+ = verifying prior findings after fixes). */
  round?: number;
  /** The agent's configured effort level (e.g. 'low', 'medium', 'high'). */
  effort?: string;
}

/**
 * How hard an agent thinks for a check of this size (D.7):
 * - Round 2+ re-checks verify prior findings on a fast model at low/medium effort.
 * - Round 1 small checks run on a fast model at low effort.
 * - Round 1 risky checks run at high effort unless the agent is configured for low or medium effort.
 * - Anything else runs as the agent's own file says. Only for a check: building is never hurried.
 */
export function effortFor(
  role: 'build' | 'review',
  tier: Tier | undefined,
  options?: EffortOptions,
): { fast?: boolean; effort?: 'low' | 'medium' | 'high' } | undefined {
  if (role !== 'review') {
    return undefined;
  }
  const configured = options?.effort?.toLowerCase();
  if ((options?.round ?? 1) > 1) {
    return { fast: true, effort: configured === 'low' ? 'low' : tier === 'risky' ? 'medium' : 'low' };
  }
  if (!tier) {
    return undefined;
  }
  if (tier === 'small') {
    return { fast: true, effort: 'low' };
  }
  if (tier === 'risky') {
    if (configured === 'low' || configured === 'medium') {
      return undefined;
    }
    return { effort: 'high' };
  }
  return undefined;
}
