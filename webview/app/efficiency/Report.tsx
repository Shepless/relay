import type { MilestoneReport, MilestoneRow } from '../../../src/shared/contracts/efficiency';
import { fromSaid } from '../../../src/shared/efficiency';
import { Fold } from '../kit';
import { Arrow, dateSaid, measureSaid, type Trends } from './MilestonePanel';
import { tokenCount } from './SliceUsage';
import { StackBar } from './StackBar';

const minSaid = (n: number): string => `${Math.round(n * 10) / 10} min`;

/** One milestone's report: its four numbers against the milestone before, its slices ranked by tokens, and the split behind them. */
export function Report({ row, trends, report, onSlice }: { row: MilestoneRow; trends: Trends; report: MilestoneReport | null | undefined; onSlice(specPath: string): void }) {
  const tiles = [
    { key: 'firstTryRate' as const, label: 'Merged first try' },
    { key: 'minutesPerSlice' as const, label: 'Min / slice' },
    { key: 'tokensPerSlice' as const, label: 'Tokens / slice' },
  ];
  const slices = [...(report?.slices ?? [])].sort((a, b) => b.tokensTotal - a.tokensTotal);
  const top = Math.max(1, ...slices.map((slice) => slice.tokensTotal));
  const { tokens, stepMinutes: steps } = report ?? {};
  return (
    <section className="rp-report" aria-label={`${row.tag} report`}>
      <h2>
        {row.tag} · {row.name}
      </h2>
      <p className="rp-meta">
        {row.allMerged ? `Finished ${dateSaid(row.finishedAt)}` : 'So far'} · {row.slicesMerged} slices merged · {minSaid(row.minutesTotal)}
      </p>
      <div className="rp-tiles">
        {tiles.map(({ key, label }) => (
          <div key={key} className="rp-tile">
            <span className="rp-cap">{label}</span>
            <b className="rp-value">{measureSaid(key, row.measures[key])}</b>
            <span className={`rp-vs rp-${trends[key].verdict}`}>
              {row.measures[key] === null ? '— nothing to measure' : <><Arrow measure={key} trend={trends[key]} /> {fromSaid(key, trends[key]).replace(/^[↑↓=] /, '')}</>}
            </span>
          </div>
        ))}
        <div className="rp-tile">
          <span className="rp-cap">Slices</span>
          <b className="rp-value">{row.slicesMerged}</b>
        </div>
      </div>
      <h3>Slices, most tokens first</h3>
      {report === undefined ? <p className="rp-none">Loading…</p> : null}
      <ul className="rp-slices">
        {slices.map((slice) => (
          <li key={slice.specPath}>
            <button type="button" className="rp-slice" aria-label={`${slice.title}, opens its details`} onClick={() => onSlice(slice.specPath)}>
              <span className="rp-slice-name">{slice.title}</span>
              {slice.retries > 0 ? <span className="rp-retry">↻ {slice.retries} {slice.retries === 1 ? 'retry' : 'retries'}</span> : null}
              {slice.tokensRecorded ? (
                <>
                  <span className="rp-track" aria-hidden="true">
                    <span className={`rp-fill rp-w${Math.max(5, Math.round((slice.tokensTotal / top) * 20) * 5)}`} />
                  </span>
                  <span className="rp-num">{tokenCount(slice.tokensTotal)}</span>
                </>
              ) : (
                <span className="rp-none">no token records</span>
              )}
              <span className="rp-num">{minSaid(slice.minutes)}</span>
              <span aria-hidden="true">›</span>
            </button>
          </li>
        ))}
      </ul>
      {report && tokens && steps ? (
        <Fold title="More details">
          <StackBar
            label="Tokens"
            parts={(['input', 'cached', 'written', 'output'] as const).map((part) => ({ key: part, label: part === 'written' ? 'Written to cache' : part[0].toUpperCase() + part.slice(1), value: tokens[part], said: tokenCount(tokens[part]) }))}
          />
          <StackBar
            label="Time by step"
            parts={(['build', 'test', 'review', 'merge'] as const).map((part) => ({ key: part, label: part[0].toUpperCase() + part.slice(1), value: steps[part], said: minSaid(steps[part]) }))}
          />
        </Fold>
      ) : null}
    </section>
  );
}
