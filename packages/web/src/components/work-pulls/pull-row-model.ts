import type { RpcOutput } from '@relay-v3/contract';
import type { StatusTone } from '../relay/Status';

type Pulls = Extract<RpcOutput<'external.items'>, { op: 'pulls' }>;
export type PullRow = Pulls['rows'][number];

/** One signal on a row: a status glyph tone plus a plain word. */
export interface PullSignal { readonly tone: StatusTone; readonly word: string }

/** What the right-hand column of a row shows. There is deliberately no state that offers to stop owning. */
export type PullOwnState =
  | { readonly kind: 'own' }
  | { readonly kind: 'watching'; readonly who: string }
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

/** Short refusals for the right-hand column; `owned_elsewhere` and `alerts_off` are handled separately. */
const BLOCK_WORDS = { fork: 'From a fork', read_only: 'Read-only repo', target_branch: 'From main' } as const;

/**
 * The one ownership state of a row. Another project's claim stays true with alerts off; with alerts off nothing here is
 * watched, so a held row drops "Watching" and Own stays visible but switched off.
 */
export function pullOwnState(
  row: Pick<PullRow, 'ownership' | 'ownedBy' | 'blocked' | 'baseBranch'>,
  alertsOn: boolean,
  projectName: (projectId: string) => string,
): PullOwnState {
  if (row.blocked === 'owned_elsewhere' && row.ownedBy !== null) return { kind: 'elsewhere', project: projectName(row.ownedBy) };
  if (row.blocked === 'fork' || row.blocked === 'read_only' || row.blocked === 'target_branch') return { kind: 'reason', text: BLOCK_WORDS[row.blocked] };
  if (row.blocked === 'other_base') return { kind: 'reason', text: `Targets ${row.baseBranch}, not main` };
  if (row.ownership !== 'none' && alertsOn) return { kind: 'watching', who: OWNERSHIP_WORDS[row.ownership] };
  return { kind: 'own' };
}

/** Own is pressable only while alerts are on and nothing else holds the row. */
export const canOwn = (state: PullOwnState, alertsOn: boolean): boolean => state.kind === 'own' && alertsOn;
