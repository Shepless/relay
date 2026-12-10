import type { ComponentProps } from 'react';
import { cn } from './cn';

/**
 * shadcn/ui's Textarea: `field-sizing-content` grows it with its text, so it needs no script to auto-size. Phones get
 * 16 px in pixels, not `text-base` (14 px under the tightened root): below 16 px iOS Safari zooms the page on focus.
 */
export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'flex field-sizing-content min-h-16 w-full rounded-md border border-input bg-input/30 px-3 py-2 text-[16px] shadow-xs transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive md:text-sm',
        className,
      )}
      {...props}
    />
  );
}
