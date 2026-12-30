import type { RpcOutput } from '@relay-v3/contract';
import type { StatusTone } from '../relay/Status';

type Pulls = Extract<RpcOutput<'external.items'>, { op: 'pulls' }>;
export type PullRow = Pulls['rows'][number];

/** One signal on a row: a status glyph tone plus a plain word. */
export interface PullSignal { readonly tone: StatusTone; readonly word: string }

/** What the right-hand column of a row shows. There is deliberately no state that offers to stop owning. */
export type PullOwnState =
  | { readonly kind: 'own' }
  /** `watching` is false while alerts are off: the holder still shows, without "Watching". */
  | { readonly kind: 'held'; readonly who: string; readonly watching: boolean }
  | { readonly kind: 'elsewhere'; readonly project: string }
  | { readonly kind: 'reason'; readonly text: string };

const CHECKS: Readonly<Record<Exclude<PullRow['checks'], 'none'>, PullSignal>> = {
  passing: { tone: 'completed', word: 'Checks passing' },
  failing: { tone: 'failed', word: 'Checks failing' },
  pending: { tone: 'building', word: 'Checks running' },
};
const REVIEW: Readonly<Record<Exclude<PullRow['review'], 'none'>, PullSignal>> = {
  approved: { tone: 'completed', word: 'Approved' },
  changes_requested: { tone: 'needs_user', word: 'Changes requested' },
  review_required: { tone: 'queued', word: 'Review requested' },
};

/** Checks, review and conflicts in reading order; a clean or unknown merge and absent signals say nothing. */
export function pullSignals(row: Pick<PullRow, 'checks' | 'review' | 'conflict'>): readonly PullSignal[] {
  return [
    row.checks === 'none' ? null : CHECKS[row.checks],
    row.review === 'none' ? null : REVIEW[row.review],
    row.conflict === true ? { tone: 'failed', word: 'Conflicts' } : null,
  ].filter((signal): signal is PullSignal => signal !== null);
}

const OWNERSHIP_WORDS = { relay: 'Relay', adopted: 'Owned', authored: 'Yours' } as const;

/** The words a row borrows from its surroundings: the project's target branch and other projects' names. */
export interface PullNames { readonly mainBranch: string; readonly projectName: (projectId: string) => string }

/**
 * The one ownership state of a row, in `pullFixBlock`'s order once nobody here holds it. A row this project holds (the
 * user's own, even from a fork or into another branch, still raises alerts) names its holder, watched only while alerts
 * are on. Another project's claim stays true with alerts off. `mainBranch` is the project's target branch.
 */
export function pullOwnState(
  row: Pick<PullRow, 'ownership' | 'ownedBy' | 'blocked' | 'baseBranch'>,
  alertsOn: boolean,
  names: PullNames,
): PullOwnState {
  if (row.ownership !== 'none') return { kind: 'held', who: OWNERSHIP_WORDS[row.ownership], watching: alertsOn };
  if (row.ownedBy !== null) return { kind: 'elsewhere', project: names.projectName(row.ownedBy) };
  if (row.blocked === 'fork') return { kind: 'reason', text: 'From a fork' };
  if (row.blocked === 'read_only') return { kind: 'reason', text: 'Read-only repo' };
  if (row.blocked === 'target_branch') return { kind: 'reason', text: `From ${names.mainBranch}` };
  if (row.blocked === 'other_base') return { kind: 'reason', text: `Targets ${row.baseBranch}, not ${names.mainBranch}` };
  return { kind: 'own' };
}

/** Own is pressable only while alerts are on and nothing else holds the row. */
export const canOwn = (state: PullOwnState, alertsOn: boolean): boolean => state.kind === 'own' && alertsOn;
