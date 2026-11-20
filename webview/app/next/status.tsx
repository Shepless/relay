import type { LoopStory, WorkState } from '../../../src/shared/contracts/dashboard';
import type { PlanSlice } from '../../../src/shared/contracts/plan';
import { Icon } from '../ui';

/**
 * The one status language, the same on every screen: something needs you, something is working, it is
 * done, there is a problem, or it has not started. Each has one shape and one colour.
 */
export type Status = 'needs' | 'work' | 'done' | 'prob' | 'idle';

export const STATUS_WORD: Record<Status, string> = { needs: 'Needs you', work: 'Working', done: 'Done', prob: 'Problem', idle: 'Not started' };

/** The mark for a status: amber bell, blue moving ring, green tick, red !, grey ring. */
export function Mark({ of, title }: { of: Status; title?: string }) {
  return (
    <span className={`mk mk-${of}`} role="img" aria-label={title ?? STATUS_WORD[of]} title={title ?? STATUS_WORD[of]}>
      {of === 'work' ? <span className="mk-spin" /> : of === 'needs' ? <Icon name="bell" /> : of === 'done' ? <Icon name="check" /> : of === 'prob' ? <Icon name="close" /> : null}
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

/** Where a build, check and review stands. */
export function statusOfLoop(story: Pick<LoopStory, 'state'>): Status {
  return story.state === 'running' ? 'work' : story.state === 'approved' ? 'done' : story.state === 'changes_needed' ? 'needs' : story.state === 'stopped' ? 'idle' : 'prob';
}

/** The four steps every slice goes through. */
export const SLICE_STEPS = ['Agreed', 'Built', 'Checked', 'In project'] as const;

/**
 * A slice's pip: Agreed · Built · Checked · In project. A spec to agree (or agree again) needs you; a
 * build under way works on Built; work that could not be added is a problem on its last step.
 */
export function slicePip(slice: Pick<PlanSlice, 'status' | 'checked' | 'landing' | 'runId'>): Step[] {
  if (slice.checked || slice.status === 'shipped') {
    return ['done', 'done', 'done', 'done'];
  }
  if (slice.status === 'verified') {
    const adding = slice.landing?.state;
    return ['done', 'done', 'done', !adding ? '' : adding === 'waiting' || adding === 'adding' ? 'work' : 'prob'];
  }
  if (slice.status === 'building' || slice.runId) {
    return ['done', 'work', '', ''];
  }
  if (slice.status === 'agreed') {
    return ['done', '', '', ''];
  }
  return ['needs', '', '', ''];
}

/** A slice's status in one mark. */
export function sliceStatus(slice: Pick<PlanSlice, 'status' | 'checked' | 'landing' | 'runId' | 'blockedOn'>): Status {
  const pip = slicePip(slice);
  if (pip.includes('prob')) {
    return 'prob';
  }
  if (pip.every((step) => step === 'done')) {
    return 'done';
  }
  if (pip.includes('work')) {
    return 'work';
  }
  if (pip[0] === 'needs' && !slice.blockedOn.length) {
    return 'needs';
  }
  return 'idle';
}
