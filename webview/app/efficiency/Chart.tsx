import type { CSSProperties } from 'react';

/** One milestone on a chart: its tag, its own value (null: no records) and whether it did worse than the one before. */
export interface Point {
  label: string;
  value: number | null;
  said: string;
  worse: boolean;
  first: boolean;
}

/** What a plot says to a screen reader: every value, in order. */
export const plotLabel = (title: string, points: Point[]): string => `${title}: ${points.map((p) => `${p.label} ${p.value === null ? 'no records' : p.said}`).join(', ')}`;

/** Bars, one per milestone: a worse bar is striped, the first is neutral, a milestone with no records is a gap. */
export function BarChart({ title, points }: { title: string; points: Point[] }) {
  const top = Math.max(...points.map((p) => p.value ?? 0), 1);
  return (
    <div className="tr-plot tr-cols" role="img" aria-label={plotLabel(title, points)}>
      {points.map((p, i) => (
        <div key={p.label} className="tr-col" aria-hidden="true">
          <div className="tr-area">
            {p.value === null ? (
              <span className="tr-gap">no records</span>
            ) : (
              <div className={`tr-bar${p.worse ? ' tr-worse' : ''}${p.first ? ' tr-first' : ''}${i === points.length - 1 ? ' tr-newest' : ''}`} style={{ '--tr-h': `${(p.value / top) * 100}%` } as CSSProperties} />
            )}
          </div>
          <span className="tr-tick">{p.label}</span>
        </div>
      ))}
    </div>
  );
}

/** A line over the milestones, in the same equal columns as the labels: a worse point is a diamond; no records breaks the line. */
export function LineChart({ title, points, max }: { title: string; points: Point[]; max: number }) {
  const n = points.length;
  const x = (i: number) => ((i + 0.5) / n) * 100;
  const y = (value: number) => 100 - (value / max) * 100;
  let path = '';
  let pen = false;
  points.forEach((p, i) => {
    path += p.value === null ? '' : `${pen ? 'L' : 'M'}${x(i)} ${y(p.value)}`;
    pen = p.value !== null;
  });
  return (
    <div className="tr-plot tr-cols" role="img" aria-label={plotLabel(title, points)}>
      {points.map((p) => (
        <div key={p.label} className="tr-col" aria-hidden="true">
          <div className="tr-area">
            {p.value === null ? <span className="tr-gap">no records</span> : <span className={`tr-dot${p.worse ? ' tr-worse' : ''}`} style={{ '--tr-y': `${(p.value / max) * 100}%` } as CSSProperties} />}
          </div>
          <span className="tr-tick">{p.label}</span>
        </div>
      ))}
      <svg className="tr-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d={path} className="tr-path" fill="none" />
      </svg>
    </div>
  );
}
