import type { SliceStatus } from '@relay-v3/contract';
import { cn } from './cn';

/**
 * The one visual grammar for where work stands. Eleven tones share five colours (grey for not moving, blue in motion,
 * amber waiting on you, red broke, green done, teal shipped), so each has its own shape too and no two rely on colour
 * alone: circles for the normal flow, diamonds for what needs a look, squares for what is parked. Only `building`
 * moves, and only when the owner allows motion.
 */
export type StatusTone =
  | 'planned' | 'queued' | 'building' | 'retrying' | 'review' | 'needs_user' | 'held' | 'completed' | 'released' | 'failed' | 'archived';

const DOT: Readonly<Record<StatusTone, string>> = {
  planned: 'rounded-full border-[1.5px] border-muted-foreground',
  queued: 'rounded-full bg-muted-foreground',
  building: 'rounded-full bg-info motion-safe:animate-pulse',
  retrying: 'rounded-full border-[1.5px] border-info bg-info/35',
  review: 'rotate-45 rounded-[1px] border-[1.5px] border-info',
  needs_user: 'rotate-45 rounded-[1px] bg-warning',
  held: 'rounded-[2px] bg-muted-foreground',
  completed: 'rounded-full bg-success',
  released: 'rounded-full bg-released ring-2 ring-released/35',
  failed: 'rotate-45 rounded-[1px] bg-destructive',
  archived: 'rounded-[2px] border-[1.5px] border-muted-foreground',
};

/** A badge's 12% wash and ink in a tone's colour, beside its dot so the two never drift apart. */
export const STATUS_WASH: Readonly<Record<StatusTone, string>> = {
  planned: 'bg-muted-foreground/12 text-muted-foreground',
  queued: 'bg-muted-foreground/12 text-muted-foreground',
  building: 'bg-info/12 text-info',
  retrying: 'bg-info/12 text-info',
  review: 'bg-info/12 text-info',
  needs_user: 'bg-warning/12 text-warning',
  held: 'bg-muted-foreground/12 text-muted-foreground',
  completed: 'bg-success/12 text-success',
  released: 'bg-released/12 text-released',
  failed: 'bg-destructive/12 text-destructive',
  archived: 'bg-muted-foreground/12 text-muted-foreground',
};

/** A slice status kind's tone: an owner-stopped slice reads as parked, a merged one as completed. */
export const SLICE_STATUS_STYLE: Readonly<Record<SliceStatus['kind'], StatusTone>> = {
  planned: 'planned',
  queued: 'queued',
  building: 'building',
  retrying: 'retrying',
  waiting_owner: 'needs_user',
  held: 'held',
  stopped: 'archived',
  merged: 'completed',
  released: 'released',
};

/** A workflow step's live status as a tone. */
export const STEP_STATUS_TONE: Readonly<Record<'pending' | 'running' | 'succeeded' | 'failed' | 'waiting' | 'skipped' | 'stopped', StatusTone>> = {
  pending: 'planned',
  running: 'building',
  succeeded: 'completed',
  failed: 'failed',
  waiting: 'needs_user',
  skipped: 'archived',
  stopped: 'archived',
};

const SIZE = { xs: 'size-1.5', sm: 'size-2', md: 'size-2.5' } as const;

interface StatusDotProps {
  readonly tone: StatusTone;
  readonly size?: keyof typeof SIZE;
  /** Said to assistive tech when the dot stands alone; without one the dot is decoration beside its words. */
  readonly label?: string;
  readonly className?: string;
}

export function StatusDot({ tone, size = 'sm', label, className }: StatusDotProps) {
  return (
    <span
      data-slot="status-dot"
      data-tone={tone}
      {...(label === undefined ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label })}
      className={cn('inline-block shrink-0', SIZE[size], DOT[tone], className)}
    />
  );
}

/** A slice's status kind (from `sliceStatusOf`) as a dot. */
export function SliceStatusDot({ kind, ...props }: Omit<StatusDotProps, 'tone'> & { readonly kind: SliceStatus['kind'] }) {
  return <StatusDot tone={SLICE_STATUS_STYLE[kind]} {...props} />;
}
