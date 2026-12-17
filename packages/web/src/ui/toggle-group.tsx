import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group';
import type { ComponentProps } from 'react';
import { cn } from './cn';

/** shadcn/ui's ToggleGroup on Radix as Relay's segmented control: a quiet borderless track with a raised pressed item. */
export function ToggleGroup({ className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Root>) {
  return <ToggleGroupPrimitive.Root data-slot="toggle-group" className={cn('inline-flex w-fit max-w-full shrink-0 gap-0.5 rounded-md bg-background/70 ring-1 ring-hairline pointer-coarse:min-h-12 overflow-x-auto p-0.5', className)} {...props} />;
}

export function ToggleGroupItem({ className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      className={cn(
        'inline-flex cursor-pointer pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center justify-center gap-1.5 rounded-sm px-2.5 font-medium whitespace-nowrap text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 data-[state=on]:bg-secondary data-[state=on]:inset-ring data-[state=on]:inset-ring-raised-edge data-[state=on]:text-foreground',
        className,
      )}
      {...props}
    />
  );
}
