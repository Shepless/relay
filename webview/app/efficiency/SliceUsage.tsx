import type { SliceUsage as Usage, TryOutcome } from '../../../src/shared/contracts/efficiency';
import { FINDING_KINDS, FINDING_KIND_WORD } from '../../../src/shared/findingKinds';
import { StackBar } from './StackBar';
import { usageTotal } from './useSliceUsage';

const OUTCOME_WORD: Record<TryOutcome, string> = { merged: 'Merged', sent_back: 'Sent back', failed_tests: 'Failed tests', again: 'Again' };

/** A count of tokens, short: `950`, `477k`, `17.0M`, `1.2B`. The one rule for the header and the Usage tab. */
export function tokenCount(n: number): string {
  const whole = Math.max(0, Math.round(n));
  if (whole < 1000) {
    return String(whole);
  }
  if (Math.round(whole / 1000) < 1000) {
    return `${Math.round(whole / 1000)}k`;
  }
  return whole < 999_950_000 ? `${(whole / 1e6).toFixed(1)}M` : `${(whole / 1e9).toFixed(1)}B`;
}

/** A slice's total spend, as one quiet phrase ("17.0M tokens"). */
export const tokensSaid = (sum: { total: number }): string => `${tokenCount(sum.total)} tokens`;

const minSaid = (n: number): string => `${Math.round(n * 10) / 10} min`;

/** A slice's usage in one place, from one `SliceUsage`: tokens, time, tries and why it was sent back. */
export function SliceUsage({ usage, merged }: { usage: Usage | null | undefined; merged: boolean }) {
  if (usage === undefined) {
    return <p className="su-none">Loading…</p>;
  }
  if (!usage) {
    return <p className="su-none">Nothing has been spent on this slice yet.</p>;
  }
  const { tokens, stepMinutes: time } = usage;
  const firstTry = merged && usage.retries === 0 && usage.tries.length <= 1;
  const unsorted = usage.findings.filter((finding) => !finding.kind);
  const bare = FINDING_KINDS.filter((kind) => !usage.findings.some((finding) => finding.kind === kind));
  return (
    <div className="su">
      <section>
        <h3>Tokens</h3>
        {usage.tokensRecorded ? (
          <>
            <div className="su-total">{tokensSaid({ total: usageTotal(usage) })}</div>
            <StackBar
              label="Tokens"
              parts={[
                { key: 'input', label: 'Input', value: tokens.input, said: tokenCount(tokens.input) },
                { key: 'cached', label: 'Cached', value: tokens.cached, said: tokenCount(tokens.cached) },
                { key: 'written', label: 'Written to cache', value: tokens.written, said: tokenCount(tokens.written) },
                { key: 'output', label: 'Output', value: tokens.output, said: tokenCount(tokens.output) },
              ]}
            />
          </>
        ) : (
          <p className="su-none">No tokens were recorded for this slice.</p>
        )}
      </section>
      <section>
        <h3>Time</h3>
        <div className="su-total">{minSaid(usage.minutes)}</div>
        <StackBar
          label="Time"
          parts={[
            { key: 'build', label: 'Build', value: time.build, said: minSaid(time.build) },
            { key: 'test', label: 'Test', value: time.test, said: minSaid(time.test) },
            { key: 'review', label: 'Review', value: time.review, said: minSaid(time.review) },
            { key: 'merge', label: 'Merge', value: time.merge, said: minSaid(time.merge) },
          ]}
        />
        {usage.heldMinutes > 0 ? <p className="su-faint">includes {minSaid(usage.heldMinutes)} held</p> : null}
      </section>
      {firstTry ? (
        <p className="su-faint">Merged first try</p>
      ) : (
        <>
          <section>
            <h3>Tries</h3>
            <table className="su-tries">
              <tbody>
                {usage.tries.map((one) => (
                  <tr key={one.n}>
                    <th scope="row">Try {one.n}</th>
                    <td>{usage.tokensRecorded ? `${tokenCount(one.tokens)} tokens` : ''}</td>
                    <td>{minSaid(one.minutes)}</td>
                    <td>{one.outcome ? OUTCOME_WORD[one.outcome] : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section>
            <h3>Why it was sent back</h3>
            {FINDING_KINDS.filter((kind) => !bare.includes(kind)).map((kind) => (
              <FindingGroup key={kind} title={FINDING_KIND_WORD[kind]} items={usage.findings.filter((finding) => finding.kind === kind)} />
            ))}
            {bare.length && bare.length < FINDING_KINDS.length ? <p className="su-faint">None for: {bare.map((kind) => FINDING_KIND_WORD[kind]).join(', ')}</p> : null}
            {unsorted.length ? <FindingGroup title="Not sorted" items={unsorted} /> : null}
            {!usage.findings.length ? <p className="su-none">Nothing was recorded.</p> : null}
          </section>
        </>
      )}
    </div>
  );
}

function FindingGroup({ title, items }: { title: string; items: Usage['findings'] }) {
  return (
    <details className="su-kind">
      <summary>
        {title} · {items.length}
      </summary>
      <ul>
        {items.map((item, i) => (
          <li key={i}>
            Try {item.try}: {item.text}
          </li>
        ))}
      </ul>
    </details>
  );
}
