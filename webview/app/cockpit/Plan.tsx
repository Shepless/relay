import { useEffect, useState } from 'react';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { Bridge } from '../bridge';
import { Icon, RelayMark } from '../ui';

/** Where a slice stands, in plain words. */
export const SLICE_WORDS: Record<PlanSlice['status'], { label: string; tone: string; title: string }> = {
  draft: { label: 'Not agreed', tone: 'idle', title: 'Its spec has not been agreed yet. Agree it, or have it reviewed, before it is built.' },
  agreed: { label: 'Ready to build', tone: 'waiting', title: 'Its spec is agreed. It can be built.' },
  drifted: { label: 'Changed since agreed', tone: 'failed', title: 'Its spec was edited after it was agreed. Agree it again before it is built.' },
  building: { label: 'Being built', tone: 'working', title: 'Agents are building this now.' },
  verified: { label: 'Built and checked', tone: 'done', title: 'It was built, reviewed and its checks were confirmed.' },
  shipped: { label: 'Done', tone: 'done', title: 'It is built and in the project.' },
};

export interface PlanActions {
  build(specPath: string, agree: boolean): void;
  review(specPath: string): void;
  tick(specPath: string, checked: boolean): void;
  open(path: string): void;
  openChat(sessionId: string): void;
  planMilestone(id: string, title: string): void;
  planRoadmap(): void;
  /** Closes the question about a spec that is not agreed. */
  cancel(): void;
}

