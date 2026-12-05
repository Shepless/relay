import { useId, useMemo, useState, type CSSProperties } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { Investigation } from '../../../src/shared/contracts/trace';
import { Spinner } from '../kit';
import { milestoneGraphLayout, type GraphOrientation } from '../shell/mapRoutes';
import { standingOf, tagOf, type SliceEntry, type SliceStanding } from '../shell/model';

/** What the Roadmap marks as open in its drawer. */
export type RoadmapSelection = { kind: 'slice'; specPath: string } | { kind: 'milestone'; id: string };

export function toneColor(tone: SliceStanding['tone']): string {
  switch (tone) {
    case 'done':
      return 'var(--k-done)';
    case 'work':
      return 'var(--k-work)';
    case 'bad':
      return 'var(--k-bad)';
    case 'needs':
      return 'var(--k-needs)';
    default:
      return 'var(--k-faint)';
  }
}

export function StatusDot({ tone }: { tone: SliceStanding['tone'] }) {
  if (tone === 'work') {
    return <Spinner />;
  }
  const base: CSSProperties = {
    width: 8,
    height: 8,
    borderRadius: 'var(--k-r-pill)',
    flex: 'none',
    display: 'inline-block',
  };
  if (tone === 'quiet') {
    return <span style={{ ...base, border: '1.5px solid var(--k-faint)', boxSizing: 'border-box' }} aria-hidden="true" />;
  }
  return <span style={{ ...base, background: toneColor(tone) }} aria-hidden="true" />;
}

export function ChevronSvg({ expanded }: { expanded: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{
        width: 13,
        height: 13,
        flex: 'none',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        transform: expanded ? 'rotate(90deg)' : undefined,
        transition: 'transform 0.15s',
      }}
    >
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

export function ProgressBar({ done, total, tone }: { done: number; total: number; tone: SliceStanding['tone'] }) {
  const pct = total > 0 && done > 0 ? Math.max(3, Math.round((done / total) * 100)) : 0;
  return (
    <span
      role="img"
      aria-label={`${done} of ${total} merged`}
      style={{
        display: 'block',
        height: 4,
        borderRadius: 'var(--k-r-pill)',
        background: 'var(--k-quiet-soft)',
        overflow: 'hidden',
        width: '100%',
      }}
    >
      <i style={{ display: 'block', height: '100%', width: `${pct}%`, background: toneColor(tone), borderRadius: 'var(--k-r-pill)' }} />
    </span>
  );
}

export function MilestoneGraph({
  milestone,
  entries,
  selected,
  mobile,
  onSlice,
  questions,
  onQuestion,
}: {
  milestone: PlanMilestone;
  entries: SliceEntry[];
  selected?: RoadmapSelection;
  mobile: boolean;
  onSlice(specPath: string): void;
  /** Running questions: each a dashed node with a diamond, joined to the slices that name it. */
  questions?: Investigation[];
  onQuestion?(id: string): void;
}) {
  const [focusedSlice, setFocusedSlice] = useState<string | null>(null);
  const asked = useMemo(() => new Map((questions ?? []).map((one) => [questionKey(one.id), one])), [questions]);
  // (a question is a node of its own, before the slices whose plan names it)
  const placed = useMemo(
    () => [
      ...[...asked.keys()].map((specPath) => ({ specPath, needs: [] as string[] })),
      ...milestone.slices.map((slice) => (slice.fromInvestigation && asked.has(questionKey(slice.fromInvestigation)) ? { ...slice, needs: [...slice.needs, questionKey(slice.fromInvestigation)] } : slice)),
    ],
    [asked, milestone.slices],
  );
  const orientation: GraphOrientation = useMemo(() => {
    if (mobile) {
      return 'vertical';
    }
    const horiz = milestoneGraphLayout(placed, 'horizontal');
    // Fall back to vertical when horizontal depth would scale node text below readable size in the 880px outline column
    return horiz.width > 820 ? 'vertical' : 'horizontal';
  }, [placed, mobile]);
  const layout = useMemo(() => milestoneGraphLayout(placed, orientation), [placed, orientation]);
  const byPath = useMemo(() => new Map(entries.map((entry) => [entry.slice.specPath, entry])), [entries]);
  const rawId = useId();
  const markerId = `rm-arrow-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const picked = selected?.kind === 'slice' ? selected.specPath : undefined;
  const maxChars = orientation === 'vertical' ? 19 : 21;

  return (
    <div
      data-milestone-graph={milestone.id}
      data-orientation={orientation}
      style={{
        margin: '6px 0 4px',
        border: '1px solid var(--r-line)',
        borderRadius: 'var(--k-r-md)',
        padding: 12,
        background: 'color-mix(in srgb, var(--r-rail, var(--r-pane)) 45%, transparent)',
        overflow: 'hidden',
        maxWidth: '100%',
        boxSizing: 'border-box',
      }}
    >
      <svg
        viewBox={layout.viewBox}
        width={layout.width}
        height={layout.height}
        style={{ display: 'block', maxWidth: '100%', height: 'auto' }}
        role="img"
        aria-label={`Dependency graph of ${tagOf(milestone)} ${milestone.title}`}
      >
        <defs>
          <marker id={markerId} viewBox="0 0 6 6" refX="5" refY="3" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0 0L6 3L0 6z" fill="var(--k-line-strong)" />
          </marker>
        </defs>
        {layout.edges.map((edge) => (
          <path key={edge.id} d={edge.d} fill="none" stroke="var(--k-line-strong)" strokeWidth="1.3" markerEnd={`url(#${markerId})`} />
        ))}
        {layout.nodes.map((node) => {
          const question = asked.get(node.specPath);
          if (question) {
            return <QuestionNode key={node.specPath} node={node} question={question} maxChars={maxChars} onQuestion={onQuestion} />;
          }
          const entry = byPath.get(node.specPath);
          if (!entry) {
            return null;
          }
          const standing = standingOf(entry);
          const isCurrent = picked === node.specPath;
          const isFocused = focusedSlice === node.specPath;
          const title = entry.slice.title.length > maxChars ? `${entry.slice.title.slice(0, maxChars - 1)}…` : entry.slice.title;
          return (
            <g
              key={node.specPath}
              role="button"
              tabIndex={0}
              aria-label={`${entry.n} ${entry.slice.title}: ${standing.word}`}
              data-graph-slice={node.specPath}
              style={{ cursor: 'pointer', outline: 'none' }}
              onClick={() => onSlice(node.specPath)}
              onFocus={() => setFocusedSlice(node.specPath)}
              onBlur={() => setFocusedSlice((was) => (was === node.specPath ? null : was))}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSlice(node.specPath);
                }
              }}
            >
              {isFocused ? (
                <rect
                  x={node.x - 2}
                  y={node.y - 2}
                  width={node.w + 4}
                  height={node.h + 4}
                  rx="9"
                  fill="none"
                  stroke="var(--r-focus)"
                  strokeWidth="2"
                />
              ) : null}
              <rect
                x={node.x}
                y={node.y}
                width={node.w}
                height={node.h}
                rx="8"
                fill="var(--r-raised)"
                stroke={isCurrent ? 'var(--accent)' : 'var(--r-line)'}
                strokeWidth={isCurrent ? '1.6' : '1'}
              />
              <rect x={node.x + 1} y={node.y + 8} width="3" height={node.h - 16} rx="1.5" fill={toneColor(standing.tone)} />
              <text x={node.x + 12} y={node.y + 14} fill="var(--r-faint)" fontSize="10" fontFamily="var(--k-mono)">
                {entry.n}
                {standing.tone === 'work' ? ` · ${standing.word}` : ''}
              </text>
              <text x={node.x + 12} y={node.y + 29} fill="var(--r-fg)" fontSize="11.5">
                {title}
              </text>
            </g>
          );
        })}
      </svg>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '6px 12px',
          marginTop: 10,
          fontSize: 'var(--k-t-xs)',
          color: 'var(--r-faint)',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 'var(--k-r-pill)', background: 'var(--k-done)' }} aria-hidden="true" />
          Merged
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 'var(--k-r-pill)', background: 'var(--k-work)' }} aria-hidden="true" />
          Being built
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 'var(--k-r-pill)', background: 'var(--k-bad)' }} aria-hidden="true" />
          Failed
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 'var(--k-r-pill)', border: '1.5px solid var(--k-faint)', boxSizing: 'border-box' }} aria-hidden="true" />
          To do
        </span>
        {asked.size ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span className="inv-dia inv-dia-run" aria-hidden="true" />
            Question, running
          </span>
        ) : null}
        <span>Arrows point to what waits</span>
      </div>
    </div>
  );
}

