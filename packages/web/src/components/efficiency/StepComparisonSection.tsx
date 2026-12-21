import type { RpcOutput } from '@relay-v3/contract';
import { ModelFrontierSection } from './ModelFrontierSection';

type Row = RpcOutput<'efficiency.report'>['rows'][number];

/** Efficiency v2 model frontier dumbbell plot, paired leaderboard, and fused Routes bar-table. */
export function StepComparisonSection({ rows }: { readonly rows: readonly Row[] }) {
  return <ModelFrontierSection rows={rows} />;
}
