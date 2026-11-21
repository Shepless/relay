import { useState } from 'react';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { PHASE_WORD } from '../../../src/shared/contracts/slices';
import { Button } from '../Button';
import type { PlanActions } from '../cockpit/Plan';
import { detailOf, groupOf, phaseOf, standingOf } from '../shell/model';
import { Mark, type Status } from './status';

/** Where a slice is: its record's state, or planned (never started). A slice ticked off before slices had records is done. */
export type SliceStep = 'planned' | 'building' | 'checking' | 'reviewing' | 'awaiting' | 'merging' | 'done' | 'failed';


export function stepOf(slice: Pick<PlanSlice, 'record' | 'checked'>): SliceStep {
  return slice.record?.state ?? (slice.checked ? 'done' : 'planned');
}

/** The one mark of a slice, from where it is. */
export function markOf(slice: Pick<PlanSlice, 'record' | 'checked' | 'status' | 'hasSpec'>): Status {
  const step = stepOf(slice);
  return step === 'done' ? 'done' : step === 'failed' ? 'prob' : step === 'awaiting' ? 'needs' : step === 'planned' ? (slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted') ? 'needs' : 'idle') : 'work';
}

/** A slice's one status line, the same wherever it is shown. */
export function lineOf(slice: Pick<PlanSlice, 'line' | 'record' | 'checked'>): string {
  return slice.line ?? PHASE_WORD[stepOf(slice)];
}

/** What the roadmap's buttons do, beyond the Plan's own. */
export interface RoadmapActions {
  retry(specPath: string): void;
  retryMilestone(id: string): void;
  commitFirst(): void;
  /** Deletes a milestone and its slices, after asking once. */
  deleteMilestone?(id: string): void;
  /** The owner's own review of a finished milestone that waits for it: approve it (it is merged), or ask for changes in their words. */
  approveMilestone?(id: string): void;
  milestoneChanges?(id: string, title: string, text: string): void;
  /** "Fix it with Lead": a milestone that could not be merged is handed to the agent in charge, then merged again by itself. */
  fixMilestone?(id: string): void;
  /** The owner settles what was theirs to settle (switch back to its branch, allow the tests); then it is merged again. */
  settleMilestone?(id: string, action: 'switch' | 'allow'): void;
}

/** The one thing to do about a slice from its row, when there is one: retry a failed one, build a ready one, agree a spec. */
export function sliceAction(slice: PlanSlice, milestone: PlanMilestone, act: Pick<PlanActions, 'build'> & Pick<RoadmapActions, 'retry'>, open: () => void): { label: string; run(): void } | null {
  const step = stepOf(slice);
  if (step === 'failed') {
    // (why it failed, what was tried and what can be done are on its page: a bare Retry says none of it)
    return { label: 'See why', run: open };
  }
  // (approved by the reviewers and waiting for the owner: reviewed on its page, from its evidence)
  if (step === 'awaiting') {
    return { label: 'Review', run: open };
  }
  if (step !== 'planned') {
    return null;
  }
  if (slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted')) {
    return { label: 'Read and agree', run: open };
  }
  return milestone.ready.includes(slice.specPath) ? { label: 'Build', run: () => act.build(slice.specPath, false) } : null;
}

const doneIn = (milestone: PlanMilestone) => milestone.slices.filter((slice) => stepOf(slice) === 'done').length;
const isCommitFirst = (reason: string | null | undefined) => /^commit first\b/i.test(reason ?? '');
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

/**
 * The roadmap: each milestone with its branch and how far it is, and under it one row per slice with
 * one status line and, at most, one button. Everything else about a slice is on its own page.
 */
export function RoadmapList({ plan, actions, more, onSlice, onMilestone, selected, opened, onToggle }: { plan: Plan; actions: PlanActions; more: RoadmapActions; onSlice(slice: PlanSlice, milestone: PlanMilestone): void; /** A milestone's own page is opened. */ onMilestone?(milestone: PlanMilestone): void; /** What is open beside the list: a slice's spec path, or a milestone's id. */ selected?: string; /** As a list: each milestone is closed until asked for; these are the ones open. */ opened?: ReadonlySet<string>; onToggle?(id: string): void }) {
  const [shown, setShown] = useState(false);
  if (!plan.hasRoadmap || !plan.milestones.length) {
    return (
      <div className="pb-empty">
        <p>{plan.hasRoadmap ? 'This roadmap has no milestones yet.' : 'This project has no roadmap yet. Lead asks what you want it to do next, then writes the milestones.'}</p>
        {plan.planning ? (
          <Button onClick={() => actions.openChat(plan.planning as string)}>Being planned: open the chat</Button>
        ) : (
          <Button variant="primary" onClick={actions.planRoadmap}>
            Plan a roadmap with Lead
          </Button>
        )}
      </div>
    );
  }
  const todo = plan.milestones.filter((milestone) => !isComplete(milestone));
  const complete = plan.milestones.filter(isComplete);
  // (what is open beside the list is always in it: a complete milestone that is picked shows the complete ones)
  const pickedComplete = complete.some((milestone) => milestone.id === selected || milestone.slices.some((slice) => slice.specPath === selected));
  const showComplete = shown || pickedComplete;
  const card = (milestone: PlanMilestone) => (
    <MilestoneCard key={milestone.id} milestone={milestone} actions={actions} more={more} onSlice={(slice) => onSlice(slice, milestone)} onMilestone={onMilestone} selected={selected} open={opened ? opened.has(milestone.id) : true} onToggle={opened && onToggle ? () => onToggle(milestone.id) : undefined} />
  );
  return (
    <div className="roadmap-list">
      {!plan.check ? (
        <div className="pb-note">
          <Mark of="needs" /> Relay does not know how to test this project's builds.
          {actions.setCheck ? (
            <Button variant="link" onClick={actions.setCheck}>
              Set the test command
            </Button>
          ) : null}
        </div>
      ) : null}
      {plan.problems.length ? <div className="pb-note">{plan.problems.slice(0, 3).join(' ')}</div> : null}
      <div className="rm-head">
        <b>{plan.title}</b>
        <span className="sp-note">
          {plan.milestones.length} milestone{plan.milestones.length === 1 ? '' : 's'}
        </span>
      </div>
      {/* What is left to do first; what is complete is folded away until asked for, as done slices are on Home */}
      {complete.length ? (
        <div className="rl-sec">
          <span className="rl-ring rl-ring-next" aria-hidden="true" />
          <span className="rl-grow">To do</span>
          <span className="rl-c">{todo.length}</span>
        </div>
      ) : null}
      {todo.map(card)}
      {complete.length && !todo.length ? <p className="rl-none">Every milestone is complete.</p> : null}
      {complete.length && showComplete ? (
        <div className="rl-sec">
          <span className="rl-ring rl-ring-done" aria-hidden="true" />
          <span className="rl-grow">Complete</span>
          <span className="rl-c">{complete.length}</span>
        </div>
      ) : null}
      {showComplete ? complete.map(card) : null}
      {complete.length ? (
        <button type="button" className="rl-btn" onClick={() => setShown(!showComplete)}>
          {showComplete ? 'Hide complete' : `Show complete · ${complete.length}`}
        </button>
      ) : null}
    </div>
  );
}

/** A milestone with nothing left to do: every slice done, and merged where it is one Relay merges. One that waits to be merged, or for the owner, is still to do. */
export function isComplete(milestone: PlanMilestone): boolean {
  return milestone.slices.length > 0 && doneIn(milestone) === milestone.slices.length && (!milestone.record || milestone.record.state === 'done');
}

function MilestoneCard({ milestone, actions, more, onSlice, onMilestone, selected, open, onToggle }: { milestone: PlanMilestone; actions: PlanActions; more: RoadmapActions; onSlice(slice: PlanSlice): void; onMilestone?(milestone: PlanMilestone): void; selected?: string; open: boolean; onToggle?(): void }) {
  const done = doneIn(milestone);
  const total = milestone.slices.length;
  const record = milestone.record;
  const into = record?.baseBranch ?? 'your branch';
  // What is going on in it, said on the card itself: its slices are folded away most of the time
  const working = milestone.slices.filter((slice) => ['building', 'checking', 'reviewing', 'merging'].includes(stepOf(slice))).length + (record?.state === 'merging' ? 1 : 0);
  const waiting = milestone.slices.filter((slice) => stepOf(slice) === 'failed' || stepOf(slice) === 'awaiting').length + (record?.state === 'failed' || record?.state === 'awaiting' ? 1 : 0);
  return (
    <section className={`rm-milestone${selected === milestone.id ? ' rm-current' : ''}`} aria-label={milestone.title}>
      <header className="rm-ms-head">
        <div className="rm-ms-title">
          {onToggle ? (
            <button type="button" className="rm-toggle" aria-expanded={open} aria-label={open ? `Close ${milestone.title}` : `Open ${milestone.title}: its slices`} title={open ? 'Hide its slices' : 'Show its slices'} onClick={onToggle}>
              <span className={`codicon codicon-chevron-${open ? 'down' : 'right'}`} aria-hidden="true" />
            </button>
          ) : null}
          {onMilestone ? (
            <button type="button" className="rm-ms-open" aria-current={selected === milestone.id ? 'true' : undefined} title="Open this milestone" onClick={() => onMilestone(milestone)}>
              {milestone.title}
            </button>
          ) : (
            <b>{milestone.title}</b>
          )}
          {/* (its branch and Delete are on its own page: the list says what it is and how far) */}
        </div>
        {total ? (
          <div className="rm-progress">
            <span className="rm-bar" role="img" aria-label={`${done} of ${total} slices done`}>
              <i style={{ width: `${Math.round((done / total) * 100)}%` }} />
            </span>
            <span className="rm-count">
              {done} of {total} done
            </span>
          </div>
        ) : null}
        {working || waiting ? (
          <div className="rm-nowrow">
            {working ? (
              <span className="rm-now rm-now-work" title={record?.state === 'merging' ? 'The milestone is being merged' : `${working} of its slices ${working === 1 ? 'is' : 'are'} being worked on now`}>
                <Mark of="work" />
                {record?.state === 'merging' ? 'merging' : `${working} in progress`}
              </span>
            ) : null}
            {waiting ? (
              <span className="rm-now rm-now-needs" title="Something in it waits for you">
                <Mark of="needs" />
                {waiting === 1 ? 'needs you' : `${waiting} need you`}
              </span>
            ) : null}
          </div>
        ) : null}
      </header>
      {open ? (
        <>
      {milestone.slices.map((slice) => {
        const action = sliceAction(slice, milestone, { build: actions.build, retry: more.retry }, () => onSlice(slice));
        // How it stands as one coloured word, the same word and colour as on Home
        const entry = { slice, phase: phaseOf(slice), group: groupOf(slice, milestone) };
        const standing = standingOf(entry);
        const detail = detailOf(entry);
        return (
          <div key={slice.specPath} className={`rm-slice rm-${stepOf(slice)}${selected === slice.specPath ? ' rm-current' : ''}`}>
            <Mark of={markOf(slice)} />
            <button type="button" className="rm-slice-main" onClick={() => onSlice(slice)} title="Open this slice">
              <span className="rm-slice-title">{slice.title}</span>
              <span className="rm-slice-line">
                <span className={`rl-chip rl-chip-${standing.tone}`}>{standing.word}</span>
                {detail ? <span>{detail}</span> : null}
              </span>
            </button>
            {action ? (
              <Button variant={stepOf(slice) === 'failed' ? 'primary' : 'secondary'} onClick={action.run}>
                {action.label}
              </Button>
            ) : null}
          </div>
        );
      })}
      {!total ? (
        <div className="rm-foot">
          <span>{milestone.planning ? 'Being broken into slices now.' : 'Not broken into slices yet.'}</span>
          {milestone.planning ? (
            <Button onClick={() => actions.openChat(milestone.planning as string)}>Open its chat</Button>
          ) : milestone.canPlan ? (
            <Button onClick={() => actions.planMilestone(milestone.id, milestone.title)}>Plan its slices</Button>
          ) : null}
        </div>
      ) : record?.state === 'failed' ? (
        <div className={`rm-foot ${isCommitFirst(record.reason) ? 'rm-foot-needs' : 'rm-foot-prob'}`}>
          <Mark of={isCommitFirst(record.reason) ? 'needs' : 'prob'} />
          <span>
            Every slice is done, but it is not merged into <code>{into}</code> yet. {sentence(record.reason ?? 'it could not be merged')}
          </span>
          {isCommitFirst(record.reason) ? (
            <Button variant="primary" title="Asks for a commit message, commits your uncommitted changes with it, and the merge carries on by itself" onClick={more.commitFirst}>
              Commit and carry on
            </Button>
          ) : record.failure?.owner === 'switch' && more.settleMilestone && record.failure.branch ? (
            <Button variant="primary" onClick={() => more.settleMilestone?.(milestone.id, 'switch')}>
              Switch back to {record.failure.branch}
            </Button>
          ) : record.failure?.owner === 'allow' && more.settleMilestone ? (
            <Button variant="primary" onClick={() => more.settleMilestone?.(milestone.id, 'allow')}>
              Allow the tests and try again
            </Button>
          ) : (
            <>
              {more.fixMilestone ? (
                <Button variant="primary" title="Opens a chat with Lead that already has what failed, the output and what was tried. When Lead has finished, it is merged again by itself" onClick={() => more.fixMilestone?.(milestone.id)}>
                  Fix it with Lead
                </Button>
              ) : null}
              <Button variant={more.fixMilestone ? 'secondary' : 'primary'} title={record.failure?.again} onClick={() => more.retryMilestone(milestone.id)}>
                Try again
              </Button>
            </>
          )}
        </div>
      ) : record?.state === 'awaiting' ? (
        <div className="rm-foot rm-foot-needs">
          <Mark of="needs" />
          <span>
            Every slice is done. It waits for your review before it is merged into <code>{into}</code>.
          </span>
          {onMilestone ? (
            <Button variant="primary" onClick={() => onMilestone(milestone)}>
              Review
            </Button>
          ) : null}
        </div>
      ) : record?.state === 'merging' ? (
        <div className="rm-foot">
          <Mark of="work" />
          <span>
            Every slice is done. Being merged into <code>{into}</code>: brought up to date with it and tested first.
          </span>
        </div>
      ) : record?.state === 'done' ? (
        <div className="rm-foot">
          <Mark of="done" />
          <span>
            Merged into <code>{into}</code>
            {record.mergeCommit ? (
              <>
                {' '}
                as <code>{record.mergeCommit}</code>
              </>
            ) : null}
            .
          </span>
        </div>
      ) : done < total ? (
        <div className="rm-foot rm-foot-quiet">
          When all {total} are done and the tests pass, this milestone is merged into <code>{into}</code> by itself.
        </div>
      ) : null}
        </>
      ) : null}
    </section>
  );
}
