import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';

interface HomeTileProps {
  readonly title: string;
  readonly count?: number | undefined;
  /** A short reading beside the title. */
  readonly note?: ReactNode;
  /** At the right of the heading. */
  readonly actions?: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
}

/** One matte card of Home's Bento grid. */
export function HomeTile({ title, count, note, actions, className, children }: HomeTileProps) {
  return (
    <section aria-label={title} className={cn('flex min-w-0 flex-col rounded-lg border border-edge bg-card px-4 py-3 md:px-5 md:py-4', className)}>
      <div className="mb-2 flex min-h-7 items-center gap-2">
        <h2 className="m-0 text-[15px] leading-5 font-semibold tracking-tight">{title}</h2>
        {count !== undefined && <span className="text-muted-foreground tabular-nums">{count}</span>}
        {note}
        <span className="min-w-0 flex-1" />
        {actions}
      </div>
      {children}
    </section>
  );
}

export type MeterTone = 'primary' | 'neutral' | 'warning' | 'destructive';

/** Amber from 80% and red from 95%, over the meter's calm tone. */
export const meterTone = (percent: number, calm: 'primary' | 'neutral' = 'primary'): MeterTone =>
  percent >= 95 ? 'destructive' : percent >= 80 ? 'warning' : calm;

const METER_FILL: Readonly<Record<MeterTone, string>> = { primary: 'bg-primary', neutral: 'bg-muted-foreground', warning: 'bg-warning', destructive: 'bg-destructive' };

export function TileMeter({ label, value, tone }: { readonly label: string; readonly value: number; readonly tone: MeterTone }) {
  return (
    <div role="meter" aria-label={label} aria-valuenow={value} aria-valuemin={0} aria-valuemax={100} data-tone={tone} className="h-1.5 overflow-hidden rounded-full bg-hairline">
      <div className={cn('h-full rounded-full', METER_FILL[tone])} style={{ width: `${value}%` }} />
    </div>
  );
}

/** A quiet "go there" link in a tile heading. */
export function TileLink({ onClick, children }: { readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="-mr-2 inline-flex cursor-pointer touch-target items-center gap-1 rounded-sm px-2 py-1 text-[13px] font-medium whitespace-nowrap text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
      {children}
      <Icon name="arrow-right" size={14} />
    </button>
  );
}
