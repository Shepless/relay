import { useEffect, useState } from 'react';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { Bridge } from '../bridge';
import { Icon, RelayMark, ago } from '../ui';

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
  /** Agrees a spec as it stands, without building it. */
  agree(specPath: string): void;
  tick(specPath: string, checked: boolean): void;
  open(path: string): void;
  openChat(sessionId: string): void;
  planMilestone(id: string, title: string): void;
  planRoadmap(): void;
  /** Opens a milestone as a map in its own tab. Not offered on the map itself. */
  map?(id: string, title: string): void;
  /** Starts every ready slice of a milestone, up to the limit on builds at once. */
  buildReady?(id: string): void;
  /** Adds a built and checked slice's work to the project, or tries again. */
  land?(specPath: string): void;
  /** Hands work that could not be added back to its chat to be fixed. */
  fixLanding?(specPath: string): void;
  /** Asks for the command that runs the project's tests. */
  setCheck?(): void;
  /** Puts away the line about a slice that was built and checked. */
  dismiss?(specPath: string): void;
  /** Closes the question about a spec that is not agreed. */
  cancel(): void;
}

/** A spec that is not agreed is not built without a yes: agree it, have it reviewed, or stop. */
export type Asking = 'draft' | 'drifted';

export function SignOff({ slice, why, actions }: { slice: PlanSlice; why: Asking; actions: PlanActions }) {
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
        <button type="button" className="btn sm" title="Marks the spec as agreed. Nothing is built." onClick={() => actions.agree(slice.specPath)}>
          Agree only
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

const LANDING: Record<NonNullable<PlanSlice['landing']>['state'], string> = {
  waiting: 'Built and checked. Its work is in its own copy, not in your project yet.',
  adding: 'Adding its work to your project: combining it with what was added since, and testing again.',
  clash: 'Not added: it clashes with work added to your project since it began.',
  tests_failed: 'Not added: once combined with what was added since, the tests fail.',
  refused: 'Not added: the tests were not allowed to run on the combined work.',
  blocked: 'Not added.',
};

/** Where a finished slice's work stands on its way into the project, with what can be done about it. */
export function Landing({ slice, actions }: { slice: PlanSlice; actions: PlanActions }) {
  const landing = slice.landing;
  if (!landing) {
    return null;
  }
  const stopped = landing.state !== 'waiting' && landing.state !== 'adding';
  return (
    <div className={`plan-landing${stopped ? ' stopped' : ''}`} role="status">
      {landing.state === 'adding' ? <RelayMark /> : <Icon name={stopped ? 'warning' : 'info'} />}
      <span>
        {LANDING[landing.state]}
        {landing.state === 'clash' && landing.files.length ? ` Files: ${landing.files.join(', ')}.` : ''}
        {landing.state === 'blocked' && landing.text ? ` ${landing.text}` : ''}
      </span>
      {(landing.state === 'clash' || landing.state === 'tests_failed') && actions.fixLanding ? (
        <button type="button" className="btn sm primary" title="Tells the chat that built it what went wrong, so its builder can settle it in the build's own copy. When that is done, Relay tries adding it again by itself." onClick={() => actions.fixLanding?.(slice.specPath)}>
          Have it fixed
        </button>
      ) : null}
      {landing.state !== 'adding' && actions.land ? (
        <button type="button" className={`btn sm${landing.state === 'waiting' ? ' primary' : ''}`} onClick={() => actions.land?.(slice.specPath)}>
          {landing.state === 'waiting' ? 'Add to my project' : 'Try again'}
        </button>
      ) : null}
    </div>
  );
}

/** One slice: its name, where it stands, what it waits on, and the one next thing to do. */
export function SliceRow({ slice, asking, actions, planning = false, link, next = false, onFocus }: { slice: PlanSlice; asking?: Asking; actions: PlanActions; planning?: boolean; link?: 'this' | 'needed' | 'unlocked' | 'other'; next?: boolean; onFocus?(specPath: string | undefined): void }) {
  const words = SLICE_WORDS[slice.status];
  const finished = slice.status === 'verified' || slice.status === 'shipped' || slice.checked;
  const checks = slice.acceptance;
  // Locked: it cannot be built until what it needs is done
  const waiting = slice.blockedOn.length > 0 && !finished && slice.status !== 'building';
  const lockedWhy = `Locked until ${slice.blockedOn.length === 1 ? `"${slice.blockedOn[0]}" is` : `${slice.blockedOn.length} slices are`} done${slice.blockedOn.length > 1 ? `: ${slice.blockedOn.join(', ')}` : ''}.`;
  return (
    <div className={`plan-slice${finished ? ' finished' : ''}${waiting ? ' locked' : ''}${link ? ` link-${link}` : ''}`} onMouseEnter={onFocus ? () => onFocus(slice.specPath) : undefined} onMouseLeave={onFocus ? () => onFocus(undefined) : undefined} onFocus={onFocus ? () => onFocus(slice.specPath) : undefined} onBlur={onFocus ? () => onFocus(undefined) : undefined}>
      <div className="plan-slice-line">
        {/* The box is the tick in the milestone's list, no more: Relay ticks it when the work is in the project, and it is the user's to change */}
        <input type="checkbox" checked={slice.checked} aria-label={`${slice.title} is done`} title={waiting ? lockedWhy : slice.checked ? 'Ticked as done in the milestone\'s list. Untick to reopen it.' : 'Tick to mark it as done yourself'} disabled={waiting || slice.status === 'building'} onChange={(event) => actions.tick(slice.specPath, event.target.checked)} />
        {waiting ? (
          <span className="plan-lock" title={lockedWhy}>
            <Icon name="lock" />
          </span>
        ) : null}
        {slice.hasSpec ? (
          <button type="button" className="plan-slice-title link" title="Open its spec" onClick={() => actions.open(slice.specPath)}>
            {slice.title}
          </button>
        ) : (
          <span className="plan-slice-title">{slice.title}</span>
        )}
        {checks.total && checks.met !== null ? (
          <span className="hint" title="The spec's acceptance checks, and how many the last build was shown to meet">
            {checks.met} of {checks.total} checks met
          </span>
        ) : null}
        {slice.noTests && finished ? (
          <span className="work-pill" title="No test run was recorded for the files as they ended up, so it was judged by its reviewers and its acceptance items.">
            no test run
          </span>
        ) : null}
        {waiting ? null : slice.hasSpec ? (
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
                ) : null}
        {!finished && slice.hasSpec && !waiting && (slice.status === 'draft' || slice.status === 'drifted') ? (
          <button type="button" className="btn sm" title={slice.status === 'drifted' ? 'The spec was changed after it was agreed. Read it, then agree it as it stands now.' : 'Read the spec, then agree it. Agents build exactly what an agreed spec says.'} onClick={() => actions.agree(slice.specPath)}>
            <Icon name="check" /> Agree
          </button>
        ) : null}
        {slice.status === 'building' && slice.sessionId ? null : !finished && slice.hasSpec && !waiting ? (
          <button type="button" className={`btn sm${next ? ' primary' : ''}`} title="Agents build it, review it and check it against its spec" onClick={() => actions.build(slice.specPath, false)}>
            <Icon name="play" /> Build
          </button>
        ) : null}
        {slice.report ? (
          <button type="button" className="btn sm" title={`Job report from ${slice.report.date}: ${slice.report.verdict}, ${slice.report.tries} ${slice.report.tries === 1 ? 'try' : 'tries'}`} onClick={() => actions.open(slice.report?.path ?? '')}>
            <Icon name="output" /> Report
          </button>
        ) : null}
      </div>
      {slice.landing ? <Landing slice={slice} actions={actions} /> : null}
      {asking ? <SignOff slice={slice} why={asking} actions={actions} /> : null}
    </div>
  );
}

const isDone = (slice: PlanSlice) => slice.checked || slice.status === 'verified' || slice.status === 'shipped';

/** A milestone's slices as steps, in order: done when all its slices are, open when one of them waits on nothing. */
export function stepsIn(slices: PlanSlice[]): { n: number; slices: PlanSlice[]; done: boolean; open: boolean }[] {
  const numbers = [...new Set(slices.map((slice) => slice.step))].sort((a, b) => a - b);
  return numbers.map((n) => {
    const inStep = slices.filter((slice) => slice.step === n);
    return { n, slices: inStep, done: inStep.every(isDone), open: inStep.some((slice) => !isDone(slice) && !slice.blockedOn.length) };
  });
}

/** A milestone: how far along it is, and its slices when opened. */
export function MilestoneCard({ milestone, asking, actions, open, focused }: { milestone: PlanMilestone; asking?: { specPath: string; why: Asking }; actions: PlanActions; open?: boolean; focused?: string }) {
  const [pointed, setPointed] = useState<string | undefined>(focused);
  const focus = milestone.slices.find((slice) => slice.specPath === pointed && (slice.needs.length || slice.unlocks.length));
  const linkOf = (slice: PlanSlice) => (!focus ? undefined : slice.specPath === focus.specPath ? 'this' : focus.needs.includes(slice.specPath) ? 'needed' : focus.unlocks.includes(slice.specPath) ? 'unlocked' : 'other');
  const steps = stepsIn(milestone.slices);
  const share = milestone.total ? Math.round((milestone.done / milestone.total) * 100) : 0;
  // Closed until the user opens it: the tab starts as a short list of milestones
  return (
    <details className="sub plan-milestone" open={open || undefined}>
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
        {steps.map((step) => (
          <div key={step.n} className={`plan-step${step.done ? ' done' : ''}`}>
            {steps.length > 1 ? (
              <div className="plan-step-head">
                <span className={`plan-step-n${step.done ? ' done' : step.open ? ' open' : ''}`}>{step.done ? <Icon name="check" /> : step.n}</span>
                <span>Step {step.n}</span>
              </div>
            ) : null}
            {step.slices.map((slice) => (
              <SliceRow key={slice.specPath} slice={slice} asking={asking?.specPath === slice.specPath ? asking.why : undefined} actions={actions} planning={!!milestone.planning} link={linkOf(slice)} next={slice.specPath === milestone.next} onFocus={setPointed} />
            ))}
          </div>
        ))}
        {!milestone.slices.length && !milestone.planning ? (
          <div className="sub-note">
            {milestone.hint} A slice is one piece of work small enough to build and check in one go.
          </div>
        ) : null}
        <div className="sub-actions">
          {milestone.ready.length > 1 && actions.buildReady ? (
            <button type="button" className="btn sm primary" title="These slices do not need each other, so they are built at the same time, each in its own copy of the project" onClick={() => actions.buildReady?.(milestone.id)}>
              <Icon name="run-all" /> Build all {milestone.ready.length} that are ready
            </button>
          ) : null}
          {milestone.serial && milestone.ready.length < 2 ? (
            <span className="hint" title='Slices are built side by side only when each says which files it changes ("lanes:" in the milestone&apos;s list) and those do not meet. Otherwise their work would clash when added to the project.'>
              Built one at a time: these slices may change the same files.
            </span>
          ) : null}
          {milestone.canPlan ? (
            <button type="button" className="btn sm primary" title="The agent in charge writes the slices and their specs with you, in a chat" onClick={() => actions.planMilestone(milestone.id, milestone.title)}>
              <Icon name="list-ordered" /> Plan this milestone
            </button>
          ) : null}
          {milestone.roadmapPath ? (
            <button type="button" className="link" title="Opens the file that lists this milestone's slices" onClick={() => actions.open(milestone.roadmapPath as string)}>
              Open its list
            </button>
          ) : null}
        </div>
      </div>
    </details>
  );
}

export function PlanView({ plan, asking, actions }: { plan: Plan; asking?: { specPath: string; why: Asking }; actions: PlanActions }) {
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
        <span className="spacer" />
        {actions.map && plan.milestones.length > 1 ? (
          <button type="button" className="btn sm" title="Opens the whole roadmap as a picture: its milestones in order, each with how far along it is" onClick={() => actions.map?.('', '')}>
            <Icon name="type-hierarchy" /> Show map
          </button>
        ) : null}
      </div>
      {plan.check === null && plan.total > 0 ? (
        <div className="plan-nocheck" role="status">
          <Icon name="warning" />
          <span>Relay does not know how to run this project's tests, so builds are not tested by Relay.</span>
          {actions.setCheck ? (
            <button type="button" className="btn sm" onClick={actions.setCheck}>
              Set the test command
            </button>
          ) : null}
        </div>
      ) : plan.check !== null && plan.total > 0 && actions.setCheck ? (
        <div className="plan-check hint">
          Tests: <code>{plan.check}</code>{' '}
          <button type="button" className="link" onClick={actions.setCheck}>
            Change
          </button>
        </div>
      ) : null}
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

/** On the Dashboard: slices that were just built and checked, each with what can be built next. */
/** The slices that can be worked on next, in roadmap order: agreed ones to build, and specs waiting to be agreed. */
export function nextSlices(plan: Plan, limit = 5): { milestone: PlanMilestone; slice: PlanSlice; ready: boolean; state: 'ready' | 'waiting' | 'agree' }[] {
  const found: { milestone: PlanMilestone; slice: PlanSlice; ready: boolean; state: 'ready' | 'waiting' | 'agree' }[] = [];
  // (a milestone still being planned is not offered: its slices are being written)
  for (const milestone of plan.milestones.filter((candidate) => !candidate.planning)) {
    for (const slice of milestone.slices) {
      const open = !slice.checked && slice.hasSpec && !slice.blockedOn.length && !slice.runId && (slice.status === 'agreed' || slice.status === 'draft' || slice.status === 'drifted');
      if (open) {
        // Agreed: ready to build now, or waiting its turn (builds at the most allowed, or one that may change the same files is under way)
        const state = slice.status !== 'agreed' ? 'agree' : milestone.ready.includes(slice.specPath) ? 'ready' : 'waiting';
        found.push({ milestone, slice, ready: state === 'ready', state });
      }
    }
  }
  const order = { ready: 0, waiting: 1, agree: 2 };
  return found.sort((a, b) => order[a.state] - order[b.state]).slice(0, limit);
}

/** The Dashboard's "Next": what can be built now, what waits its turn, and what waits for its spec to be agreed. */
export function PlanNext({ plan, actions, note, told }: { plan: Plan; actions: PlanActions; note?: string; told?: string }) {
  const next = nextSlices(plan);
  if (!next.length) {
    return null;
  }
  // (several that can be built at once in one milestone, by the Plan tab's own rule: one button starts them all)
  const together = plan.milestones.find((milestone) => !milestone.planning && milestone.ready.length > 1);
  return (
    <section className="dz" aria-label="Next">
      <div className="dz-head">
        <h2>Next</h2>
        <span className="spacer" />
        {together && actions.buildReady ? (
          <button type="button" className="btn sm" title={`Builds up to ${plan.limit} at the same time, each in its own copy of the project`} onClick={() => actions.buildReady?.(together.id)}>
            <Icon name="run-all" /> Build all {together.ready.length} ready in {together.title}
          </button>
        ) : null}
      </div>
      {note ? (
        <div className="problem" role="alert">
          {note}
        </div>
      ) : told ? (
        <div className="said" role="status">
          {told}
        </div>
      ) : null}
      {next.map(({ milestone, slice, state }) => (
        <div key={slice.specPath} className="next-row">
          <Icon name={state === 'agree' ? 'edit' : 'circle-large-outline'} />
          <span className="next-text">
            <button type="button" className="link" title="Read its spec" onClick={() => actions.open(slice.specPath)}>
              {slice.title}
            </button>
            <span className="next-where">{state === 'ready' ? milestone.title : state === 'waiting' ? `${milestone.title} · waits its turn` : `${milestone.title} · spec to agree`}</span>
          </span>
          {state === 'agree' ? (
            <button type="button" className="btn sm" title="Agents build exactly what an agreed spec says" onClick={() => actions.agree(slice.specPath)}>
              <Icon name="check" /> Agree
            </button>
          ) : (
            <button type="button" className={`btn sm${state === 'ready' ? ' primary' : ''}`} title={state === 'ready' ? 'Agents build it, review it and check it against its spec' : 'Other builds are under way (or may change the same files). Building now says why it has to wait.'} onClick={() => actions.build(slice.specPath, false)}>
              <Icon name="play" /> Build
            </button>
          )}
        </div>
      ))}
    </section>
  );
}

/** One finished piece of work on the Dashboard: a slice built and checked, or a chat marked done. */
export interface Completed {
  title: string;
  at: number;
  sessionId: string;
  reportPath: string | null;
  slice: boolean;
}

/** The last few things finished, newest first: slices built and checked, and chats that are done (a slice's own chat once). */
export function completedWork(news: Plan['recent'], recent: { sessionId: string; title: string; startedAt: number; endedAt: number | null }[], limit = 5): Completed[] {
  const slices: Completed[] = news.map((entry) => ({ title: entry.title, at: entry.at, sessionId: entry.sessionId, reportPath: entry.reportPath, slice: true }));
  const shown = new Set(slices.map((entry) => entry.sessionId));
  const chats: Completed[] = recent.filter((work) => !shown.has(work.sessionId)).map((work) => ({ title: work.title, at: work.endedAt ?? work.startedAt, sessionId: work.sessionId, reportPath: null, slice: false }));
  return [...slices, ...chats].sort((a, b) => b.at - a.at).slice(0, limit);
}

/** The Dashboard's "Recently completed". */
export function RecentlyCompleted({ items, now, actions }: { items: Completed[]; now: number; actions: Pick<PlanActions, 'open' | 'openChat'> }) {
  if (!items.length) {
    return null;
  }
  return (
    <section className="dz" aria-label="Recently completed">
      <div className="dz-head">
        <h2>Recently completed</h2>
      </div>
      {items.map((item) => (
        <div key={item.sessionId} className="done-row">
          <Icon name="pass-filled" />
          <span className="next-text">
            <button type="button" className="link" title="Open the chat" onClick={() => actions.openChat(item.sessionId)}>
              {item.title}
            </button>
            <span className="next-where">{item.slice ? 'Built and checked' : 'Done'} · {ago(item.at, now)}</span>
          </span>
          {item.reportPath ? (
            <button type="button" className="link" onClick={() => actions.open(item.reportPath as string)}>
              Report
            </button>
          ) : null}
        </div>
      ))}
    </section>
  );
}

/** The plan, kept up to date, with everything that can be done to it. Shared by the Plan tab and the map. */
export function usePlan(bridge: Bridge): { plan: Plan | undefined; asking: { specPath: string; why: Asking } | undefined; note: string | undefined; told?: string; actions: PlanActions } {
  const [plan, setPlan] = useState<Plan | undefined>();
  const [asking, setAsking] = useState<{ specPath: string; why: Asking } | undefined>();
  const [note, setNote] = useState<string | undefined>();
  // (something done, said plainly: not a problem)
  const [told, setTold] = useState<string | undefined>();
  useEffect(() => {
    const load = () => void bridge.host('host.plan.get', {}).then((answer) => answer.ok && setPlan(answer.value));
    load();
    let waiting = 0;
    const offTeam = bridge.on(['plan', 'team'], load);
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
  const said = (answer: { ok: true; value: { problem: string | null } } | { ok: false }, fallback: string) => setNote(answer.ok ? (answer.value.problem ?? undefined) : fallback);
  const actions: PlanActions = {
    build: (specPath, agree) => {
      void bridge.host('host.plan.build', { specPath, agree }).then((answer) => {
        said(answer, 'It could not be started.');
        setAsking(answer.ok && answer.value.needsAgreement ? { specPath, why: answer.value.needsAgreement } : undefined);
      });
    },
    review: (specPath) =>
      void bridge.host('host.plan.review', { specPath }).then((answer) => {
        said(answer, 'The review could not be started.');
        setAsking(undefined);
      }),
    agree: (specPath) =>
      void bridge.host('host.plan.agree', { specPath }).then((answer) => {
        said(answer, 'It could not be marked as agreed.');
        setAsking(undefined);
      }),
    tick: (specPath, checked) => void bridge.host('host.plan.tick', { specPath, checked }).then((answer) => said(answer, 'It could not be ticked.')),
    open: (target) => void bridge.host('host.plan.open', { path: target }),
    openChat: (sessionId) => void bridge.host('host.openChat', { sessionId }),
    planMilestone: (id, title) => void bridge.host('host.plan.milestone', { id, title }).then((answer) => said(answer, 'It could not be started.')),
    planRoadmap: () => void bridge.host('host.plan.roadmap', {}).then((answer) => said(answer, 'It could not be started.')),
    map: (id, title) => void bridge.host('host.plan.map', { id, title }),
    buildReady: (id) =>
      void bridge.host('host.plan.buildReady', { id }).then((answer) => {
        said(answer, 'They could not be started.');
        setTold(answer.ok ? (answer.value.said ?? undefined) : undefined);
      }),
    land: (specPath) => void bridge.host('host.plan.land', { specPath }).then((answer) => said(answer, 'It could not be added.')),
    fixLanding: (specPath) => void bridge.host('host.plan.fixLanding', { specPath }).then((answer) => said(answer, 'The chat could not be told.')),
    setCheck: () => void bridge.host('host.plan.setCheck', {}).then((answer) => said(answer, 'It could not be saved.')),
    dismiss: (specPath) => void bridge.host('host.plan.dismiss', { specPath }),
    cancel: () => setAsking(undefined),
  };
  return { plan, asking, note, told, actions };
}

/** The Plan tab: the roadmap, what is done, and a button to build what is next. */
export function PlanTab({ state }: { state: ReturnType<typeof usePlan> }) {
  const { plan, asking, note, told, actions } = state;
  if (!plan) {
    return <p className="empty">Loading…</p>;
  }
  return (
    <>
      {note ? (
        <div className="problem" role="status">
          {note}
        </div>
      ) : null}
      {told ? (
        <div className="said" role="status">
          {told}
        </div>
      ) : null}
      <PlanView plan={plan} asking={asking} actions={actions} />
    </>
  );
}
