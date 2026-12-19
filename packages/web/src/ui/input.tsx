import type { ComponentProps } from 'react';
import { cn } from './cn';

export const fieldClasses = 'rounded-sm border border-field-edge bg-background/70 px-2.5 max-md:text-[16px] md:text-[13px] pointer-coarse:text-[16px] text-foreground transition-colors outline-none enabled:hover:not-focus-visible:border-input/35 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive';

/*
 * An <input> is a replaced element and cannot host the `touch-target` ::after, so on touch it carries its own reach: a
 * transparent 4px top and bottom border around the 36px field that the paint is clipped inside (`bg-clip-padding`), so
 * the box is 44 tall but is drawn 36, and `-my-1` keeps the row laid out at 36. The edge, focus and invalid lines
 * move to inset rings, which are drawn on the padding box. The vertical radius grows by the border so the drawn
 * corners stay at the kit's radius. The transparent border is important because the hover, focus and invalid
 * selectors are more specific than the coarse-pointer rule.
 */
const touchReach =
  'pointer-coarse:-my-1 pointer-coarse:h-11 pointer-coarse:border-x-0 pointer-coarse:border-y-4 pointer-coarse:border-transparent! pointer-coarse:bg-clip-padding pointer-coarse:rounded-[var(--radius-sm)/calc(var(--radius-sm)+4px)] pointer-coarse:inset-ring pointer-coarse:inset-ring-field-edge pointer-coarse:focus-visible:ring-0 pointer-coarse:focus-visible:inset-ring-2 pointer-coarse:focus-visible:inset-ring-primary pointer-coarse:aria-invalid:inset-ring-destructive';

/**
 * shadcn/ui's Input on the Relay field look. Phones get 16 px in pixels, not the 13 px of the kit: below 16 px iOS
 * Safari zooms the page on focus.
 */
export function Input({ className, type, ...props }: ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(fieldClasses, 'flex h-8 w-full min-w-0 placeholder:text-muted-foreground', touchReach, className)}
      {...props}
    />
  );
}
