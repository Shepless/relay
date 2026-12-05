import type { MouseEvent, ReactNode } from 'react';
import { useInRouterContext, useNavigate } from 'react-router';
import { milestoneProgress, milestoneStanding } from '../../../src/shared/needs';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { Markdown } from '../Markdown';
import { useClock } from '../ui';
import { Button, buttonClass } from '../Button';
import { tokenCount } from '../efficiency/SliceUsage';
import type { Totals } from '../roadmap/useTotals';
import type { PlanActions } from '../cockpit/Plan';
import type { RoadmapActions } from '../next/Roadmap';
import { Dot, FailureCard } from './Slices';
import { About, Bar, BarActions, Code, Disclosure, KeyValue } from '../kit';
import { ActionBar } from '../inside';
import { agoOf, tagOf, type SliceEntry } from './model';
import { urlForRoute } from './routes';

/**
 * A milestone's release on its page (docs/plans/relay-core.md, rule 7): ready, with what will run and its notes, and
 * Release (the owner's go; "Not yet" keeps it here, quietly); being released; released, with its version and when; or
 * failed, with what Lead found, what was already done, and buttons that name what they do.
 */
export function ReleaseBox({ milestone, more, now }: { milestone: PlanMilestone; more: Pick<RoadmapActions, 'release' | 'releaseNotYet' | 'fixRelease'>; now: number }) {
  const release = milestone.release as NonNullable<PlanMilestone['release']>;
  const notes = (
    <details className="k-fold">
      <summary>
        <b>Release notes</b>
      </summary>
      <Markdown text={release.notes} />
    </details>
  );
  if (release.state === 'released') {
    return (
      <section className="k-box" aria-label="Its release">
        <div className="k-line">
          <Dot of="ok" />
          <b>Released{release.version ? ` ${release.version}` : ''}</b>
          {release.releasedAt ? <span className="k-hint">{agoOf(release.releasedAt, now)}</span> : null}
        </div>
        {release.already ? <p className="rl-muted">{release.already}</p> : null}
        {notes}
      </section>
    );
  }
  if (release.state === 'releasing') {
    return (
      <section className="k-box" aria-label="Its release">
        <div className="k-line">
          <span className="k-spin" aria-hidden="true" />
          <b>Releasing</b>
        </div>
        <p className="rl-muted">{release.runs}</p>
      </section>
    );
  }
  if (release.state === 'failed') {
    return (
      <section className="k-box k-box-bad" aria-label="Its release">
        <h3>The release failed</h3>
        {release.found ? <p>{release.found}</p> : null}
        {release.already ? <p className="rl-muted">{release.already}</p> : null}
        {release.output ? (
          <details className="k-fold">
            <summary>
              <b>The output</b>
              <span className="rl-muted">the end of what failed</span>
            </summary>
            <pre className="rl-out">{release.output}</pre>
          </details>
        ) : null}
        <div className="k-line">
          {release.safe !== false ? (
            <Button variant="primary" onClick={() => more.release?.(milestone.id)}>
              Try the release again
            </Button>
          ) : null}
          <Button variant={release.safe === false ? 'primary' : 'secondary'} onClick={() => more.fixRelease?.(milestone.id)}>
            Ask Lead to fix the release
          </Button>
        </div>
      </section>
    );
  }
  return (
    <section className={`k-box${release.notYet ? '' : ' k-box-release'}`} aria-label="Its release">
      <h3>Ready to release</h3>
      <p className="rl-muted">
        {release.version ? `It would be ${release.version}. ` : ''}
        {release.runs}
      </p>
      {notes}
      <div className="k-line">
        <Button variant="primary" onClick={() => more.release?.(milestone.id)}>
          Release
        </Button>
        {release.notYet ? null : <Button onClick={() => more.releaseNotYet?.(milestone.id)}>Not yet</Button>}
      </div>
    </section>
  );
}

