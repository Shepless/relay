import { Spinner } from '../kit';
import type { EfficiencyRows } from './useEfficiency';

/** The reports tab: for now only its loading and empty states; the milestone list and its report come in later slices. */
export function Reports({ data }: { data: EfficiencyRows }) {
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
