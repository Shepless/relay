import type { SliceStatus } from '@relay-v3/contract';
import { cn } from './cn';

/**
 * The one visual grammar for where work stands. Each tone has its own colour (`--status-*` in tokens.css) and a
 * shape, so two tones never rely on colour alone: circles for the normal flow, diamonds for what needs a look, squares
 * for what is parked. Only `building` moves, and only when the owner allows motion.
 */
export type StatusTone =
  | 'planned' | 'queued' | 'building' | 'retrying' | 'review' | 'needs_user' | 'held' | 'completed' | 'released' | 'failed' | 'archived';

const DOT: Readonly<Record<StatusTone, string>> = {
  planned: 'rounded-full border-[1.5px] border-status-planned',
  queued: 'rounded-full bg-status-queued',
  building: 'rounded-full bg-status-building motion-safe:animate-pulse',
  retrying: 'rounded-full border-[1.5px] border-status-retrying bg-status-retrying/35',
  review: 'rotate-45 rounded-[1px] border-[1.5px] border-status-review',
  needs_user: 'rotate-45 rounded-[1px] bg-status-needs-user',
  held: 'rounded-[2px] bg-status-held',
  completed: 'rounded-full bg-status-completed',
  released: 'rounded-full bg-status-released ring-2 ring-status-released/35',
  failed: 'rotate-45 rounded-[1px] bg-status-failed',
  archived: 'rounded-[2px] border-[1.5px] border-status-archived',
};

/** A badge's 12% wash and ink in a tone's colour, beside its dot so the two never drift apart. */
export const STATUS_WASH: Readonly<Record<StatusTone, string>> = {
  planned: 'bg-status-planned/12 text-status-planned',
  queued: 'bg-status-queued/12 text-status-queued',
  building: 'bg-status-building/12 text-status-building',
  retrying: 'bg-status-retrying/12 text-status-retrying',
  review: 'bg-status-review/12 text-status-review',
  needs_user: 'bg-status-needs-user/12 text-status-needs-user',
  held: 'bg-status-held/12 text-status-held',
  completed: 'bg-status-completed/12 text-status-completed',
  released: 'bg-status-released/12 text-status-released',
  failed: 'bg-status-failed/12 text-status-failed',
  archived: 'bg-status-archived/12 text-status-archived',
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
