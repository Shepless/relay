import type { ComponentProps } from 'react';
import { cn } from './cn';

/**
 * shadcn/ui's Input. Phones get 16 px in pixels, not `text-base` (14 px under the tightened root): below 16 px iOS
 * Safari zooms the page on focus.
 */
export function Input({ className, type, ...props }: ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'flex h-9 w-full min-w-0 rounded-md border border-input bg-input/30 px-3 py-1 text-[16px] shadow-xs transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive md:text-sm',
        className,
      )}
      {...props}
    />
  );
}
