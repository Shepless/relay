import type { ComponentProps } from 'react';
import { cn } from './cn';
import { fieldClasses } from './input';

/**
 * shadcn/ui's Textarea on the Relay field look: `field-sizing-content` grows it with its text, so it needs no script to
 * auto-size. Phones get 16 px in pixels, not the 13 px of the kit: below 16 px iOS Safari zooms the page on focus.
 */
export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        fieldClasses,
        'flex field-sizing-content min-h-18 w-full resize-none py-2 leading-5 placeholder:text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}
