import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from './cn';

/*
 * `primary` / `outline` / `toolbar` / `ghost` / `danger` are the Relay kit's. `destructive` is the solid red a confirm dialog's
 * final action alone may use; everywhere else a risky action is the outlined `danger`.
 */
const buttonVariants = cva(
  "inline-flex cursor-pointer shrink-0 items-center justify-center gap-1.5 rounded-sm border font-medium whitespace-nowrap transition-colors select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        primary: 'border-transparent bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80',
        outline: 'border-raised-edge bg-secondary text-foreground hover:bg-foreground/12 active:bg-raised-edge aria-expanded:bg-secondary',
        toolbar: 'rounded-full border-raised-edge bg-edge text-foreground hover:bg-white/[0.12] aria-expanded:bg-white/[0.12]',
        ghost: 'border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground active:bg-foreground/12 aria-expanded:bg-secondary aria-expanded:text-foreground',
        danger: 'border-raised-edge bg-transparent text-destructive hover:bg-destructive/10 active:bg-foreground/12',
        destructive: 'border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/90 active:bg-destructive/80',
      },
      // A touch screen grows the dense sizes to the 44px touch target, so no call site has to remember to.
      size: {
        sm: 'h-7 px-2.5 text-[13px] leading-[18px] pointer-coarse:h-11',
        md: 'h-8 px-3 text-[13px] leading-[18px] pointer-coarse:h-11',
        touch: 'h-11 px-4 text-[15px] leading-5',
        'icon-sm': 'size-7 p-0 pointer-coarse:size-11',
        'icon-md': 'size-8 p-0 pointer-coarse:size-11',
        'icon-touch': 'size-11 p-0',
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
