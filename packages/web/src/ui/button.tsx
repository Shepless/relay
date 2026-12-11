import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from './cn';

const FILLED = 'border-transparent bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80';

/*
 * `primary` / `outline` / `ghost` / `danger` and `sm` / `md` / `touch` / `icon-*` are the Relay kit's. `default`,
 * `destructive`, `secondary`, `link` and `default` / `lg` / `icon` are the legacy ones the unmigrated screens still
 * use; they are deleted with those screens (S17). `outline`, `ghost` and `sm` are shared names and take the Relay look.
 */
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap transition-colors select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        primary: FILLED,
        outline: 'border-foreground/15 bg-transparent text-foreground hover:bg-secondary active:bg-foreground/12 aria-expanded:bg-secondary',
        ghost: 'border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground active:bg-foreground/12 aria-expanded:bg-secondary aria-expanded:text-foreground',
        danger: 'border-foreground/15 bg-transparent text-destructive hover:bg-secondary active:bg-foreground/12',
        default: FILLED,
        destructive: 'border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/90 active:bg-destructive/80',
        secondary: 'border-transparent bg-secondary text-secondary-foreground hover:bg-secondary/80',
        link: 'border-transparent text-primary underline-offset-4 hover:underline',
      },
      size: {
        sm: 'h-7 px-2.5 text-[13px] leading-[18px]',
        md: 'h-8 px-3 text-[13px] leading-[18px]',
        touch: 'h-11 px-4 text-[15px] leading-5',
        'icon-sm': 'size-7 p-0',
        'icon-md': 'size-8 p-0',
        'icon-touch': 'size-11 p-0',
        default: 'h-9 px-4 py-2 text-sm has-[>svg]:px-3',
        lg: 'h-10 px-6 text-sm has-[>svg]:px-4',
        icon: 'size-9',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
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