/** A spec that is not agreed is not built without a yes: agree it, have it reviewed, or stop. */
export function SignOff({ slice, why, actions }: { slice: PlanSlice; why: 'draft' | 'drifted'; actions: PlanActions }) {
  return (
    <div className="plan-signoff" role="group" aria-label="Agree the spec">
      <div>
        <Icon name="warning" /> {why === 'drifted' ? 'This spec was changed after it was agreed.' : 'This spec has not been agreed yet.'} Agents build exactly what it says, so read it first.
      </div>
      <div className="sub-actions">
        <button type="button" className="btn sm primary" onClick={() => actions.build(slice.specPath, true)}>
          <Icon name="check" /> Agree and build
        </button>
        <button type="button" className="btn sm" title="Reviewers read the spec and say what is missing or unclear. Nothing is built." onClick={() => actions.review(slice.specPath)}>
          <Icon name="eye" /> Have it reviewed first
        </button>
        <button type="button" className="btn sm" onClick={() => actions.open(slice.specPath)}>
          <Icon name="go-to-file" /> Read the spec
        </button>
        <button type="button" className="link" onClick={actions.cancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** One slice: its name, where it stands, what it waits on, and the one next thing to do. */
export function SliceRow({ slice, asking, actions, planning = false }: { slice: PlanSlice; asking?: 'draft' | 'drifted'; actions: PlanActions; planning?: boolean }) {
  const words = SLICE_WORDS[slice.status];
  const finished = slice.status === 'verified' || slice.status === 'shipped' || slice.checked;
  const checks = slice.acceptance;
  return (
    <div className={`plan-slice${finished ? ' finished' : ''}`}>
      <div className="plan-slice-line">
        <input type="checkbox" checked={finished} aria-label={`${slice.title} is done`} title={slice.checked ? 'Ticked as done. Untick to reopen it.' : 'Tick to mark it as done yourself'} disabled={slice.status === 'building' || (finished && !slice.checked)} onChange={(event) => actions.tick(slice.specPath, event.target.checked)} />
        {slice.hasSpec ? (
          <button type="button" className="plan-slice-title link" title="Open its spec" onClick={() => actions.open(slice.specPath)}>
            {slice.title}
          </button>
        ) : (
          <span className="plan-slice-title">{slice.title}</span>
        )}
        {checks.total ? (
          <span className="hint" title="The spec's acceptance checks, and how many the last build was shown to meet">
            {checks.met === null ? `${checks.total} check${checks.total === 1 ? '' : 's'}` : `${checks.met} of ${checks.total} checks met`}
          </span>
        ) : null}
        {slice.hasSpec ? (
          <span className={`pill tone-${words.tone}`} title={words.title}>
            {slice.status === 'building' ? <RelayMark /> : null} {words.label}
          </span>
        ) : (
          <span className="pill tone-idle" title={`It is in the list, but its spec (${slice.specFile}) has not been written yet. It can be built once it has one.`}>
            {planning ? 'Spec being written' : 'No spec yet'}
          </span>
        )}
        {slice.status === 'building' && slice.sessionId ? (
          <button type="button" className="btn sm" onClick={() => actions.openChat(slice.sessionId as string)}>
            <Icon name="comment" /> Open its chat
          </button>
        ) : !finished && slice.hasSpec ? (
          <button type="button" className="btn sm primary" title={slice.blockedOn.length ? `It is waiting on: ${slice.blockedOn.join(', ')}. You can still build it.` : 'Agents build it, review it and check it against its spec'} onClick={() => actions.build(slice.specPath, false)}>
            <Icon name="play" /> Build
          </button>
        ) : null}
        {slice.report ? (
          <button type="button" className="btn sm" title={`Job report from ${slice.report.date}: ${slice.report.verdict}, ${slice.report.tries} ${slice.report.tries === 1 ? 'try' : 'tries'}`} onClick={() => actions.open(slice.report?.path ?? '')}>
            <Icon name="output" /> Report
          </button>
        ) : null}
      </div>
      {slice.blockedOn.length && !finished ? (
        <div className="plan-waits hint">
          <Icon name="clock" /> Waiting on: {slice.blockedOn.join(', ')}
        </div>
      ) : null}
      {asking ? <SignOff slice={slice} why={asking} actions={actions} /> : null}
    </div>
  );
}

/** A milestone: how far along it is, and its slices when opened. */
export function MilestoneCard({ milestone, asking, actions, open }: { milestone: PlanMilestone; asking?: { specPath: string; why: 'draft' | 'drifted' }; actions: PlanActions; open?: boolean }) {
  const building = milestone.tone === 'working';
  const done = milestone.total > 0 && milestone.done >= milestone.total;
  const share = milestone.total ? Math.round((milestone.done / milestone.total) * 100) : 0;
  return (
    <details className="sub plan-milestone" open={open ?? (building || milestone.tone === 'waiting' || (!done && milestone.total > 0))}>
      <summary>
        <Icon name="milestone" />
        <span className="sub-name">{milestone.title}</span>
        <span className="spacer" />
        {milestone.total ? (
          <>
            <span className="bar plan-bar" aria-hidden="true">
              <i style={{ width: `${share}%` }} />
            </span>
            <span className="hint">
              {milestone.done} of {milestone.total} done
            </span>
          </>
        ) : null}
        <span className={`pill tone-${milestone.tone}`} title={milestone.hint}>
          {milestone.planning ? <RelayMark /> : null} {milestone.status}
        </span>
      </summary>
      <div className="sub-body">
        {milestone.summary.length ? <div className="sub-note spaced">{milestone.summary.join(' ')}</div> : null}
        {milestone.planning ? (
          <div className="plan-planning">
            <RelayMark /> This milestone is still being planned. Slices and their specs appear here as they are written.
            <button type="button" className="link" onClick={() => actions.openChat(milestone.planning as string)}>
              Open its chat
            </button>
          </div>
        ) : null}
        {milestone.slices.map((slice) => (
          <SliceRow key={slice.specPath} slice={slice} asking={asking?.specPath === slice.specPath ? asking.why : undefined} actions={actions} planning={!!milestone.planning} />
        ))}
        {!milestone.slices.length && !milestone.planning ? (
          <div className="sub-note">
            {milestone.hint} A slice is one piece of work small enough to build and check in one go.
          </div>
        ) : null}
        <div className="sub-actions">
          {milestone.canPlan ? (
            <button type="button" className="btn sm primary" title="The agent in charge writes the slices and their specs with you, in a chat" onClick={() => actions.planMilestone(milestone.id, milestone.title)}>
              <Icon name="list-ordered" /> Plan this milestone
            </button>
          ) : null}
          {milestone.roadmapPath ? (
            <button type="button" className="btn sm" onClick={() => actions.open(milestone.roadmapPath as string)}>
              <Icon name="go-to-file" /> Open its list
            </button>
          ) : null}
        </div>
      </div>
    </details>
  );
}

export function PlanView({ plan, asking, actions }: { plan: Plan; asking?: { specPath: string; why: 'draft' | 'drifted' }; actions: PlanActions }) {
  if (!plan.hasRoadmap && plan.planning) {
    return (
      <div className="empty-card">
        <div className="empty-card-head">
          <RelayMark /> Your plan is being written
        </div>
        <span>It appears here as soon as it is written.</span>
        <div className="sub-actions">
          <button type="button" className="btn sm" onClick={() => actions.openChat(plan.planning as string)}>
            <Icon name="comment" /> Open its chat
          </button>
        </div>
      </div>
    );
  }
  if (!plan.hasRoadmap) {
    return (
      <div className="empty-card">
        <div className="empty-card-head">
          <Icon name="milestone" /> No plan yet
        </div>
        <span>A plan is your project as milestones, each broken into slices: pieces of work small enough for agents to build, review and check in one go.</span>
        <span>It lives in .relay/roadmap.md, so it is yours to read and edit.</span>
        <div className="sub-actions">
          <button type="button" className="btn sm primary" disabled={!plan.hasProject} title={plan.hasProject ? 'Opens a chat where the agent in charge drafts the plan with you' : 'Open a project folder first'} onClick={actions.planRoadmap}>
            <Icon name="add" /> Plan a roadmap with Lead
          </button>
        </div>
      </div>
    );
  }
  const share = plan.total ? Math.round((plan.done / plan.total) * 100) : 0;
  return (
    <>
      <div className="knowledge-sum plan-sum">
        <Icon name={plan.total && plan.done >= plan.total ? 'pass-filled' : 'milestone'} />
        <b>{plan.title}</b>
        {plan.total ? (
          <>
            <span className="bar plan-bar" aria-hidden="true">
              <i style={{ width: `${share}%` }} />
            </span>
            <span className="hint">
              {plan.done} of {plan.total} slice{plan.total === 1 ? '' : 's'} done
            </span>
          </>
        ) : (
          <span className="hint">No slices yet.</span>
        )}
      </div>
      {plan.problems.length ? (
        <div className="problem" role="status">
          {plan.problems.length === 1 ? 'One thing in the plan files could not be read:' : `${plan.problems.length} things in the plan files could not be read:`}
          <ul>
            {plan.problems.slice(0, 5).map((problem, index) => (
              <li key={index}>{problem}</li>
            ))}
            {plan.problems.length > 5 ? <li>and {plan.problems.length - 5} more</li> : null}
          </ul>
        </div>
      ) : null}
      <div className="subs">
        {plan.milestones.map((milestone) => (
          <MilestoneCard key={milestone.id} milestone={milestone} asking={asking} actions={actions} />
        ))}
      </div>
    </>
  );
}

/** The Plan tab: the roadmap, what is done, and a button to build what is next. */
export function PlanTab({ bridge }: { bridge: Bridge }) {
  const [plan, setPlan] = useState<Plan | undefined>();
  const [asking, setAsking] = useState<{ specPath: string; why: 'draft' | 'drifted' } | undefined>();
  const [note, setNote] = useState<string | undefined>();
  useEffect(() => {
    const load = () => void bridge.host('host.plan.get', {}).then((answer) => answer.ok && setPlan(answer.value));
    load();
    let waiting = 0;
    const offTeam = bridge.onTeam(load);
    // (a job starting or ending changes where its slice stands)
    const offChanges = bridge.onChanges(() => {
      waiting ||= window.setTimeout(() => {
        waiting = 0;
        load();
      }, 1000);
    });
    return () => {
      offTeam();
      offChanges();
      window.clearTimeout(waiting);
    };
  }, [bridge]);
  if (!plan) {
    return <p className="empty">Loading…</p>;
  }
  const said = (answer: { ok: true; value: { problem: string | null } } | { ok: false }, fallback: string) => setNote(answer.ok ? (answer.value.problem ?? undefined) : fallback);
  const actions: PlanActions = {
    build: (specPath, agree) =>
      void bridge.host('host.plan.build', { specPath, agree }).then((answer) => {
        said(answer, 'It could not be started.');
        setAsking(answer.ok && answer.value.needsAgreement ? { specPath, why: answer.value.needsAgreement } : undefined);
      }),
    review: (specPath) =>
      void bridge.host('host.plan.review', { specPath }).then((answer) => {
        said(answer, 'The review could not be started.');
        setAsking(undefined);
      }),
    tick: (specPath, checked) => void bridge.host('host.plan.tick', { specPath, checked }).then((answer) => said(answer, 'It could not be ticked.')),
    open: (target) => void bridge.host('host.plan.open', { path: target }),
    openChat: (sessionId) => void bridge.host('host.openChat', { sessionId }),
    planMilestone: (id, title) => void bridge.host('host.plan.milestone', { id, title }).then((answer) => said(answer, 'It could not be started.')),
    planRoadmap: () => void bridge.host('host.plan.roadmap', {}).then((answer) => said(answer, 'It could not be started.')),
    cancel: () => setAsking(undefined),
  };
  return (
    <>
      {note ? (
        <div className="problem" role="status">
          {note}
        </div>
      ) : null}
      <PlanView plan={plan} asking={asking} actions={actions} />
    </>
  );
}
