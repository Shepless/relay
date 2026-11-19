import { useState } from 'react';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { Bridge } from '../bridge';
import { Graph } from '../graph/Graph';
import { Icon, RelayMark } from '../ui';
import { SLICE_WORDS, SliceRow, usePlan, type Asking, type PlanActions } from './Plan';

const SIZE = { width: 230, height: 74 };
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

/** A milestone's slices as boxes, with an arrow from each to the ones that need it. Pick one to act on it. */
export function MilestoneMap({ milestone, asking, actions, initial }: { milestone: PlanMilestone; asking?: { specPath: string; why: Asking }; actions: PlanActions; initial?: string }) {
  const [picked, setPicked] = useState<string | undefined>(initial);
  // (asked about a slice: it is the one shown, so the question is seen)
  const shown = milestone.slices.find((slice) => slice.specPath === (asking?.specPath ?? picked)) ?? milestone.slices.find((slice) => slice.specPath === picked);
  const edges = milestone.slices.flatMap((slice) => slice.needs.map((from) => ({ from, to: slice.specPath, kind: 'then' })));
  return (
    <div className="plan-map">
      <div className="job-legend hint">
        <span>
          <i className="job-key kind-then" /> is needed by
        </span>
        <span>Work runs left to right. Drag to move around, scroll to zoom. Click a slice to build it or open its spec.</span>
      </div>
      <Graph label={`${milestone.title}: its slices and what each needs`} nodes={milestone.slices.map((slice) => ({ id: slice.specPath, data: slice }))} edges={edges} direction="LR" size={SIZE} picked={shown?.specPath} onPick={(id) => setPicked(id === picked ? undefined : id)} render={(slice) => <MapNode slice={slice} next={slice.specPath === milestone.next} />} />
      {shown ? (
        <div className="plan-map-picked">
          <SliceRow slice={shown} asking={asking?.specPath === shown.specPath ? asking.why : undefined} actions={actions} planning={!!milestone.planning} next={shown.specPath === milestone.next} />
          {shown.needs.length || shown.unlocks.length ? (
            <div className="hint">
              {shown.needs.length ? `Needs first: ${shown.needs.map((path) => milestone.slices.find((slice) => slice.specPath === path)?.title ?? path).join(', ')}. ` : ''}
              {shown.unlocks.length ? `Unlocks: ${shown.unlocks.map((path) => milestone.slices.find((slice) => slice.specPath === path)?.title ?? path).join(', ')}.` : ''}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="hint">Nothing picked.</p>
      )}
    </div>
  );
}

/** One milestone as a box: its name, where it stands, and how far along it is. */
export function RoadmapNode({ milestone, n }: { milestone: PlanMilestone; n: number }) {
  const share = milestone.total ? Math.round((milestone.done / milestone.total) * 100) : 0;
  return (
    <span className={`map-node roadmap-node tone-edge-${milestone.tone}`}>
      <span className="job-node-top">
        <span className="hint">Milestone {n}</span>
        <span className="spacer" />
        <span className="hint">{milestone.total ? `${milestone.done} of ${milestone.total} done` : 'No slices yet'}</span>
      </span>
      <span className="map-node-title">{milestone.title}</span>
      <span className="bar" aria-hidden="true">
        <i style={{ width: `${share}%` }} />
      </span>
      <span className={`pill tone-${milestone.tone}`}>
        {milestone.planning ? <RelayMark /> : null} {milestone.status}
      </span>
    </span>
  );
}

const ROADMAP_SIZE = { width: 240, height: 100 };

/** The whole roadmap: its milestones in order. Pick one to see its slices as a map underneath. */
export function RoadmapMap({ plan, asking, actions, initial }: { plan: Plan; asking?: { specPath: string; why: Asking }; actions: PlanActions; initial?: string }) {
  // Opens on the milestone asked for, else the first that is not finished
  const [picked, setPicked] = useState<string | undefined>(initial ?? (plan.milestones.find((milestone) => milestone.tone !== 'done') ?? plan.milestones[0])?.id);
  const milestone = plan.milestones.find((candidate) => candidate.id === picked);
  const next = milestone?.slices.find((slice) => slice.specPath === milestone.next);
  return (
    <>
      <div className="job-legend hint">
        <span>The roadmap runs left to right. Drag to move around, scroll to zoom. Click a milestone to see its slices.</span>
      </div>
      <Graph label="The roadmap, milestone by milestone" nodes={plan.milestones.map((entry, index) => ({ id: entry.id, data: { entry, n: index + 1 } }))} edges={plan.milestones.slice(1).map((entry, index) => ({ from: plan.milestones[index].id, to: entry.id, kind: 'then' }))} direction="LR" size={ROADMAP_SIZE} picked={picked} onPick={setPicked} render={(data) => <RoadmapNode milestone={data.entry} n={data.n} />} />
      {milestone ? (
        <>
          <div className="plan-map-milestone">
            <h2>{milestone.title}</h2>
            <span className={`pill tone-${milestone.tone}`} title={milestone.hint}>
              {milestone.status}
            </span>
            <span className="spacer" />
            {next ? (
              <button type="button" className="btn sm primary" title={`Builds the next slice that is ready: ${next.title}`} onClick={() => actions.build(next.specPath, false)}>
                <Icon name="play" /> Build next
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
          {milestone.summary.length ? <div className="sub-note spaced">{milestone.summary.join(' ')}</div> : null}
          {milestone.slices.length ? <MilestoneMap key={milestone.id} milestone={milestone} asking={asking} actions={actions} /> : <p className="hint">{milestone.hint}</p>}
        </>
      ) : null}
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
    <div className="run">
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
