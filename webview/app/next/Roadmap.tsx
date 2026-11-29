import { useState } from 'react';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { milestoneProgress, milestoneWaits } from '../../../src/shared/needs';
import { Button } from '../Button';
import type { PlanActions } from '../cockpit/Plan';
import { detailOf, entriesOf, markOf, phaseOf, standingOf, type SliceEntry } from '../shell/model';
import { Panel, useHolding } from '../kit/Panel';
import { Mark } from './status';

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
  /** "Review plan": a chat with the agent in charge about this milestone and its slices' plans. */
  reviewMilestone?(id: string): void;
  /** "Fix it with Lead": a milestone that could not be merged is handed to the agent in charge, then merged again by itself. */
  fixMilestone?(id: string): void;
  /** The owner settles what was theirs to settle (switch back to its branch, allow the tests); then it is merged again. */
  settleMilestone?(id: string, action: 'switch' | 'allow'): void;
  /** The owner's answer to the one-time offer to set up the project's tests: a Side Request, or never asked again. */
  setUpTests?(answer: 'add' | 'not_now'): void;
}

/** The one thing to do about a slice from its row, when there is one: see why it failed, review it, or build a ready one. */
export function sliceAction(slice: PlanSlice, milestone: PlanMilestone, act: Pick<PlanActions, 'build'> & Pick<RoadmapActions, 'retry'>, open: () => void): { label: string; run(): void } | null {
  const phase = phaseOf(slice);
  if (phase === 'failed') {
    // (why it failed, what was tried and what can be done are on its page: a bare Retry says none of it)
    return { label: 'See why', run: open };
  }
  // (approved by the reviewers and waiting for the owner: reviewed on its page, from its evidence)
  if (phase === 'yours') {
    return { label: 'Review', run: open };
  }
  if (phase !== 'plan') {
    return null;
  }
  // (a plan to agree is read and agreed on its page, opened by its row: it has no button of its own)
  return milestone.ready.includes(slice.specPath) ? { label: 'Build', run: () => act.build(slice.specPath, false) } : null;
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

/**
 * The roadmap: each milestone with its branch and how far it is, and under it one row per slice with
 * one status line and, at most, one button. Everything else about a slice is on its own page.
 */
export function RoadmapList({ plan, entries: given, actions, more, onSlice, onMilestone, selected, opened, onToggle }: { plan: Plan; /** Its slices as Home lists them (with what their jobs ask): a slice is marked the same here as there. Read from the plan when not given. */ entries?: SliceEntry[]; actions: PlanActions; more: RoadmapActions; onSlice(slice: PlanSlice, milestone: PlanMilestone): void; /** A milestone's own page is opened. */ onMilestone?(milestone: PlanMilestone): void; /** What is open beside the list: a slice's spec path, or a milestone's id. */ selected?: string; /** As a list: each milestone is closed until asked for; these are the ones open. */ opened?: ReadonlySet<string>; onToggle?(id: string): void }) {
  const [shown, setShown] = useState(false);
  const holding = useHolding(selected);
  const entries = given ?? entriesOf(plan);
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
  // (a milestone is opened for the slice that is shown beside the list; it can still be closed)
  const holds = (milestone: PlanMilestone) => milestone.slices.some((slice) => slice.specPath === selected);
  const card = (milestone: PlanMilestone) => (
    <MilestoneCard key={milestone.id} milestone={milestone} entries={entries.filter((entry) => entry.milestone.id === milestone.id)} actions={actions} more={more} onSlice={(slice) => onSlice(slice, milestone)} onMilestone={onMilestone} selected={selected} open={opened ? holding.isOpen(milestone.id, !opened.has(milestone.id), holds(milestone)) : true} onToggle={opened && onToggle ? () => holding.toggle(milestone.id, !opened.has(milestone.id), holds(milestone), () => onToggle(milestone.id)) : undefined} />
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
        <div className="k-label">To do</div>
      ) : null}
      {todo.map(card)}
      {complete.length && !todo.length ? <p className="k-empty">Every milestone is complete.</p> : null}
      {complete.length && showComplete ? (
        <div className="k-label">Complete</div>
      ) : null}
      {showComplete ? complete.map(card) : null}
      {complete.length ? (
        <button type="button" className="k-btn" onClick={() => setShown(!showComplete)}>
          {showComplete ? 'Hide complete' : `Show complete · ${complete.length}`}
        </button>
      ) : null}
    </div>
  );
}

