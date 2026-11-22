import type { LoopStory, WorkState } from '../../../src/shared/contracts/dashboard';
import { Icon } from '../ui';

/**
 * The one status language, the same on every screen: something needs you, something is working, it is
 * done, there is a problem, or it has not started. Each has one shape and one colour.
 */
export type Status = 'needs' | 'work' | 'done' | 'prob' | 'idle' | 'skip';

export const STATUS_WORD: Record<Status, string> = { needs: 'Needs you', work: 'Working', done: 'Done', prob: 'Problem', idle: 'Not started', skip: 'Skipped' };

/** The mark for a status: amber bell, blue moving ring, green tick, red !, grey ring. */
export function Mark({ of, title }: { of: Status; title?: string }) {
  return (
    <span className={`mk mk-${of}`} role="img" aria-label={title ?? STATUS_WORD[of]} title={title ?? STATUS_WORD[of]}>
      {of === 'work' ? <span className="k-spin" /> : of === 'needs' ? <Icon name="bell" /> : of === 'done' ? <Icon name="check" /> : of === 'prob' ? <Icon name="close" /> : of === 'skip' ? <Icon name="circle-slash" /> : null}
    </span>
  );
}

/** A step of a pip: one of the five, or not reached yet (''). */
export type Step = Status | '';

/** Steps in a row, as short bars: how far something has come, at a glance. */
export function Pip({ steps, label }: { steps: Step[]; label?: string }) {
  return (
    <span className="pip" role="img" aria-label={label ?? steps.map((step) => (step ? STATUS_WORD[step] : 'not yet')).join(', ')}>
      {steps.map((step, index) => (
        <i key={index} className={step ? `pip-${step}` : ''} />
      ))}
    </span>
  );
}

/** Where an agent's work stands, from the states the engine reports. */
export function statusOfWork(state: WorkState): Status {
  switch (state) {
    case 'starting':
    case 'working':
      return 'work';
    case 'waiting':
    case 'unknown':
      return 'needs';
    case 'done':
      return 'done';
    case 'failed':
    case 'cut_off':
      return 'prob';
    default:
      return 'idle';
  }
}

/**
 * How a build, check and review stands: THE word and mark for it, on its card and in the outline alike. "Changes
 * needed" is the reviewers' ruling, a problem of the job's; it does not by itself wait on the owner (what does is
 * the list in src/shared/needs.ts).
 */
export const LOOP_SAYS: Record<LoopStory['state'], { word: string; status: Status }> = {
  running: { word: 'Under way', status: 'work' },
  approved: { word: 'Approved', status: 'done' },
  changes_needed: { word: 'Changes needed', status: 'prob' },
  failed: { word: 'Failed', status: 'prob' },
  stopped: { word: 'Stopped', status: 'idle' },
  interrupted: { word: 'Cut off', status: 'prob' },
};
export function statusOfLoop(story: Pick<LoopStory, 'state'>): Status {
  return LOOP_SAYS[story.state].status;
}
