import { useState } from 'react';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { Bridge } from '../bridge';
import { Graph } from '../graph/Graph';
import { layoutGroups } from '../graph/layout';
import { Icon, RelayMark } from '../ui';
import { SLICE_WORDS, SliceRow, usePlan, type Asking, type PlanActions } from './Plan';

// (tall enough for its three lines: the step, the name, and where it stands)
const SIZE = { width: 230, height: 88 };
const isDone = (slice: PlanSlice) => slice.checked || slice.status === 'verified' || slice.status === 'shipped';

/** One slice as a box: its name, its step, and where it stands. */
export function MapNode({ slice, next }: { slice: PlanSlice; next: boolean }) {
  const words = slice.hasSpec ? SLICE_WORDS[slice.status] : { label: 'No spec yet', tone: 'idle' };
  const done = isDone(slice);
  const locked = slice.blockedOn.length > 0 && !done && slice.status !== 'building';
  const tone = done ? 'done' : slice.status === 'building' ? 'working' : slice.blockedOn.length ? 'idle' : 'waiting';
  return (
    <span className={`map-node tone-edge-${tone}${done ? ' finished' : ''}${locked ? ' locked' : ''}`}>
      <span className="job-node-top">
        <span className="hint">Step {slice.step}</span>
        <span className="spacer" />
        {next ? <span className="work-pill">next</span> : null}
        {slice.blockedOn.length && !done ? (
          <span className="work-pill" title={`Locked until done: ${slice.blockedOn.join(', ')}`}>
            <Icon name="lock" /> Needs {slice.blockedOn.length}
          </span>
        ) : null}
      </span>
      <span className="map-node-title">{slice.title}</span>
      <span className={`pill tone-${done ? 'done' : words.tone}`}>
        {slice.status === 'building' ? <RelayMark /> : null} {done && slice.checked && slice.status !== 'shipped' && slice.status !== 'verified' ? 'Done' : words.label}
      </span>
    </span>
  );
}

/** A milestone as the frame round its slices: its number, name, where it stands and how far along it is. */
export function MilestoneFrame({ milestone, n }: { milestone: PlanMilestone; n: number }) {
  const share = milestone.total ? Math.round((milestone.done / milestone.total) * 100) : 0;
  return (
    <span className={`map-frame tone-edge-${milestone.tone}`}>
      <span className="job-node-top">
        <span className="hint">Milestone {n}</span>
        <span className="map-node-title">{milestone.title}</span>
        <span className="spacer" />
        <span className={`pill tone-${milestone.tone}`}>
          {milestone.planning ? <RelayMark /> : null} {milestone.status}
        </span>
      </span>
      <span className="job-node-top">
        <span className="bar" aria-hidden="true">
          <i style={{ width: `${share}%` }} />
        </span>
        <span className="hint">{milestone.total ? `${milestone.done} of ${milestone.total} done` : 'No slices yet'}</span>
      </span>
    </span>
  );
}

const FRAME = { header: 66, pad: 16, gap: 64, minWidth: 300 };

/**
 * The whole roadmap as one map: every milestone in order, each a frame holding its slices, with an
 * arrow from each slice to the ones that need it. Pick a milestone or a slice to act on it.
 */
