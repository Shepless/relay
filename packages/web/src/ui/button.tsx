import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from './cn';

/*
 * `primary` / `outline` / `toolbar` / `ghost` / `danger` are the Relay kit's. `destructive` is the solid red a confirm dialog's
 * final action alone may use; everywhere else a risky action is the outlined `danger`.
 */
const tactile = 'motion-safe:active:not-disabled:scale-[0.985]';

const buttonVariants = cva(
  "touch-target inline-flex cursor-pointer shrink-0 items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap transition-[color,background-color,border-color,transform] select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        primary: `border-transparent bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80 ${tactile}`,
        outline: `border-raised-edge bg-edge text-foreground hover:bg-glass-edge active:bg-raised-edge aria-expanded:bg-glass-edge ${tactile}`,
        toolbar: `rounded-full border-raised-edge bg-edge text-foreground hover:bg-glass-edge aria-expanded:bg-glass-edge ${tactile}`,
        ghost: 'border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground active:bg-foreground/12 aria-expanded:bg-secondary aria-expanded:text-foreground',
        danger: `border-raised-edge bg-transparent text-destructive hover:bg-destructive/10 active:bg-foreground/12 ${tactile}`,
        destructive: `border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/90 active:bg-destructive/80 ${tactile}`,
      },
      // Desktop 28/32px; touch 32/36px. Each touch size repeats `touch-target` (the base carries it too) so it sits beside its height, as the guard test requires.
      size: {
        sm: 'h-7 px-2.5 text-[13px] leading-[18px] touch-target pointer-coarse:h-8',
        md: 'h-8 px-3 text-[13px] leading-[18px] touch-target pointer-coarse:h-9',
        'icon-sm': 'size-7 p-0 touch-target pointer-coarse:size-8',
        'icon-md': 'size-8 p-0',
      },
    },
    defaultVariants: { variant: 'outline', size: 'md' },
  },
);

export function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { readonly asChild?: boolean }) {
  const Comp = asChild ? Slot : 'button';
  return <Comp data-slot="button" className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
