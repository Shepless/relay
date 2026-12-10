import type { CostSource } from '@relay-v3/contract';
import { Badge } from '../../ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip';
import { costSourceLabel, dollars } from './format';

/** Shown for a figure with no cost behind it (an uncosted v2 release, a run whose runner never reported), never as `$0.00`. */
export const NO_COST = 'No cost data';

const EXPLAIN: Readonly<Partial<Record<CostSource, string>>> = {
  estimated: 'Priced from the pricing table; the runner reported no cost.',
  mixed: 'Part reported by the runner, part priced from the pricing table.',
};

/** `usd`, or `No cost data` when its source is unknown. */
export const costText = (usd: number | null, source: CostSource): string => (usd === null || source === 'unknown' ? NO_COST : dollars(usd));

/**
 * Where a cost came from, in neutral tones (cost attribution is never an alarm): reported is filled, the rest outlined,
 * and estimated or mixed explain themselves on hover and focus. Renders nothing for an unknown source, whose text is `NO_COST`.
 * Pass `focusable={false}` inside an interactive parent (a button), which must not hold a second tab stop.
 */
export function CostSourceBadge({ source, focusable = true }: { readonly source: CostSource; readonly focusable?: boolean }) {
  if (source === 'unknown') return null;
  const badge = (
    <Badge variant={source === 'reported' ? 'secondary' : 'outline'} size="xs" tabIndex={focusable && EXPLAIN[source] !== undefined ? 0 : undefined}>
      {costSourceLabel(source)}
    </Badge>
  );
  const explanation = EXPLAIN[source];
  if (explanation === undefined) return badge;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{badge}</TooltipTrigger>
      <TooltipContent>{explanation}</TooltipContent>
    </Tooltip>
  );
}