export function RoadmapMap({ plan, asking, actions, initial }: { plan: Plan; asking?: { specPath: string; why: Asking }; actions: PlanActions; initial?: string }) {
  // Opens on the milestone asked for, else the first that is not finished
  const [picked, setPicked] = useState<string | undefined>(initial ?? (plan.milestones.find((milestone) => milestone.tone !== 'done') ?? plan.milestones[0])?.id);
  const placed = layoutGroups(
    plan.milestones.map((milestone, index) => ({
      id: milestone.id,
      data: { milestone, n: index + 1 },
      nodes: milestone.slices.map((slice) => ({ id: slice.specPath, data: { slice, next: slice.specPath === milestone.next } })),
      edges: milestone.slices.flatMap((slice) => slice.needs.map((from) => ({ from, to: slice.specPath, kind: 'then' }))),
    })),
    { ...SIZE, ...FRAME },
  );
  // (asked about a slice: it is the one shown, so the question is seen)
  const wanted = asking?.specPath ?? picked;
  const milestone = plan.milestones.find((candidate) => candidate.id === wanted) ?? plan.milestones.find((candidate) => candidate.slices.some((slice) => slice.specPath === wanted));
  const slice = milestone?.slices.find((candidate) => candidate.specPath === wanted);
  const next = milestone?.slices.find((candidate) => candidate.specPath === milestone.next);
  const titleOf = (path: string) => milestone?.slices.find((candidate) => candidate.specPath === path)?.title ?? path;
  return (
    <>
      <div className="job-legend hint">
        <span>
          <i className="job-key kind-then" /> is needed by
        </span>
        <span>The roadmap runs left to right. Drag to move around, scroll to zoom. Click a milestone or a slice.</span>
      </div>
      <Graph wheel="zoom" label="The roadmap: every milestone and its slices" placed={placed} groups={placed.groups} picked={wanted} onPick={(id) => setPicked(id === picked ? undefined : id)} render={(data) => <MapNode slice={data.slice} next={data.next} />} renderGroup={(data) => <MilestoneFrame milestone={data.milestone} n={data.n} />} />
      {milestone ? (
        <div className="plan-map-picked">
          <div className="plan-map-milestone">
            <b>{milestone.title}</b>
            <span className={`pill tone-${milestone.tone}`} title={milestone.hint}>
              {milestone.status}
            </span>
            <span className="spacer" />
            {/* (with a slice picked, its own row has the button) */}
            {next && !slice ? (
              <button type="button" className="btn sm primary" title={`Builds the next slice that is ready: ${next.title}`} onClick={() => actions.build(next.specPath, false)}>
                <Icon name="play" /> Build next: {next.title}
              </button>
            ) : null}
            {milestone.canPlan ? (
              <button type="button" className="btn sm primary" onClick={() => actions.planMilestone(milestone.id, milestone.title)}>
                <Icon name="list-ordered" /> Plan this milestone
              </button>
            ) : null}
            {milestone.planning ? (
              <button type="button" className="btn sm" onClick={() => actions.openChat(milestone.planning as string)}>
                <Icon name="comment" /> Open its chat
              </button>
            ) : null}
          </div>
          {slice ? (
            <>
              <SliceRow slice={slice} asking={asking?.specPath === slice.specPath ? asking.why : undefined} actions={actions} planning={!!milestone.planning} next={slice.specPath === milestone.next} />
              {slice.needs.length || slice.unlocks.length ? (
                <div className="hint">
                  {slice.needs.length ? `Needs first: ${slice.needs.map(titleOf).join(', ')}. ` : ''}
                  {slice.unlocks.length ? `Unlocks: ${slice.unlocks.map(titleOf).join(', ')}.` : ''}
                </div>
              ) : null}
            </>
          ) : (
            <div className="hint">{milestone.summary.length ? milestone.summary.join(' ') : milestone.hint}</div>
          )}
        </div>
      ) : (
        <p className="hint">Nothing picked.</p>
      )}
    </>
  );
}

/** The map page: the whole roadmap, kept up to date like the Plan tab. */
export function PlanMap({ bridge, milestoneId }: { bridge: Bridge; milestoneId?: string }) {
  const { plan, asking, note, actions } = usePlan(bridge);
  if (!plan) {
    return <p className="empty">Loading…</p>;
  }
  if (!plan.milestones.length) {
    return <p className="empty">There is no roadmap yet. Start one from the Plan tab.</p>;
  }
  return (
    <div className="run map-page">
      <header className="run-head">
        <h1>{plan.title}</h1>
        <span className="hint">
          {plan.done} of {plan.total} slice{plan.total === 1 ? '' : 's'} done
        </span>
      </header>
      {note ? (
        <div className="problem" role="status">
          {note}
        </div>
      ) : null}
      <RoadmapMap plan={plan} asking={asking} actions={{ ...actions, map: undefined }} initial={milestoneId} />
    </div>
  );
}