/** A milestone with nothing left to do: every slice done, and merged where it is one Relay merges. One that waits to be merged, or for the owner, is still to do. */
export function isComplete(milestone: PlanMilestone): boolean {
  return milestoneProgress(milestone).complete;
}

function MilestoneCard({ milestone, entries, actions, more, onSlice, onMilestone, selected, open, onToggle }: { milestone: PlanMilestone; /** Its slices, as Home lists them. */ entries: SliceEntry[]; actions: PlanActions; more: RoadmapActions; onSlice(slice: PlanSlice): void; onMilestone?(milestone: PlanMilestone): void; selected?: string; open: boolean; onToggle?(): void }) {
  const { done, total } = milestoneProgress(milestone);
  const record = milestone.record;
  const into = record?.baseBranch ?? 'your branch';
  // What is going on in it, said on the card itself: its slices are folded away most of the time. What waits for the
  // owner is what the one list says waits for them (src/shared/needs.ts): the same slices as on Home
  const working = entries.filter((entry) => entry.group === 'active').length + (record?.state === 'merging' ? 1 : 0);
  const waiting = entries.filter((entry) => entry.group === 'needs').length + (milestoneWaits(milestone) ? 1 : 0);
  const commitFirst = milestoneWaits(milestone) === 'commit';
  return (
    <Panel
      title={milestone.title}
      // (the same mark as a group on Home: something in it waits for the owner, is being worked on, is finished, or is still to come)
      mark={<span className={`k-mark k-mark-${waiting ? 'needs' : working ? 'work' : isComplete(milestone) ? 'done' : 'next'}`} aria-hidden="true" />}
      open={open}
      onToggle={onToggle}
      onTitle={onMilestone ? () => onMilestone(milestone) : undefined}
      current={selected === milestone.id}
      // (how far it is, as a bar: the numbers are a hover away, and on its own page)
      bar={
        total ? (
          <span className="rm-bar" role="img" aria-label={`${done} of ${total} slices done`} title={`${done} of ${total} slices done`}>
            <i style={{ width: `${Math.round((done / total) * 100)}%` }} />
          </span>
        ) : null
      }
      // What is going on in it, said while its slices are folded away
      hint={
        working || waiting ? (
          <>
            {working ? <span className="rm-now-work" title={record?.state === 'merging' ? 'The milestone is being merged' : `${working} of its slices ${working === 1 ? 'is' : 'are'} being worked on now`}>{record?.state === 'merging' ? 'merging' : `${working} in progress`}</span> : null}
            {working && waiting ? ' · ' : null}
            {waiting ? <span className="rm-now-needs" title="Something in it waits for you">{waiting === 1 ? 'needs you' : `${waiting} need you`}</span> : null}
          </>
        ) : record?.state === 'done' ? (
          'merged'
        ) : !total ? (
          'not planned yet'
        ) : null
      }
    >
      {milestone.slices.map((slice) => {
        const action = sliceAction(slice, milestone, { build: actions.build, retry: more.retry }, () => onSlice(slice));
        // How it stands as one coloured word, the same word and colour as on Home
        const entry = entries.find((candidate) => candidate.slice.specPath === slice.specPath) as SliceEntry;
        const standing = standingOf(entry);
        const detail = detailOf(entry);
        return (
          <div key={slice.specPath} className={`rm-slice rm-${entry.phase}${selected === slice.specPath ? ' rm-current' : ''}`}>
            <Mark of={markOf(entry)} />
            <button type="button" className="rm-slice-main" onClick={() => onSlice(slice)} title="Open this slice">
              <span className="rm-slice-title">{slice.title}</span>
              <span className="rm-slice-line">
                <span className={`k-chip k-chip-${standing.tone}`}>{standing.word}</span>
                {detail ? <span>{detail}</span> : null}
              </span>
            </button>
            {action ? (
              <Button variant={entry.phase === 'failed' ? 'primary' : 'secondary'} onClick={action.run}>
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
        <div className={`rm-foot ${commitFirst ? 'rm-foot-needs' : 'rm-foot-prob'}`}>
          <Mark of={commitFirst ? 'needs' : 'prob'} />
          <span>
            Every slice is done, but it is not merged into <code>{into}</code> yet. {sentence(record.reason ?? 'it could not be merged')}
          </span>
          {commitFirst ? (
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
    </Panel>
  );
}
