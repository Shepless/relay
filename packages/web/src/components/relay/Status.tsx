import { DEFAULT_WORKFLOW_TEMPLATES, type SliceStatus } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Icon, Spinner, type IconName } from './Icon';

/** Eleven tones on five signal colours (grey for not moving, blue in motion, amber waiting on you, red broke, green done, teal shipped); each has its own glyph, and dots their own shape, so colour is never the only cue. */
export type StatusTone = 'planned' | 'queued' | 'held' | 'archived' | 'building' | 'retrying' | 'review' | 'needs_user' | 'failed' | 'completed' | 'released';

/** The one map from a lifecycle tone to its glyph, signal colour and dot shape. */
const STATUS: Readonly<Record<StatusTone, { readonly glyph: IconName; readonly text: string; readonly wash: string; readonly dot: string }>> = {
  planned: { glyph: 'circle-dashed', text: 'text-muted-foreground', wash: 'bg-muted-foreground/12', dot: 'rounded-full border-[1.5px] border-current' },
  queued: { glyph: 'clock', text: 'text-muted-foreground', wash: 'bg-muted-foreground/12', dot: 'rounded-full bg-current' },
  held: { glyph: 'circle-pause', text: 'text-muted-foreground', wash: 'bg-muted-foreground/12', dot: 'rounded-[2px] bg-current' },
  archived: { glyph: 'archive', text: 'text-muted-foreground', wash: 'bg-muted-foreground/12', dot: 'rounded-[2px] border-[1.5px] border-current' },
  building: { glyph: 'circle-play', text: 'text-info', wash: 'bg-info/12', dot: 'rounded-full bg-current' },
  retrying: { glyph: 'rotate-cw', text: 'text-info', wash: 'bg-info/12', dot: 'rounded-full border-[1.5px] border-current' },
  review: { glyph: 'eye', text: 'text-info', wash: 'bg-info/12', dot: 'rotate-45 rounded-[1px] border-[1.5px] border-current' },
  needs_user: { glyph: 'triangle-alert', text: 'text-warning', wash: 'bg-warning/12', dot: 'rotate-45 rounded-[1px] bg-current' },
  failed: { glyph: 'octagon-x', text: 'text-destructive', wash: 'bg-destructive/12', dot: 'rotate-45 rounded-[1px] bg-current' },
  completed: { glyph: 'circle-check', text: 'text-success', wash: 'bg-success/12', dot: 'rounded-full bg-current' },
  released: { glyph: 'package-check', text: 'text-released', wash: 'bg-released/12', dot: 'rounded-full bg-current' },
};

