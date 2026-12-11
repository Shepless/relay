import type { ComponentProps } from 'react';
import { cn } from './cn';

/**
 * shadcn/ui's Textarea on the Relay field look: `field-sizing-content` grows it with its text, so it needs no script to
 * auto-size. Phones get 16 px in pixels, not the 13 px of the kit: below 16 px iOS Safari zooms the page on focus.
 */
export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'flex field-sizing-content min-h-18 w-full resize-none rounded-md border border-foreground/12 bg-foreground/[0.04] px-2.5 py-2 text-[16px] leading-5 text-foreground transition-colors outline-none placeholder:text-muted-foreground hover:border-foreground/20 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive md:text-[13px]',
        className,
      )}
      {...props}
    />
  );
}
