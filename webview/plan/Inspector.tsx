/**
 * The Plan diagram's drawer: a slice's details and actions, or a milestone's scope and its
 * Plan / Edit actions. A bottom sheet in the narrow sidebar, a side drawer in a wide editor.
 */
import type { ReactNode } from 'react';

import type { BoardMilestone, BoardSlice } from '../../src/roadmap/BoardModel';
import type { PlanRequest } from './bridge';
import { Bar, Icon, StatusPill } from './nodes';

type Send = (m: PlanRequest) => void;

const DONE = new Set(['verified', 'shipped']);

function Drawer({ wide, title, onClose, children }: { wide: boolean; title: string; onClose(): void; children: ReactNode }) {
  return <aside className={`pf-drawer ${wide ? 'side' : 'bottom'}`} aria-label={title}>
    <button className="pf-drawer-close icon-btn" title="Close (Esc)" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
    {children}
  </aside>;
}

export function SliceInspector({ slice: s, milestone: m, wide, send, onClose }: { slice: BoardSlice; milestone: BoardMilestone; wide: boolean; send: Send; onClose(): void }) {
  const r = s.receipt;
  const done = DONE.has(s.status);
  return <Drawer wide={wide} title={`Slice ${s.title}`} onClose={onClose}>
    <div className="pf-drawer-head"><Icon name={s.checked ? 'pass-filled' : 'circle-large-outline'} /><h3>{s.title}</h3><StatusPill status={s.status} /></div>
    <div className="pf-drawer-sub"><code>{s.specFile}</code><span className="pf-in">in {m.title}</span></div>
    <div className="rb-badges">
      {s.blockedOn.length
        ? <span className="rb-badge blocked" title={`Waiting on ${s.blockedOn.join(', ')}`}><Icon name="lock" />Blocked on {s.blockedOn.join(', ')}</span>
        : <span className="rb-badge ok"><Icon name="unlock" />Unblocked</span>}
      {s.lanes.map(l => <span key={l} className="rb-badge lane" title="Lane">{l}</span>)}
    </div>
    {s.acceptance.total > 0 && <div className="pf-acceptance">
      <span><Icon name="checklist" />Acceptance {s.acceptance.done} / {s.acceptance.total}</span>
      <Bar pct={(s.acceptance.done / s.acceptance.total) * 100} />
    </div>}
    {r && <div className={`pf-receipt-card ${r.verdict}`}>
      <Icon name={r.checkPassed === true ? 'pass-filled' : r.checkPassed === false ? 'error' : 'dash'} />
      <span>Check {r.checkPassed === true ? 'passed' : r.checkPassed === false ? 'failed' : 'n/a'} · {r.verdict} · {r.rounds} round{r.rounds === 1 ? '' : 's'} · {r.files} file{r.files === 1 ? '' : 's'}</span>
      <span className="pf-muted">{r.date}</span>
    </div>}
    {r?.acceptance && <div className="pf-drawer-sub" title="Acceptance items the verifier found met in the latest run receipt">
      <Icon name={r.acceptance.met === r.acceptance.total ? 'pass-filled' : 'warning'} /><span>Acceptance verified: {r.acceptance.met} of {r.acceptance.total} met</span>
    </div>}
    <div className="rb-actions">
      {!done && s.status !== 'building' && <button className="btn sm primary" onClick={() => send({ type: 'runSlice', spec: s.specPath })}><Icon name="play" />Build slice</button>}
      <button className="btn sm" onClick={() => send({ type: 'openSpec', path: s.specPath })}><Icon name="file" />Open spec</button>
      {r?.file && <button className="btn sm" onClick={() => send({ type: 'openReceipt', path: r.file! })}><Icon name="checklist" />Open receipt</button>}
      {(r?.run || s.status === 'building') && <button className="btn sm" onClick={() => send({ type: 'openTheater', run: r?.run || undefined })}><Icon name="screen-full" />Open theater</button>}
      {!s.checked && m.roadmapPath && done && <button className="btn sm" title="Tick this slice in the milestone roadmap (your call: never done by a run)"
        onClick={() => send({ type: 'tickSlice', roadmap: m.roadmapPath!, specFile: s.specFile })}><Icon name="check" />Tick done</button>}
    </div>
  </Drawer>;
}

export function MilestoneInspector({ milestone: m, projectPath, expanded, wide, send, onExpand, onClose }: {
  milestone: BoardMilestone; projectPath?: string; expanded: boolean; wide: boolean; send: Send; onExpand(): void; onClose(): void;
}) {
  const edit = m.roadmapPath ?? projectPath;
  return <Drawer wide={wide} title={`Milestone ${m.title}`} onClose={onClose}>
    <div className="pf-drawer-head"><Icon name="milestone" /><h3>{m.title}</h3><StatusPill status={m.status} /></div>
    <div className="pf-drawer-sub"><code>{m.id}</code><span>{m.total ? `${m.done} / ${m.total} slices done` : 'no slices yet'}</span></div>
    {m.total > 0 && <Bar pct={m.progressPct} />}
    {m.summary.length > 0 && <ul className="rb-summary">{m.summary.map((s, i) => <li key={i}>{s}</li>)}</ul>}
    <div className="rb-actions">
      {m.slices.length > 0 && !expanded && <button className="btn sm primary" onClick={onExpand}><Icon name="list-tree" />Show slices</button>}
      {m.canPlan && <button className="btn sm primary" onClick={() => send({ type: 'planMilestone', id: m.id })}><Icon name="sparkle" />Plan milestone</button>}
      {edit && <button className="btn sm" onClick={() => send({ type: 'editMarkdown', path: edit })}><Icon name="go-to-file" />Edit Markdown</button>}
    </div>
  </Drawer>;
}
