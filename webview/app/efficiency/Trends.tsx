import { Box, Chip, Disclosure, Spinner, Table } from '../kit';
import { fromSaid, trendOf, type MeasureKey } from '../../../src/shared/efficiency';
import { BarChart, LineChart, type Point } from './Chart';
import type { EfficiencyRows } from './useEfficiency';

const SHOWN = 6;
const PANELS: { key: MeasureKey; title: string; line?: boolean }[] = [
  { key: 'tokensPerSlice', title: 'Tokens per slice' },
  { key: 'firstTryRate', title: 'Merged first try', line: true },
  { key: 'minutesPerSlice', title: 'Minutes to merge' },
];

const said = (key: MeasureKey, value: number): string => (key === 'firstTryRate' ? `${Math.round(value * 100)}%` : Math.round(value).toLocaleString('en-US'));

/** The trends tab: the newest milestones in the filter on three charts, each against the one before, and every milestone in a table. */
export function Trends({ data }: { data: EfficiencyRows }) {
  if (data.loading) {
    return (
      <p className="ef-note" role="status">
        <Spinner /> Reading…
      </p>
    );
  }
  if (!data.rows.length) {
    return <p className="ef-note">No finished work yet.</p>;
  }
  // (the rows are the filter's own, oldest first: the one before a milestone is the one before it here)
  const rows = data.rows.map((row) => ({ milestone: row.tag, measures: row.measures }));
  const last = rows.length - 1;
  const from = rows.length - Math.min(SHOWN, rows.length);
  const before = last > 0 ? rows[last - 1].milestone : null;
  return (
    <div className="tr-page">
      <p className="tr-latest">{before ? `Latest ${rows[last].milestone} · against ${before}` : `Latest ${rows[last].milestone}`}</p>
      <div className="tr-panels">
        {PANELS.map(({ key, title, line }) => {
          const trend = trendOf(rows, last, key);
          const own = rows[last].measures[key];
          const points: Point[] = rows.slice(from).map((row, i) => {
            const t = trendOf(rows, from + i, key);
            const value = row.measures[key];
            return { label: row.milestone, value, said: value === null ? 'no records' : said(key, value), worse: t.verdict === 'worse', first: t.from === null && value !== null };
          });
          return (
            <Box key={key} title={title}>
              <p className="tr-figure">{own === null ? 'no records' : said(key, own)}</p>
              <Chip tone={trend.verdict === 'better' ? 'done' : trend.verdict === 'worse' ? 'bad' : 'quiet'}>{fromSaid(key, trend)}</Chip>
              {line ? <LineChart title={title} points={points} max={1} /> : <BarChart title={title} points={points} />}
            </Box>
          );
        })}
      </div>
      <p className="tr-legend">Striped bar or diamond: worse than the one before. Grey bar: nothing before it. A gap: no records.</p>
      <Disclosure label="More details">
        <Table
          columns={[{ title: 'Milestone' }, { title: 'Slices', num: true }, { title: 'Tokens per slice', num: true }, { title: 'Merged first try', num: true }, { title: 'Minutes to merge', num: true }]}
          rows={data.rows.map((row) => ({
            key: `${row.projectId}:${row.milestoneId}`,
            cells: [row.tag, row.slicesMerged, ...PANELS.map(({ key }) => (row.measures[key] === null ? '—' : said(key, row.measures[key] as number)))],
          }))}
        />
      </Disclosure>
    </div>
  );
}
