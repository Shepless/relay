import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import type { PlanActions } from '../cockpit/Plan';
import { JobGit } from './GitPanel';
import type { InboxRow } from './Home';
import { PlanBoard, SpecText } from './PlanBoard';
import { PanelSection, type PanelSubject } from './SidePanel';
import { Mark, type Status } from './status';

/** Where a slice is: its record's state, or planned (never started). A slice ticked off before slices had records is done. */
export type SliceStep = 'planned' | 'building' | 'checking' | 'merging' | 'done' | 'failed';

export const SLICE_PATH: Exclude<SliceStep, 'failed'>[] = ['planned', 'building', 'checking', 'merging', 'done'];
const STEP_WORD: Record<SliceStep, string> = { planned: 'Planned', building: 'Building', checking: 'Checking', merging: 'Merging', done: 'Done', failed: 'Failed' };

export function stepOf(slice: Pick<PlanSlice, 'record' | 'checked'>): SliceStep {
  return slice.record?.state ?? (slice.checked ? 'done' : 'planned');
}

/** The one mark of a slice, from where it is. */
export function markOf(slice: Pick<PlanSlice, 'record' | 'checked' | 'status' | 'hasSpec'>): Status {
  const step = stepOf(slice);
  return step === 'done' ? 'done' : step === 'failed' ? 'prob' : step === 'planned' ? (slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted') ? 'needs' : 'idle') : 'work';
}

/** A slice's one status line, the same wherever it is shown. */
export function lineOf(slice: Pick<PlanSlice, 'line' | 'record' | 'checked'>): string {
  return slice.line ?? STEP_WORD[stepOf(slice)];
}

/** What the roadmap's buttons do, beyond the Plan's own. */
export interface RoadmapActions {
  retry(specPath: string): void;
  retryMilestone(id: string): void;
  commitFirst(): void;
}

/** The one thing to do about a slice from its row, when there is one: retry a failed one, build a ready one, agree a spec. */
export function sliceAction(slice: PlanSlice, milestone: PlanMilestone, act: Pick<PlanActions, 'build'> & Pick<RoadmapActions, 'retry'>, open: () => void): { label: string; run(): void } | null {
  const step = stepOf(slice);
  if (step === 'failed') {
    return { label: 'Retry', run: () => act.retry(slice.specPath) };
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
export function RoadmapList({ plan, actions, more, onSlice }: { plan: Plan; actions: PlanActions; more: RoadmapActions; onSlice(slice: PlanSlice, milestone: PlanMilestone): void }) {
  if (!plan.hasRoadmap || !plan.milestones.length) {
    // (no roadmap yet: the same start as before)
    return <PlanBoard plan={plan} actions={actions} onSlice={onSlice} />;
  }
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
      {plan.milestones.map((milestone) => (
        <MilestoneCard key={milestone.id} milestone={milestone} actions={actions} more={more} onSlice={(slice) => onSlice(slice, milestone)} />
      ))}
    </div>
  );
}

function MilestoneCard({ milestone, actions, more, onSlice }: { milestone: PlanMilestone; actions: PlanActions; more: RoadmapActions; onSlice(slice: PlanSlice): void }) {
  const done = doneIn(milestone);
  const total = milestone.slices.length;
  const record = milestone.record;
  const into = record?.baseBranch ?? 'your branch';
  return (
    <section className="rm-milestone" aria-label={milestone.title}>
      <header className="rm-ms-head">
        <div className="rm-ms-title">
          <b>{milestone.title}</b>
          {record ? <code>{record.branch}</code> : null}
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
      </header>
      {milestone.slices.map((slice) => {
        const action = sliceAction(slice, milestone, { build: actions.build, retry: more.retry }, () => onSlice(slice));
        return (
          <div key={slice.specPath} className={`rm-slice rm-${stepOf(slice)}`}>
            <Mark of={markOf(slice)} />
            <button type="button" className="rm-slice-main" onClick={() => onSlice(slice)} title="Open this slice">
              <span className="rm-slice-title">{slice.title}</span>
              <span className="rm-slice-line">{lineOf(slice)}</span>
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
          ) : (
            <Button variant="primary" onClick={() => more.retryMilestone(milestone.id)}>
              Retry
            </Button>
          )}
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
    </section>
  );
}

/** The path every slice takes, with where this one is. A failed slice shows the step it stopped at. */
export function SlicePath({ slice }: { slice: Pick<PlanSlice, 'record' | 'checked'> }) {
  const step = stepOf(slice);
  // (a failed slice stopped while merging when its approved work is still there to merge again; otherwise while building)
  const at = step === 'failed' ? (slice.record?.retry === 'merge' ? 'merging' : 'building') : step;
  const reached = SLICE_PATH.indexOf(at);
  return (
    <ol className="slice-path" aria-label={`This slice is ${STEP_WORD[step].toLowerCase()}`}>
      {SLICE_PATH.map((name, index) => {
        const status: Status = index < reached || step === 'done' ? 'done' : index === reached ? (step === 'failed' ? 'prob' : step === 'planned' ? 'idle' : 'work') : 'idle';
        return (
          <li key={name} className={index === reached ? 'here' : ''}>
            <Mark of={status} />
            <span>{STEP_WORD[name]}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** What happens next, by itself, said under where a slice is now. */
export function nextOf(slice: Pick<PlanSlice, 'record' | 'checked'>): string {
  switch (stepOf(slice)) {
    case 'building':
      return 'Next, by itself: the tests, then the reviewers.';
    case 'checking':
      return 'Next, by itself: merged into its milestone the moment it is approved.';
    case 'merging':
      return 'Next, by itself: done, once it is merged.';
    case 'failed':
      return slice.record?.retry === 'merge' ? 'Retry merges the same approved work again; nothing is built again.' : 'Retry builds it again.';
    default:
      return '';
  }
}

/** The receipt of a slice: one per slice, beside the project's other reports. */
export function receiptOf(slice: Pick<PlanSlice, 'specPath'>): string {
  return `.relay/reports/slice-${(slice.specPath.split('/').pop() ?? '').replace(/\.md$/i, '')}.md`;
}

/**
 * The slice page: the one place for everything about a slice. Where it is on the path and what
 * happens next, what was asked, what changed and how it was checked, the merge, its receipt, and
 * (closed until asked for) its git.
 */
export function slicePage(slice: PlanSlice, milestone: PlanMilestone, act: Pick<PlanActions, 'build' | 'agree' | 'open' | 'openChat'> & Pick<RoadmapActions, 'retry'>, bridge?: Bridge): PanelSubject {
  const step = stepOf(slice);
  const ended = slice.record && (step === 'done' || step === 'failed');
  const actions: PanelSubject['actions'] = [];
  if (step === 'failed') {
    actions.push({ label: 'Retry', icon: 'debug-restart', run: () => act.retry(slice.specPath) });
  } else if (step === 'planned' && slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted')) {
    actions.push({ label: 'Agree', icon: 'check', run: () => act.agree(slice.specPath) });
  } else if (step === 'planned' && milestone.ready.includes(slice.specPath)) {
    actions.push({ label: 'Build', icon: 'play', run: () => act.build(slice.specPath, false) });
  }
  if (ended) {
    actions.push({ label: 'Receipt', icon: 'output', run: () => act.open(receiptOf(slice)) });
  }
  if (slice.hasSpec) {
    actions.push({ label: 'Read the spec', icon: 'book', run: () => act.open(slice.specPath) });
  }
  if (slice.sessionId) {
    actions.push({ label: 'Its chat', icon: 'comment', run: () => act.openChat(slice.sessionId as string) });
  }
  const next = nextOf(slice);
  const record = slice.record;
  return {
    kind: `Slice · ${milestone.title}`,
    title: slice.title,
    status: markOf(slice),
    actions,
    body: (
      <>
        <SlicePath slice={slice} />
        {step !== 'done' ? (
          <div className={`slice-now slice-now-${step}`}>
            <h5>{step === 'failed' ? 'It failed' : step === 'planned' ? 'Not started' : 'Now'}</h5>
            <p>{sentence(step === 'failed' ? (record?.reason ?? 'it could not be finished') : lineOf(slice))}</p>
            {next ? <p className="sp-note">{next}</p> : null}
          </div>
        ) : null}
        <PanelSection title="What was asked">
          {slice.acceptance.total ? `${slice.acceptance.total} acceptance item${slice.acceptance.total === 1 ? '' : 's'}.` : 'Its spec lists no acceptance items yet.'}
          {bridge && slice.hasSpec ? (
            <details className="sp-fold">
              <summary>The spec</summary>
              <SpecText bridge={bridge} specPath={slice.specPath} />
            </details>
          ) : null}
        </PanelSection>
        <PanelSection title="Merge">
          {step === 'done' ? (
            record?.mergeCommit ? (
              <>
                Merged into <code>{record.mergedInto ?? 'your branch'}</code> as <code>{record.mergeCommit}</code>.
              </>
            ) : (
              'Merged.'
            )
          ) : step === 'merging' ? (
            <>
              Being merged into <code>{milestone.record?.branch ?? 'its milestone'}</code>.
            </>
          ) : (
            <>
              Not merged yet. When it is approved it is merged into <code>{milestone.record?.branch ?? "its milestone's branch"}</code> by itself.
            </>
          )}
        </PanelSection>
        <PanelSection title="Receipt">
          {ended ? (
            <Button variant="link" onClick={() => act.open(receiptOf(slice))}>
              Open its receipt
            </Button>
          ) : (
            <span className="sp-note">Written when the slice is done or has failed. One per slice.</span>
          )}
        </PanelSection>
        {bridge && slice.copyRunId ? <JobGit bridge={bridge} runId={slice.copyRunId} now={Date.now()} folded /> : null}
      </>
    ),
  };
}

/**
 * Home's rows for the roadmap's slices: what needs the user (a failed slice, a milestone waiting on
 * "commit first"), what is being worked on, and what was merged today. Each is the slice's own status line.
 */
export function sliceRows(plan: Plan | undefined, act: Pick<RoadmapActions, 'retry' | 'retryMilestone' | 'commitFirst'> & { openSlice(specPath: string): void }, now: number): { needs: InboxRow[]; working: InboxRow[]; done: InboxRow[] } {
  const rows = { needs: [] as InboxRow[], working: [] as InboxRow[], done: [] as InboxRow[] };
  const today = new Date(now).toDateString();
  for (const milestone of plan?.milestones ?? []) {
    if (milestone.record?.state === 'failed') {
      const commit = isCommitFirst(milestone.record.reason);
      rows.needs.push({
        key: `milestone:${milestone.id}`,
        status: commit ? 'needs' : 'prob',
        title: commit ? `${milestone.title} is ready to merge: commit first` : `${milestone.title} could not be merged`,
        meta: sentence(milestone.record.reason ?? 'it could not be merged'),
        actions: commit ? [{ label: 'Commit and carry on', run: act.commitFirst }] : [{ label: 'Retry', run: () => act.retryMilestone(milestone.id) }],
      });
    }
    for (const slice of milestone.slices) {
      const step = stepOf(slice);
      const row = { key: `slice:${slice.specPath}`, title: slice.title, meta: lineOf(slice), open: () => act.openSlice(slice.specPath) };
      if (step === 'failed') {
        rows.needs.push({ ...row, status: 'prob', actions: [{ label: 'Retry', run: () => act.retry(slice.specPath) }] });
      } else if (step === 'building' || step === 'checking' || step === 'merging') {
        rows.working.push({ ...row, status: 'work', actions: [] });
      } else if (step === 'done' && slice.record?.mergedAt && new Date(slice.record.mergedAt).toDateString() === today) {
        rows.done.push({ ...row, status: 'done', actions: [] });
      }
    }
  }
  rows.done.sort((a, b) => a.title.localeCompare(b.title)).reverse();
  return rows;
}

/** A milestone's own line under the roadmap, for places that show only that. */
export function milestoneLine(milestone: PlanMilestone): string {
  const done = doneIn(milestone);
  return milestone.record?.state === 'done' ? `Merged into ${milestone.record.baseBranch ?? 'your branch'}` : `${done} of ${milestone.slices.length} done`;
}