/** Where a milestone's report is: Efficiency › Reports for its project, with it chosen. */
export const reportUrl = (projectId: string, milestoneId: string): string =>
  urlForRoute({ kind: 'efficiency', tab: 'reports', scope: projectId, report: { projectId, milestoneId } });

const REPORT_TITLE = "Opens this milestone's report on the Efficiency page";

/** "Report ›": a link to the report, followed inside the app's router (outside one, as a plain link). */
function ReportLink({ to }: { to: string }) {
  return useInRouterContext() ? <RoutedReportLink to={to} /> : <a className={buttonClass('quiet', 'sm')} href={to} title={REPORT_TITLE}>Report ›</a>;
}

function RoutedReportLink({ to }: { to: string }) {
  const navigate = useNavigate();
  const follow = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    navigate(to);
  };
  return (
    <a className={buttonClass('quiet', 'sm')} href={to} title={REPORT_TITLE} onClick={follow}>
      Report ›
    </a>
  );
}

/** "n of m merged · 9.4M tokens on slices · ◇ 1.3M on questions  Report ›": a part with no records is left out.
 * With no cost figure there is no "Report ›" either: the link is part of the tokens, as the plan says, so it is left out on purpose. */
export function TotalsLine({ done, of, totals, report }: { done: number; of: number; totals?: Totals; report?: string }) {
  const parts = [`${done} of ${of} merged`];
  if (totals && totals.slices !== null) {
    parts.push(`${tokenCount(totals.slices)} tokens on slices`);
  }
  if (totals && totals.questions !== null) {
    parts.push(`◇ ${tokenCount(totals.questions)} on questions`);
  }
  return (
    <span>
      {parts.join(' · ')}
      {report && parts.length > 1 ? <> <ReportLink to={report} /></> : null}
    </span>
  );
}

/**
 * A milestone, as the right pane of the Roadmap page (the one place a milestone is shown): what it is for, how far it
 * is, what is asked of the owner (plan, release, or fix), the Roadmap's items for it (`children`), and a closed More
 * details disclosure. Its buttons go to the page bar.
 */
