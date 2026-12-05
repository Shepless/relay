import { Spinner } from '../kit';
import type { EfficiencyRows } from './useEfficiency';

/** The trends tab: for now only its loading and empty states; the charts come in later slices. */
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
  return null;
}
