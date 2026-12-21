import { normalizePlanTier } from '@relay-v3/contract';
import type { ComponentProps } from 'react';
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

interface MonogramProps {
  /** The project name; the first letter is shown. */
  readonly name: string;
  readonly size?: 'sm' | 'lg';
}

export function Monogram({ name, size = 'sm' }: MonogramProps) {
  return (
    <span className={cn('grid shrink-0 place-items-center bg-secondary font-bold text-foreground border border-hairline', size === 'lg' ? 'size-9 rounded-md text-[15px]' : 'size-[22px] rounded-sm text-xs')} aria-hidden="true">
      {name.charAt(0).toUpperCase()}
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
