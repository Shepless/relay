import type { ReactNode } from 'react';
import { pressable } from './Panel';

interface ItemCardProps {
  readonly kind: 'slice' | 'playbook';
  readonly indicator: ReactNode;
  readonly title: string;
  readonly cue: string | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
}

export function ItemCard({ kind, indicator, title, cue, onClick, children }: ItemCardProps) {
  return (
    <div {...pressable(onClick)} data-kind={kind}
      className="flex min-w-0 cursor-pointer flex-col gap-4 p-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
      <div className="flex items-center gap-1.5">
        {indicator}
        <p className="line-clamp-2 text-[13px] leading-snug font-semibold wrap-anywhere">{title}</p>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{cue}</span>
      </div>
      {children}
    </div>
  );
}
