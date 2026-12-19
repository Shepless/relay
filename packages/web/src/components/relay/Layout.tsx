import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';

type Gap = 0 | 1 | 2 | 3 | 4 | 6 | 8;
const GAP: Readonly<Record<Gap, string>> = { 0: 'gap-0', 1: 'gap-1', 2: 'gap-2', 3: 'gap-3', 4: 'gap-4', 6: 'gap-6', 8: 'gap-8' };
const ALIGN = { start: 'items-start', center: 'items-center', end: 'items-end', baseline: 'items-baseline', stretch: 'items-stretch' } as const;
const JUSTIFY = { start: 'justify-start', center: 'justify-center', end: 'justify-end', between: 'justify-between' } as const;

interface RowProps {
  /** Spacing step: 1 = 4px, 2 = 8, 3 = 12, 4 = 16, 6 = 24, 8 = 32. */
  readonly gap?: Gap;
  readonly align?: keyof typeof ALIGN;
  readonly justify?: keyof typeof JUSTIFY;
  readonly wrap?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

export function Row({ gap = 2, align = 'center', justify = 'start', wrap, className, children }: RowProps) {
  return <div className={cn('flex min-w-0', GAP[gap], ALIGN[align], JUSTIFY[justify], wrap && 'flex-wrap', className)}>{children}</div>;
}

interface ColumnProps {
  readonly gap?: Gap;
  readonly align?: 'start' | 'center' | 'end' | 'stretch';
  readonly className?: string;
  readonly children: ReactNode;
}

export function Column({ gap = 2, align = 'stretch', className, children }: ColumnProps) {
  return <div className={cn('flex min-w-0 flex-col', GAP[gap], ALIGN[align], className)}>{children}</div>;
}

const COLS = { 2: 'md:grid-cols-2', 3: 'md:grid-cols-2 lg:grid-cols-3', 4: 'md:grid-cols-2 lg:grid-cols-4' } as const;

interface GridProps {
  /** Columns at lg and up. Collapses to 2 at md and 1 below. */
  readonly cols?: keyof typeof COLS;
  readonly gap?: 2 | 3 | 4 | 6;
  readonly className?: string;
  readonly children: ReactNode;
}

export function Grid({ cols = 3, gap = 3, className, children }: GridProps) {
  return <div className={cn('grid grid-cols-1', COLS[cols], GAP[gap], className)}>{children}</div>;
}

/** Pushes what follows to the far end of a Row. */
export function Spacer() {
  return <span className="min-w-0 flex-1" />;
}

export function Divider({ className }: { readonly className?: string }) {
  return <div role="separator" className={cn('h-px shrink-0 bg-border', className)} />;
}

/** The nine type styles are `@utility` classes in tokens.css, named for themselves. */
const TEXT = {
  display: 'display',
  title: 'title',
  heading: 'heading',
  label: 'label',
  body: 'body',
  small: 'small',
  caption: 'caption',
  overline: 'relay-overline text-muted-foreground',
  code: 'code',
} as const;

interface TextProps {
  /** One of the nine type styles. */
  readonly variant?: keyof typeof TEXT;
  readonly muted?: boolean;
  readonly truncate?: boolean;
  readonly as?: 'span' | 'p' | 'div' | 'h1' | 'h2' | 'h3';
  readonly className?: string;
  /** The full text where the visible text is clamped. */
  readonly title?: string;
  readonly children: ReactNode;
}

export function Text({ variant = 'body', muted, truncate, as: Tag = 'span', className, title, children }: TextProps) {
  return <Tag title={title} className={cn('m-0', TEXT[variant], muted && 'text-muted-foreground', truncate && 'min-w-0 truncate', className)}>{children}</Tag>;
}
