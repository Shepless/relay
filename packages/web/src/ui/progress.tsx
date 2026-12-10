import type { ComponentProps } from 'react';
import { cn } from './cn';

const TONES = { default: 'bg-primary', warning: 'bg-warning', destructive: 'bg-destructive' } as const;

type ProgressProps = Omit<ComponentProps<'div'>, 'children'> & {
  /** How full the bar is, 0–100; a value outside the range is held to it. */
  readonly value: number;
  readonly tone?: keyof typeof TONES;
};

/** shadcn/ui's Progress without a new dependency: an `input` track (as the unchecked `Switch`, visible on `card`) filled to `value` percent in the theme highlight or a warning tone. */
export function Progress({ value, tone = 'default', className, ...props }: ProgressProps) {
  const filled = Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
  return (
    <div
      role="progressbar"
      data-slot="progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(filled)}
      className={cn('relative h-1.5 w-full overflow-hidden rounded-full bg-input/80', className)}
      {...props}
    >
      <div data-slot="progress-indicator" className={cn('h-full transition-[width]', TONES[tone])} style={{ width: `${filled}%` }} />
    </div>
  );
}
