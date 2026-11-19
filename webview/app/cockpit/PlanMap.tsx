import { useState } from 'react';
import type { PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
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
  const tone = done ? 'done' : slice.status === 'building' ? 'working' : slice.blockedOn.length ? 'idle' : 'waiting';
  return (
    <span className={`map-node tone-edge-${tone}${done ? ' finished' : ''}`}>
      <span className="job-node-top">
        <span className="hint">Step {slice.step}</span>
        <span className="spacer" />
        {next ? <span className="work-pill">next</span> : null}
        {slice.blockedOn.length && !done ? (
          <span className="work-pill" title={`Waiting on: ${slice.blockedOn.join(', ')}`}>
            <Icon name="clock" /> Needs {slice.blockedOn.length}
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
        <span>Work runs left to right. Click a slice to build it or open its spec.</span>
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

/** The map page: one milestone, kept up to date like the Plan tab. */
export function PlanMap({ bridge, milestoneId }: { bridge: Bridge; milestoneId: string }) {
  const { plan, asking, note, actions } = usePlan(bridge);
  if (!plan) {
    return <p className="empty">Loading…</p>;
  }
  const milestone = plan.milestones.find((candidate) => candidate.id === milestoneId);
  if (!milestone) {
    return <p className="empty">This milestone is no longer in the plan.</p>;
  }
  const next = milestone.slices.find((slice) => slice.specPath === milestone.next);
  return (
    <div className="run">
      <header className="run-head">
        <h1>{milestone.title}</h1>
        <span className={`pill tone-${milestone.tone}`} title={milestone.hint}>
          {milestone.status}
        </span>
        <span className="hint">
          {milestone.done} of {milestone.total} done
        </span>
        {next ? (
          <button type="button" className="btn sm primary" title={`Builds the next slice that is ready: ${next.title}`} onClick={() => actions.build(next.specPath, false)}>
            <Icon name="play" /> Build next
          </button>
        ) : null}
      </header>
      {note ? (
        <div className="problem" role="status">
          {note}
        </div>
      ) : null}
      <MilestoneMap milestone={milestone} asking={asking} actions={{ ...actions, map: undefined }} />
    </div>
  );
}
