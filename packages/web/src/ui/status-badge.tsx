import type { SliceStatus } from '@relay-v3/contract';
import type { ComponentProps, ReactNode } from 'react';
import { Badge } from './badge';
import { cn } from './cn';
import { SLICE_STATUS_STYLE, STATUS_WASH, StatusDot, type StatusTone } from './status-dot';

interface StatusBadgeProps extends Pick<ComponentProps<typeof Badge>, 'size' | 'shape'> {
  readonly tone: StatusTone;
  readonly children: ReactNode;
  /** Leads with the tone's dot, for a badge that stands for a live state such as a connection. */
  readonly dot?: boolean;
  readonly className?: string;
}

/** A status word on a 12% wash of its tone's colour. */
export function StatusBadge({ tone, children, size, shape, dot = false, className }: StatusBadgeProps) {
  return (
    <Badge data-tone={tone} size={size} shape={shape} className={cn('border-transparent', STATUS_WASH[tone], className)}>
      {dot && <StatusDot tone={tone} size="xs" />}
      {children}
    </Badge>
  );
}

/** A slice's one label from `sliceStatusOf`, in its tone. */
export function SliceStatusBadge({ status, ...props }: Omit<StatusBadgeProps, 'tone' | 'children'> & { readonly status: SliceStatus }) {
  return <StatusBadge tone={SLICE_STATUS_STYLE[status.kind]} {...props}>{status.label}</StatusBadge>;
}

/** A milestone's status as a word and tone. */
export const MILESTONE_STATUS_STYLE: Readonly<Record<'scoped' | 'active' | 'shipped', { readonly word: string; readonly tone: StatusTone }>> = {
  scoped: { word: 'Scoped', tone: 'planned' },
  active: { word: 'Active', tone: 'building' },
  shipped: { word: 'Shipped', tone: 'released' },
};
