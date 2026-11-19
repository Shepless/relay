import { useEffect, useMemo, useRef, useState } from 'react';
import type { JobNode, JobView } from '../../../src/shared/contracts/jobView';
import { Graph } from '../graph/Graph';
import { layoutGraph } from '../graph/layout';
import { Markdown } from '../Markdown';
import { Icon, RelayMark, elapsed, useNow } from '../ui';

const ICON: Record<JobNode['role'], string> = { lead: 'account', build: 'tools', review: 'eye', check: 'beaker', other: 'person' };
const NODE_SIZE = { width: 220, height: 78 };
const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/** One box of the graph: who, what they were asked, how it went, and how long it took. */
export function JobNodeCard({ node, now }: { node: JobNode; now: number }) {
  const working = node.tone === 'working' && node.endedAt === null && node.kind !== 'lead';
  return (
    <span className={`job-node tone-edge-${node.tone}`}>
      <span className="job-node-top">
        <Icon name={ICON[node.role]} />
        <span className="job-node-agent">{node.agent}</span>
        {node.attempt > 1 ? <span className="work-pill">try {node.attempt}</span> : null}
        <span className="spacer" />
        <span className="job-node-time">{node.endedAt !== null ? elapsed(node.startedAt, node.endedAt) : working && now ? elapsed(node.startedAt, now) : ''}</span>
      </span>
      <span className="job-node-title">{node.title}</span>
      <span className={`pill tone-${node.tone}`}>
        {working ? <RelayMark /> : null} {node.word}
      </span>
    </span>
  );
}

/** Everything about the picked box: what it was asked, why it ran as it did, what it did and how it ended. */
export function Inspector({ node, onOpenChat, onClose }: { node: JobNode; onOpenChat(sessionId: string): void; onClose(): void }) {
  const detail = node.detail;
  return (
    <aside className="job-inspector" aria-label={`${node.agent}: ${node.title}`}>
      <div className="job-inspector-head">
        <Icon name={ICON[node.role]} />
        <b>{node.agent}</b>
        {node.attempt > 1 ? <span className="work-pill">try {node.attempt}</span> : null}
        <span className={`pill tone-${node.tone}`}>{node.word}</span>
        <span className="spacer" />
        <button type="button" className="icon-btn" title="Close" aria-label="Close" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      {node.activity ? <div className="node-activity tone-working">{node.activity}</div> : null}
      {detail.problem ? (
        <div className="problem" role="status">
          {detail.problem}
        </div>
      ) : null}
      <div className="sub-section">
        <div className="sub-label">{node.kind === 'lead' ? 'The job' : node.kind === 'tests' ? 'What ran' : 'What it was asked'}</div>
        <div className="job-task">
          <Markdown text={detail.task} />
        </div>
      </div>
      {detail.tests ? (
        <div className="sub-section">
          <div className="sub-label">Tests</div>
          <div className="sub-note">
            {detail.tests.passed ?? '—'} passed, {detail.tests.failed ?? '—'} failed
          </div>
        </div>
      ) : null}
      {detail.result ? (
        <div className="sub-section">
          <div className="sub-label">What it reported</div>
          <div className="job-task">
            <Markdown text={detail.result} />
          </div>
        </div>
      ) : null}
      {detail.why.length ? (
        <div className="sub-section">
          <div className="sub-label">How it ran</div>
          <div className="tags">
            {detail.why.map((reason) => (
              <span key={reason} className="work-pill">
                {reason}
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {detail.knowledge.length ? (
        <div className="sub-section">
          <div className="sub-label">Knowledge it was given</div>
          {detail.knowledge.map((entry) => (
            <div key={entry.name} className="sub-note">
              <Icon name="book" /> {entry.name}
              {entry.reason ? <span className="hint"> · {entry.reason}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
      {detail.tools.length ? (
        <div className="sub-section">
          <div className="sub-label">What it did</div>
          <div className="tags">
            {detail.tools.map((tool) => (
              <span key={tool.name} className="tag">
                {tool.name} × {tool.count}
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {detail.files.length ? (
        <div className="sub-section">
          <div className="sub-label">
            Files it changed ({detail.files.length})
          </div>
          {detail.files.slice(0, 12).map((file) => (
            <div key={file} className="sub-note job-file">
              {file}
            </div>
          ))}
          {detail.files.length > 12 ? <div className="hint">and {detail.files.length - 12} more</div> : null}
        </div>
      ) : null}
      {node.sessionId ? (
        <div className="sub-actions">
          <button type="button" className="btn sm" onClick={() => onOpenChat(node.sessionId as string)}>
            <Icon name="comment" /> Open its chat
          </button>
        </div>
      ) : null}
    </aside>
  );
}

/** What happened, oldest first, in plain words. A line about a box picks that box. */
export function Timeline({ view, picked, onPick }: { view: JobView; picked?: string; onPick(id: string): void }) {
  return (
    <ol className="job-timeline">
      {view.timeline.map((line, index) => (
        <li key={index} className={`tone-dot-${line.tone}${line.nodeId && line.nodeId === picked ? ' picked' : ''}`}>
          <span className="job-time">{clock(line.at)}</span>
          {line.nodeId ? (
            <button type="button" className="link job-line" onClick={() => onPick(line.nodeId as string)}>
              {line.text}
            </button>
          ) : (
            <span className="job-line">{line.text}</span>
          )}
        </li>
      ))}
    </ol>
  );
}

/** The job as a graph with a side panel and its story. Wide: left to right, panel beside. Narrow: top to bottom, panel below. */
export function JobGraph({ view, onOpenChat, wide: fixed, initial }: { view: JobView; onOpenChat(sessionId: string): void; wide?: boolean; initial?: string }) {
  const [picked, setPicked] = useState<string | undefined>(initial);
  const [wide, setWide] = useState(fixed ?? false);
  const box = useRef<HTMLDivElement>(null);
  const now = useNow(view.nodes.some((node) => node.tone === 'working' && node.endedAt === null));
  useEffect(() => {
    if (fixed !== undefined || !box.current || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => setWide((entries[0]?.contentRect.width ?? 0) >= 760));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [fixed]);
  const node = view.nodes.find((candidate) => candidate.id === picked);
  // (laid out when the job or the direction changes, not on every tick of a running job's clock)
  const placed = useMemo(() => layoutGraph({ nodes: view.nodes.map((entry) => ({ id: entry.id, data: entry })), edges: view.edges }, { direction: wide ? 'LR' : 'TB', ...NODE_SIZE }), [view, wide]);
  return (
    <div ref={box} className={`job${wide ? ' wide' : ''}`}>
      <div className="job-main">
        <div className="job-legend hint">
          <span>
            <i className="job-key kind-gave" /> gave the work
          </span>
          <span>
            <i className="job-key kind-then" /> next step
          </span>
          <span>
            <i className="job-key kind-back" /> sent back
          </span>
          <span>Drag to move around; pinch, or hold Ctrl and scroll, to zoom. Click a box to see more.</span>
        </div>
        <Graph label="The job, step by step" placed={placed} picked={picked} onPick={(id) => setPicked(id === picked ? undefined : id)} render={(data) => <JobNodeCard node={data} now={now} />} />
        <h2>What happened</h2>
        <Timeline view={view} picked={picked} onPick={setPicked} />
      </div>
      {node ? <Inspector node={node} onOpenChat={onOpenChat} onClose={() => setPicked(undefined)} /> : null}
    </div>
  );
}
