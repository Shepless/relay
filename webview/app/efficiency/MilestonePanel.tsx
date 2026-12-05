import type { MilestoneRow } from '../../../src/shared/contracts/efficiency';
import { fromSaid, trendOf, type MeasureKey, type Trend } from '../../../src/shared/efficiency';
import { ListDetailRow } from '../kit';
import type { ProjectRow } from '../projects';
import { ProjectMark } from '../shell/Home';

export type Trends = Record<MeasureKey, Trend>;

/** The trend of `rows[index]` (oldest first) for each measure, against the milestone before it in the same list. */
export function trendsOf(rows: readonly MilestoneRow[], index: number): Trends {
  const list = rows.map((row) => ({ milestone: row.tag, measures: row.measures }));
  return { tokensPerSlice: trendOf(list, index, 'tokensPerSlice'), firstTryRate: trendOf(list, index, 'firstTryRate'), minutesPerSlice: trendOf(list, index, 'minutesPerSlice') };
}

export const dateSaid = (at: number): string => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** A measure as the page says it: "78%", "4.5", "1,200"; "—" with none. */
export function measureSaid(key: MeasureKey, value: number | null): string {
  if (value === null) {
    return '—';
  }
  return key === 'firstTryRate' ? `${Math.round(value * 100)}%` : key === 'minutesPerSlice' ? String(Math.round(value * 10) / 10) : Math.round(value).toLocaleString('en-US');
}

/** An arrow in the verdict's colour; its words are the title and the label. */
export function Arrow({ measure, trend }: { measure: MeasureKey; trend: Trend }) {
  const said = fromSaid(measure, trend);
  return (
    <span className={`rp-arrow rp-${trend.verdict}`} title={said} aria-label={said} role="img">
      {trend.arrow}
    </span>
  );
}

const FIGURES: { key: MeasureKey; label: string }[] = [
  { key: 'firstTryRate', label: 'first try' },
  { key: 'minutesPerSlice', label: 'min / slice' },
  { key: 'tokensPerSlice', label: 'tokens / slice' },
];

/** One milestone in the list: its mark, tag, name and date, then four small figures. */
export function MilestonePanel({ row, project, trends, current, onPick }: { row: MilestoneRow; project: Pick<ProjectRow, 'id' | 'name'>; trends: Trends; current: boolean; onPick(): void }) {
  return (
    <ListDetailRow current={current} label={`${row.tag} ${row.name}`} onPick={onPick}>
      <span className="rp-item">
        <span className="rp-head">
          <ProjectMark project={project} size="sm" />
          <b>{row.tag}</b>
          <span className="rp-name">{row.name}</span>
          <span className="rp-date">{row.allMerged ? dateSaid(row.finishedAt) : 'so far'}</span>
        </span>
        <span className="rp-figures">
          <span>
            <b>{row.slicesMerged}</b> slices
          </span>
          {FIGURES.map(({ key, label }) => (
            <span key={key}>
              <b>{measureSaid(key, row.measures[key])}</b> {label} {row.measures[key] === null ? null : <Arrow measure={key} trend={trends[key]} />}
            </span>
          ))}
        </span>
      </span>
    </ListDetailRow>
  );
}
