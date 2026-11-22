import type { WorkState } from '../../shared/contracts/dashboard';

/** The colour of a piece of handed-out work. */
export type SaysTone = 'working' | 'waiting' | 'done' | 'failed' | 'idle';

const TONE: Record<WorkState, SaysTone> = { starting: 'working', working: 'working', waiting: 'waiting', done: 'done', idle: 'idle', failed: 'failed', stopped: 'idle', cut_off: 'failed', unknown: 'waiting' };
const DOING: Record<string, [string, string]> = { build: ['Building', 'Built'], review: ['Reviewing', 'Reviewed'], check: ['Checking', 'Checked'], other: ['Working', 'Done'] };

/**
 * How one go at a task stands, as a word and a colour: THE reading of it, for the job's graph and for its line in
 * the chat alike. How it is now comes first (working, waiting, failed, cut off, stopped); only a go that ended
 * says what it ruled (approved, asked for changes, gave no answer), or simply what it did.
 */
export function nodeSays(state: WorkState, verdict: 'approved' | 'changes_needed' | 'failed' | null | undefined, role: string, attempt: number): { word: string; tone: SaysTone } {
  const [doing, did] = DOING[role] ?? DOING.other;
  const word =
    state === 'working' || state === 'starting'
      ? attempt > 1 && role === 'build'
        ? 'Fixing'
        : doing
      : state === 'waiting'
        ? 'Waiting for you'
        : state === 'failed'
          ? 'Failed'
          : state === 'cut_off'
            ? 'Cut off'
            : state === 'stopped'
              ? 'Stopped'
              : verdict === 'approved'
                ? 'Approved'
                : verdict === 'changes_needed'
                  ? 'Asked for changes'
                  : verdict === 'failed'
                    ? 'Gave no answer'
                    : did;
  const ended = state === 'done' || state === 'idle';
  return { word, tone: ended && (verdict === 'changes_needed' || verdict === 'failed') ? 'failed' : TONE[state] };
}
