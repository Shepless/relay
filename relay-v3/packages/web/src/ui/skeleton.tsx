import type { ComponentProps } from 'react';
import { cn } from './cn';

/** shadcn/ui's Skeleton: a pulsing token block standing in for content still being read (still when motion is reduced). */
export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return <div aria-hidden data-slot="skeleton" className={cn('rounded-md bg-muted motion-safe:animate-pulse', className)} {...props} />;
}
