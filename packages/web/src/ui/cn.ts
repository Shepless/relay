import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/** The named container widths of tokens.css's `@theme` (`w-rail-nav`, `max-w-sheet-lg`, …), so they override a width set before them. */
const twMerge = extendTailwindMerge({ extend: { theme: { container: ['rail-nav', 'rail-list', 'sheet-lg'] } } });

/** Joins class names, later Tailwind utilities overriding earlier ones (shadcn/ui's `cn`). */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
