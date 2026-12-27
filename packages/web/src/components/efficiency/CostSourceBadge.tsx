import type { CostSource } from '@relay-v3/contract';
import { Badge } from '../relay/Badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip';
import { costSourceLabel } from './format';

const EXPLAIN: Readonly<Partial<Record<CostSource, string>>> = {
  estimated: 'Priced from the pricing table; the runner reported no cost.',
  mixed: 'Part reported by the runner, part priced from the pricing table.',
};

/**
 * Where a cost came from, in neutral tones (cost attribution is never an alarm): reported is filled, the rest outlined,
 * and estimated or mixed explain themselves on hover and focus. Renders nothing for an unknown source, whose text is `NO_PRICE`.
 * Pass `focusable={false}` inside an interactive parent (a button), which must not hold a second tab stop.
 */
export function CostSourceBadge({ source, focusable = true }: { readonly source: CostSource; readonly focusable?: boolean }) {
  if (source === 'unknown') return null;
  const badge = (
    <Badge variant={source === 'reported' ? 'neutral' : 'outline'} tabIndex={focusable && EXPLAIN[source] !== undefined ? 0 : undefined}>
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
