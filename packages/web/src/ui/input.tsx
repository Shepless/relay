import type { ComponentProps } from 'react';
import { cn } from './cn';

export const fieldClasses = 'rounded-sm border border-field-edge bg-background/70 px-2.5 max-md:text-[16px] md:text-[13px] pointer-coarse:text-[16px] text-foreground transition-colors outline-none enabled:hover:not-focus-visible:border-input/35 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive';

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
        fieldClasses,
        'flex h-8 pointer-coarse:h-9 w-full min-w-0 placeholder:text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}