/** A slice status kind's tone (the kind comes from `sliceStatusOf`): an owner-stopped slice reads as parked, a merged one as completed. */
export const SLICE_STATUS_TONE: Readonly<Record<SliceStatus['kind'], StatusTone>> = {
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

/** A milestone's status as a word and tone. */
export const MILESTONE_STATUS_TONE: Readonly<Record<'scoped' | 'active' | 'shipped', { readonly word: string; readonly tone: StatusTone }>> = {
  scoped: { word: 'Scoped', tone: 'planned' },
  active: { word: 'Active', tone: 'building' },
  shipped: { word: 'Shipped', tone: 'released' },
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

interface StatusIconProps {
  readonly tone: StatusTone;
  readonly size?: 14 | 16 | 18;
  /** Spin the Running glyph. Off in static lists if many rows are running at once. */
  readonly animate?: boolean;
  readonly className?: string;
}

export function StatusIcon({ tone, size = 16, animate = true, className }: StatusIconProps) {
  const status = STATUS[tone];
  return (
    <span data-tone={tone} className={cn('inline-flex shrink-0', status.text, className)}>
      {tone === 'building' && animate ? (
        <>
          <Spinner size={size} className="[animation-duration:1.6s] motion-reduce:hidden" />
          <Icon name={status.glyph} size={size} className="hidden motion-reduce:block" />
        </>
      ) : (
        <Icon name={status.glyph} size={size} />
      )}
    </span>
  );
}

interface StatusBadgeProps {
  readonly tone: StatusTone;
  /** Short label in sentence case: "Running", "Needs you", "Running · build". */
  readonly children: ReactNode;
  /** Show the glyph. Turn off when a StatusIcon already leads the row. */
  readonly icon?: boolean;
}

export function StatusBadge({ tone, children, icon = true }: StatusBadgeProps) {
  const status = STATUS[tone];
  return (
    <span data-tone={tone} className={cn('inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-xs font-medium whitespace-nowrap', status.text, status.wash)}>
      {icon ? <Icon name={status.glyph} size={12} /> : null}
      {children}
    </span>
  );
}

const DOT = {
  ...STATUS,
  primary: { text: 'text-primary', dot: 'rounded-full bg-current' },
  warning: { text: 'text-warning', dot: 'rounded-full bg-current' },
};

interface StatusDotProps {
  readonly tone: keyof typeof DOT;
  readonly label?: string;
  readonly role?: 'img' | 'status';
  readonly className?: string;
}

/** 6px shape for dense strips only. Prefer StatusIcon. */
export function StatusDot({ tone, className, label, role = 'img' }: StatusDotProps) {
  const status = DOT[tone];
  return <span data-tone={tone} className={cn('inline-block size-1.5 shrink-0', status.text, status.dot, className)}
    role={label ? role : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;
}

/** A slice's glyph from its one `sliceStatusOf` status. */
export function SliceStatusIcon({ status, ...props }: Omit<StatusIconProps, 'tone'> & { readonly status: SliceStatus }) {
  return <StatusIcon tone={SLICE_STATUS_TONE[status.kind]} {...props} />;
}

/** A slice's label from its one `sliceStatusOf` status, in its tone. */
export function SliceStatusBadge({ status, ...props }: Omit<StatusBadgeProps, 'tone' | 'children'> & { readonly status: SliceStatus }) {
  return <StatusBadge tone={SLICE_STATUS_TONE[status.kind]} {...props}>{status.label}</StatusBadge>;
}

/** A slice's dot from its one `sliceStatusOf` status. */
export function SliceStatusDot({ status, ...props }: Omit<StatusDotProps, 'tone'> & { readonly status: SliceStatus }) {
  return <StatusDot tone={SLICE_STATUS_TONE[status.kind]} {...props} />;
}

export type WorkType = 'feature' | 'bugfix' | 'docs' | 'spike' | 'revert' | 'release' | 'custom';

const WORK_TYPE: Readonly<Record<WorkType, { readonly icon: IconName; readonly label: string }>> = {
  feature: { icon: 'sparkles', label: 'Feature' },
  bugfix: { icon: 'bug', label: 'Bug fix' },
  docs: { icon: 'book-open', label: 'Docs' },
  spike: { icon: 'binoculars', label: 'Research' },
  revert: { icon: 'rotate-ccw', label: 'Revert' },
  release: { icon: 'rocket', label: 'Release' },
  custom: { icon: 'workflow', label: 'Custom' },
};

const BY_SLUG: Readonly<Record<string, WorkType>> = { feature: 'feature', bugfix: 'bugfix', docs: 'docs', revert: 'revert', release: 'release' };
const BY_KIND = { delivery: 'feature', thinking: 'spike', release: 'release' } as const;

/**
 * A workflow's work type: the built-ins by slug, the other built-in templates (the thinking ones) by their kind, and
 * every custom workflow as `custom`, whatever its kind: the workflow arrow says "yours".
 */
export function workTypeFromSlug(slug: string): WorkType {
  const named = Object.hasOwn(BY_SLUG, slug) ? BY_SLUG[slug] : undefined;
  if (named !== undefined) return named;
  // own keys only, so a slug such as `constructor` never reads an inherited one
  const template = Object.hasOwn(DEFAULT_WORKFLOW_TEMPLATES, slug) ? DEFAULT_WORKFLOW_TEMPLATES[slug as keyof typeof DEFAULT_WORKFLOW_TEMPLATES] : undefined;
  return template === undefined ? 'custom' : BY_KIND[template.kind];
}

interface WorkTypeLabelProps {
  readonly type: WorkType;
  /** Override the name, e.g. a custom workflow's own name. */
  readonly label?: string;
}

export function WorkTypeLabel({ type, label }: WorkTypeLabelProps) {
  const work = WORK_TYPE[type];
  return (
    <span data-work-type={type} className="inline-flex shrink-0 items-center gap-1 text-xs font-medium whitespace-nowrap text-muted-foreground">
      <Icon name={work.icon} size={14} />
      {label ?? work.label}
    </span>
  );
}
