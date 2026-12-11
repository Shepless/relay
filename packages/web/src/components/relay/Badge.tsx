import type { ComponentProps } from 'react';
import { cn } from '../../ui/cn';

interface BadgeProps extends ComponentProps<'span'> {
  /** neutral: filled. outline: quieter. For facts with no lifecycle (Idle, Built-in, v3.22.0); a state uses StatusBadge. */
  readonly variant?: 'neutral' | 'outline';
}

export function Badge({ variant = 'neutral', className, ...rest }: BadgeProps) {
  return (
    <span
      className={cn('inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-xs font-medium tabular-nums whitespace-nowrap', variant === 'neutral' ? 'bg-secondary text-foreground' : 'text-muted-foreground shadow-[inset_0_0_0_1px_var(--input)]', className)}
      {...rest}
    />
  );
}

interface MonogramProps {
  /** The project name; the first letter is shown. */
  readonly name: string;
  readonly size?: 'sm' | 'lg';
}

export function Monogram({ name, size = 'sm' }: MonogramProps) {
  return (
    <span className={cn('grid shrink-0 place-items-center bg-secondary font-bold text-foreground shadow-[inset_0_0_0_1px_var(--border)]', size === 'lg' ? 'size-9 rounded-md text-[15px]' : 'size-[22px] rounded-sm text-xs')} aria-hidden="true">
      {name.charAt(0).toUpperCase()}
    </span>
  );
}
