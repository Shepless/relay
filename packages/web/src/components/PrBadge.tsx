import type { MouseEvent } from 'react';
import { StatusBadge, type StatusTone } from './relay/Status';

type PrState = 'open' | 'merged' | 'closed';

const PR_TONE: Readonly<Record<PrState, StatusTone>> = { open: 'building', merged: 'released', closed: 'archived' };

interface PrBadgeProps {
  readonly url: string;
  readonly number: number | null | undefined;
  readonly state: PrState | null | undefined;
}

/** A pull request Relay raised as a badge that opens it on its host; its tone follows where the request stands. */
export function PrBadge({ url, number, state }: PrBadgeProps) {
  const label = number === null || number === undefined ? 'PR' : `PR #${number}`;
  return (
    // a click on the link must not also open the row it sits in
    <a href={url} target="_blank" rel="noreferrer" className="touch-target inline-flex items-center" data-pr-state={state ?? undefined} aria-label={`${label}${state ? ` (${state})` : ''}`} onClick={(event: MouseEvent) => event.stopPropagation()}>
      <StatusBadge tone={state ? PR_TONE[state] : 'planned'} icon={false}>{label}</StatusBadge>
    </a>
  );
}
