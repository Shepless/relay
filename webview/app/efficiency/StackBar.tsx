export interface StackPart {
  key: string;
  label: string;
  value: number;
  /** What the value is said as ("12k", "4 min"). */
  said: string;
}

/**
 * One bar cut into parts by their share, with a legend under it. A part of nothing is not drawn in the bar; the
 * legend still names it. The widths are set by the stylesheet from `data-share` classes (no style written by hand).
 */
export function StackBar({ label, parts }: { label: string; parts: StackPart[] }) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  const tenths = (value: number) => Math.round((value / total) * 20) * 5;
  return (
    <div className="su-stack">
      <div className="su-bar" role="img" aria-label={`${label}: ${parts.map((part) => `${part.label} ${part.said}`).join(', ')}`}>
        {total > 0 ? parts.filter((part) => part.value > 0).map((part) => <span key={part.key} className={`su-part su-${part.key} su-w${tenths(part.value) || 5}`} />) : null}
      </div>
      <ul className="su-legend">
        {parts.map((part) => (
          <li key={part.key}>
            <span className={`su-dot su-${part.key}`} aria-hidden="true" />
            {part.label} <b>{part.said}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}
