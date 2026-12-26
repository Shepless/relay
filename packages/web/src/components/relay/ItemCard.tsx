import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { pressable } from './Panel';

interface ItemCardProps {
  readonly kind: 'slice' | 'playbook' | 'architecture' | 'abtest';
  readonly indicator: ReactNode;
  readonly title: string;
  /** Keeps the title on one line, cut with an ellipsis; the full title stays in the tooltip. */
  readonly singleLine?: boolean;
  readonly cue: string | undefined;
  /** Absent while there is nothing to open: the card is then not a button. */
  readonly onClick?: (() => void) | undefined;
  readonly expanded?: boolean;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

export function ItemCard({ kind, indicator, title, singleLine, cue, onClick, expanded, actions, children }: ItemCardProps) {
  const summary = (
    <div {...(onClick ? pressable(onClick) : {})} data-kind={kind} aria-expanded={expanded}
      className={cn('flex min-w-0 flex-col gap-4 p-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary', onClick && 'cursor-pointer')}>
      <div className="flex items-center gap-1.5">
        {indicator}
        <p title={singleLine ? title : undefined}
          className={cn('text-[13px] leading-snug font-semibold', singleLine ? 'min-w-0 truncate' : 'line-clamp-2 wrap-anywhere')}>{title}</p>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{cue}</span>
      </div>
      {children}
    </div>
  );
  // Keep interactive controls outside the button so neither clicks nor keyboard activation open the card.
  if (actions == null) return summary;
  return (
    <div className="min-w-0">
      {summary}
      <div className="px-4 pb-4" onClick={(event) => event.stopPropagation()}>{actions}</div>
    </div>
  );
}
