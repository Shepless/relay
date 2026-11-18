/**
 * The Plan diagram's node kinds: a collapsed milestone card, an expanded milestone container
 * (its slices sit inside it), and a slice card. Handles only anchor the edges: nothing here
 * can be connected or dragged.
 */
import { createContext, memo, useContext } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';

import type { FlowDirection, MilestoneNodeData, SliceNodeData } from '../../src/roadmap/FlowGraph';

/** What a node's own buttons do (the group header's collapse). */
export const PlanActions = createContext<{ collapse(milestoneId: string): void }>({ collapse: () => undefined });

export const STATUS_ICON: Record<string, string> = {
  shipped: 'rocket', verified: 'verified-filled', building: 'loading', agreed: 'pass', drifted: 'warning',
  draft: 'edit', active: 'play-circle', scoped: 'target', horizon: 'telescope',
};

export function Icon({ name, spin }: { name: string; spin?: boolean }) {
  return <i className={`codicon codicon-${name}${spin ? ' codicon-modifier-spin' : ''}`} aria-hidden="true" />;
}

export function StatusPill({ status }: { status: string }) {
  return <span className={`rb-pill ${status}`}><Icon name={STATUS_ICON[status] ?? 'circle-large-outline'} />{status}</span>;
}

export function Bar({ pct }: { pct: number }) {
  const w = Math.max(0, Math.min(100, Math.round(pct)));
  return <div className="pf-bar" role="progressbar" aria-valuenow={w} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${w}%` }} /></div>;
}

/** Where edges attach: in on the left and out on the right (`LR`), or top and bottom (`TB`). */
function Anchors({ direction }: { direction: FlowDirection }) {
  const vertical = direction === 'TB';
  return <>
    <Handle type="target" position={vertical ? Position.Top : Position.Left} isConnectable={false} className="pf-handle" />
    <Handle type="source" position={vertical ? Position.Bottom : Position.Right} isConnectable={false} className="pf-handle" />
  </>;
}

type MilestoneNode = Node<MilestoneNodeData, 'milestone' | 'milestoneGroup'>;
type SliceNode = Node<SliceNodeData, 'slice'>;

export const MilestoneCard = memo(function MilestoneCard({ data, selected }: NodeProps<MilestoneNode>) {
  const hint = data.canExpand
    ? <span className="pf-hint"><Icon name="chevron-right" />{data.total} slice{data.total === 1 ? '' : 's'}: click to open</span>
    : data.canPlan
      ? <span className="pf-hint"><Icon name="sparkle" />Not planned yet</span>
      : data.summaryCount ? <span className="pf-hint"><Icon name="note" />{data.summaryCount} scope note{data.summaryCount === 1 ? '' : 's'}</span> : null;
  return <div className={`pf-node pf-milestone st-${data.status}${selected ? ' selected' : ''}`} title={data.canExpand ? `Open ${data.title}: its slices and how they depend on each other` : data.title}>
    <Anchors direction={data.direction} />
    <div className="pf-head"><b className="pf-title">{data.title}</b><StatusPill status={data.status} /></div>
    <div className="pf-sub">
      <code>{data.id}</code>
      <span>{data.total ? `${data.done} / ${data.total} done` : 'no slices yet'}</span>
      {data.expandedDelta > 0 && <span className="rb-badge grew" title={`${data.expandedDelta} slice(s) beyond the plan`}>+{data.expandedDelta}</span>}
      {data.building > 0 && <span className="rb-badge building">{data.building} building</span>}
    </div>
    {data.total > 0 && <Bar pct={data.progressPct} />}
    {hint}
  </div>;
});

export const MilestoneGroup = memo(function MilestoneGroup({ data }: NodeProps<MilestoneNode>) {
  const { collapse } = useContext(PlanActions);
  return <div className={`pf-group st-${data.status}`}>
    <Anchors direction={data.direction} />
    <div className="pf-group-head">
      <button className="pf-collapse nodrag nopan" title="Collapse this milestone" aria-label={`Collapse ${data.title}`}
        onClick={e => { e.stopPropagation(); collapse(data.id); }}><Icon name="remove" /></button>
      <b className="pf-title">{data.title}</b>
      <code>{data.id}</code>
      <span className="lane-spacer" />
      <span className="pf-count">{data.done} / {data.total}</span>
      <StatusPill status={data.status} />
    </div>
    <div className="pf-group-bar"><Bar pct={data.progressPct} /></div>
  </div>;
});

export const SliceCard = memo(function SliceCard({ data, selected }: NodeProps<SliceNode>) {
  const s = data.slice;
  const r = s.receipt;
  return <div className={`pf-node pf-slice st-${s.status}${selected ? ' selected' : ''}`} title={`${s.title}\n${s.specFile}`}>
    <Anchors direction={data.direction} />
    <div className="pf-head">
      <Icon name={s.checked ? 'pass-filled' : 'circle-large-outline'} />
      <b className="pf-title">{s.title}</b>
      <StatusPill status={s.status} />
    </div>
    <div className="pf-sub">
      {s.blockedOn.length
        ? <span className="pf-blocked" title={`Waiting on ${s.blockedOn.join(', ')}`}><Icon name="lock" />blocked</span>
        : <span className="pf-ready"><Icon name="unlock" />unblocked</span>}
      {s.acceptance.total > 0 && <span title="Acceptance items ticked in the spec"><Icon name="checklist" />{s.acceptance.done}/{s.acceptance.total}</span>}
      {r && <span className={`pf-receipt ${r.verdict}`} title={`Run ${r.run}: ${r.verdict}, ${r.rounds} round(s)`}>
        <Icon name={r.checkPassed === true ? 'pass-filled' : r.checkPassed === false ? 'error' : 'dash'} />{r.verdict}</span>}
    </div>
  </div>;
});

export const NODE_TYPES = { milestone: MilestoneCard, milestoneGroup: MilestoneGroup, slice: SliceCard };
