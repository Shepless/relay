import type { ComponentProps } from 'react';
import { cn } from './cn';

/**
 * shadcn/ui's Input on the Relay field look. Phones get 16 px in pixels, not the 13 px of the kit: below 16 px iOS
 * Safari zooms the page on focus.
 */
export function Input({ className, type, ...props }: ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'flex h-8 w-full min-w-0 rounded-md border border-foreground/12 bg-foreground/[0.04] px-2.5 text-[16px] text-foreground transition-colors outline-none placeholder:text-muted-foreground hover:border-foreground/20 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive md:text-[13px]',
        className,
      )}
      {...props}
    />
  );
}