/** A question's place in the graph's layout: never a slice's plan path. */
const questionKey = (id: string) => `question:${id}`;

/** What a node of the graph is: a slice, or a running question. */
export const shapeOf = (key: string): 'slice' | 'question' => (key.startsWith('question:') ? 'question' : 'slice');

/** A running question: a dashed box with a diamond, its agent and its question. */
function QuestionNode({ node, question, maxChars, onQuestion }: { node: { specPath: string; x: number; y: number; w: number; h: number }; question: Investigation; maxChars: number; onQuestion?(id: string): void }) {
  const title = question.question.length > maxChars ? `${question.question.slice(0, maxChars - 1)}…` : question.question;
  const open = () => onQuestion?.(question.id);
  const cx = node.x + 10;
  const cy = node.y + 11;
  return (
    <g
      role="button"
      tabIndex={0}
      aria-label={`Question: ${question.question}, ${question.agent ?? 'an agent'} · running`}
      data-graph-question={question.id}
      data-shape={shapeOf(node.specPath)}
      style={{ cursor: 'pointer', outline: 'none' }}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      }}
    >
      <rect x={node.x} y={node.y} width={node.w} height={node.h} rx="8" fill="var(--r-raised)" stroke="var(--k-line-strong)" strokeWidth="1" strokeDasharray="4 3" />
      <path d={`M${cx} ${cy - 4}L${cx + 4} ${cy}L${cx} ${cy + 4}L${cx - 4} ${cy}z`} fill="none" stroke="var(--k-work)" strokeWidth="1.4" />
      <text x={node.x + 18} y={node.y + 14} fill="var(--r-faint)" fontSize="10" fontFamily="var(--k-mono)">
        {`${question.agent ?? 'Agent'} · running`}
      </text>
      <text x={node.x + 12} y={node.y + 29} fill="var(--r-fg)" fontSize="11.5">
        {title}
      </text>
    </g>
  );
}