export function MilestonePage({ milestone, entries, actions, more, now: given, totals, report, children }: {
  milestone: PlanMilestone;
  entries: SliceEntry[];
  actions: Pick<PlanActions, 'planMilestone' | 'openChat' | 'build'>;
  more: RoadmapActions;
  /** The time now; left out, the shared clock's (`useClock`). */
  now?: number;
  /** What its slices and questions have cost; left out, only the merged count shows. */
  totals?: Totals;
  /** Its report's address (`reportUrl`), linked from the costs. */
  report?: string;
  /** The Roadmap page's items for this milestone. */
  children?: ReactNode;
}) {
  const now = useClock(given);
  const record = milestone.record;
  const { done } = milestoneProgress(milestone);
  const stands = milestoneStanding(milestone, milestone.status);
  const into = record?.baseBranch ?? 'your branch';
  const commitFirst = record?.failure?.owner === 'commit';
  const ready = entries.filter((entry) => milestone.ready.includes(entry.slice.specPath) && entry.phase === 'plan');
  const releaseReady = milestone.release?.state === 'ready' && !milestone.release.notYet;
  const chipClass = releaseReady ? 'k-chip-release' : stands.tone === 'quiet' ? '' : `k-chip-${stands.tone}`;
  const details: [string, ReactNode][] = [
    ['Release', milestone.release?.state === 'released' ? `Released${milestone.release.version ? ` ${milestone.release.version}` : ''}` : 'When its last slice merges'],
    ['Merges into', into],
    ...(record?.branch ? [['Branch', <Code>{record.branch}</Code>] as [string, ReactNode]] : []),
    ...(record?.mergeCommit ? [['Merge commit', <Code>{record.mergeCommit}</Code>] as [string, ReactNode]] : []),
    ['Slices', `${done} of ${entries.length} merged`],
  ];
  return (
    <>
      {/* (its buttons are all in the bar: build what is ready, or plan its slices; Delete under More unless it is all there is) */}
      <ActionBar>
        <BarActions
          actions={[
            // (always there: a chat with Lead about this milestone and its slices' plans)
            more.reviewMilestone ? { label: 'Review plan', icon: 'comment-discussion', title: 'Opens a chat with Lead about this milestone: what it is for, its slices and their plans', run: () => more.reviewMilestone?.(milestone.id) } : null,
            milestone.planning ? { label: 'Open its chat', run: () => actions.openChat(milestone.planning as string) } : null,
            !entries.length && !milestone.planning && milestone.canPlan ? { label: 'Plan its slices', primary: true, run: () => actions.planMilestone(milestone.id, milestone.title) } : null,
            ...ready.map((entry, index) => ({ label: `Build slice ${entry.n}`, primary: index === 0, rare: index > 0, title: `Builds ${entry.slice.title} on its own branch, tests it, has it checked and merges it`, run: () => actions.build(entry.slice.specPath) })),
            more.deleteMilestone && record?.state !== 'merging' ? { label: 'Delete', danger: true, title: 'Removes it from the roadmap with its slice plans, after asking once', run: () => more.deleteMilestone?.(milestone.id) } : null,
          ]}
        />
      </ActionBar>
      <About
        chip={<span className={`k-chip k-chip-accent${chipClass ? ` ${chipClass}` : ''}`}>{stands.word}</span>}
        where={tagOf(milestone)}
        heading={milestone.title}
      >
        {milestone.summary[0] ?? milestone.hint}
      </About>
      {entries.length ? (
        <div className="k-meter ms-meter">
          <Bar value={done} of={entries.length} says={`${done} of ${entries.length} merged`} />
          <TotalsLine done={done} of={entries.length} totals={totals} report={report} />
        </div>
      ) : null}
      {/* (its release, the last step: ready for the owner's go, released, or what went wrong) */}
      {milestone.release ? <ReleaseBox milestone={milestone} more={more} now={now} /> : null}
      {!entries.length ? (
        <section className="k-box">
          <h3>{milestone.planning ? 'Being broken into slices now' : 'Not broken into slices yet'}</h3>
          <p className="rl-muted">Lead and the Architect write its slices, each with what it is for and its checks. They appear here by themselves; nothing is built until you start it.</p>
        </section>
      ) : record?.state === 'failed' ? (
        <>
          <h2 className="rl-s">Waiting on you</h2>
          <FailureCard
            reason={record.reason ?? 'it could not be merged'}
            failure={record.failure ?? (commitFirst ? { owner: 'commit', branch: null, again: '', output: null, tried: [] } : null)}
            onAgain={() => more.retryMilestone(milestone.id)}
            onFix={more.fixMilestone ? () => more.fixMilestone?.(milestone.id) : undefined}
            onSettle={more.settleMilestone ? (action) => more.settleMilestone?.(milestone.id, action) : undefined}
            onCommit={{ label: 'Commit and carry on', title: 'Asks for a commit message, commits your uncommitted changes with it, and the merge carries on by itself', run: more.commitFirst }}
          >
            <p className="rl-muted">
              Every slice is done, but the milestone is not merged into <code>{into}</code> yet.
            </p>
          </FailureCard>
        </>
      ) : record?.state === 'done' && done === entries.length ? (
        <div className="k-line">
          <Dot of="ok" />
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
      ) : record?.state === 'merging' ? (
        <div className="k-line">
          <span className="k-spin" aria-hidden="true" />
          <span>
            Being merged into <code>{into}</code>: brought up to date with it and tested first.
          </span>
        </div>
      ) : null}
      {children}
      <div>
        <Disclosure label="More details">
          <KeyValue rows={details} />
        </Disclosure>
      </div>
    </>
  );
}

