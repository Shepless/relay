import { normalizePlanTier } from '@relay-v3/contract';
import { useState, type ComponentProps, type ReactNode } from 'react';
import { followLink } from '../../layouts/nav';
import { cn } from '../../ui/cn';

interface BadgeProps extends ComponentProps<'span'> {
  /** neutral: filled. outline: quieter. For facts with no lifecycle (Idle, Built-in, v3.22.0); a state uses StatusBadge. */
  readonly variant?: 'neutral' | 'outline';
}

export function Badge({ variant = 'neutral', className, ...rest }: BadgeProps) {
  return (
    <span
      className={cn('inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-xs font-medium tabular-nums whitespace-nowrap', variant === 'neutral' ? 'bg-secondary text-foreground' : 'text-muted-foreground border border-raised-edge', className)}
      {...rest}
    />
  );
}

/**
 * The outlined ticket badge that leads a piece of work back to the backlog item it came from. It sits inside clickable
 * rows, so a click stops at the badge instead of also opening the row (a modified click still opens a new tab); on
 * touch an invisible margin widens its target.
 */
export function TicketBadge({ href, label }: { readonly href: string; readonly label: string }) {
  return (
    <a
      href={href}
      aria-label={`Backlog item ${label}`}
      title={`Backlog item ${label}`}
      onClick={(event) => {
        event.stopPropagation();
        followLink(event);
      }}
      className={cn(
        "relative inline-flex h-5 shrink-0 items-center rounded-sm border border-raised-edge px-1.5 text-xs font-medium tabular-nums whitespace-nowrap text-muted-foreground",
        "transition-colors duration-140 ease-out hover:bg-secondary hover:text-foreground",
        "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary",
        "before:absolute before:-inset-x-1 before:-inset-y-3 before:content-[''] md:before:hidden",
      )}
    >
      {label}
    </a>
  );
}

/** A project's High count, and how far it can be trusted: `stale` may be out of date, `unknown` was never reported. */
export interface Attention {
  readonly high: number;
  readonly stale: boolean;
  readonly unknown: boolean;
}

/** The one High-priority count pill; nothing at zero. */
export function HighCount({ count, stale = false }: { readonly count: number; readonly stale?: boolean }) {
  if (count === 0) return null;
  return (
    <span className={cn('inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-warning px-1 text-[11px] font-bold tabular-nums text-background', stale && 'opacity-60')}>
      {count}<span className="sr-only"> high priority{stale && ', may be out of date'}</span>
    </span>
  );
}

/** {@link HighCount}, or a muted mark where zero cannot be trusted. */
export function AttentionCount({ attention: { high, stale, unknown } }: { readonly attention: Attention }) {
  if (high > 0) return <HighCount count={high} stale={stale} />;
  if (!stale && !unknown) return null;
  const why = stale ? 'High priority count may be out of date' : 'High priority count not known yet';
  return (
    <span title={why} className="shrink-0 text-xs text-muted-foreground">
      <span aria-hidden>{stale ? '?' : '–'}</span><span className="sr-only">{why}</span>
    </span>
  );
}

/** High-contrast plan tier pill (`Ultra`, `Max 20x`, `Pro`, `API`…) shown beside a signed-in subscription title. */
export function PlanBadge({ plan, className }: { readonly plan: string | null | undefined; readonly className?: string }) {
  const tier = normalizePlanTier(plan);
  if (tier === null) return null;
  return (
    <Badge
      data-plan-badge
      className={cn('border border-edge font-semibold', className)}
    >
      {tier}
    </Badge>
  );
}

/** A project's custom icon filling its tile; `fallback` while it has none or once it fails to load. */
export function ProjectIconImage({ iconUrl, fallback }: { readonly iconUrl: string | null | undefined; readonly fallback: ReactNode }) {
  // the failed address, not a flag: a new icon gets its own try without an effect to reset it
  const [failed, setFailed] = useState<string | null>(null);
  if (!iconUrl || iconUrl === failed) return fallback;
  // min-h-0: without it a tall icon stretches the tile's auto grid row and is cropped instead of fitted
  return <img src={iconUrl} alt="" draggable={false} onError={() => setFailed(iconUrl)} className="size-full min-h-0 rounded-[inherit] object-contain" />;
}

interface MonogramProps {
  /** The project name; the first letter is shown when there is no icon. */
  readonly name: string;
  readonly iconUrl?: string | null | undefined;
  readonly size?: 'sm' | 'lg';
}

export function Monogram({ name, iconUrl, size = 'sm' }: MonogramProps) {
  return (
    <span className={cn('grid shrink-0 place-items-center overflow-hidden bg-secondary font-bold text-foreground border border-hairline', size === 'lg' ? 'size-9 rounded-md text-[15px]' : 'size-[22px] rounded-sm text-xs')} aria-hidden="true">
      <ProjectIconImage iconUrl={iconUrl} fallback={name.charAt(0).toUpperCase()} />
    </span>
  );
}

/** Visual hint only. The action owns the keyboard binding and accessible label. */
export function Kbd({ children }: { readonly children: string }) {
  return (
    <span aria-hidden="true" className="inline-flex shrink-0 gap-0.5">
      {Array.from(children, (key, index) => (
        <kbd key={index} className="grid size-[18px] place-items-center rounded-[5px] border border-current/25 font-sans text-[11px] leading-none font-medium tabular-nums opacity-75">{key}</kbd>
      ))}
    </span>
  );
}
