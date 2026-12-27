import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group';
import type { ComponentProps } from 'react';
import { cn } from './cn';
import { lineItem, lineTrack, segmentItem, segmentTrack, SelectionIndicator } from './segmented';

interface Variant {
  /** `line`: an underline strip instead of the pill track. */
  readonly variant?: 'pill' | 'line' | undefined;
}

/** shadcn/ui's ToggleGroup on Radix as Relay's segmented control: a flat pill track with a selected segment. */
export function ToggleGroup({ variant = 'pill', children, className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Root> & Variant) {
  return (
    <ToggleGroupPrimitive.Root data-slot="toggle-group" data-variant={variant} className={cn(variant === 'line' ? lineTrack : segmentTrack, className)} {...props}>
      {variant === 'pill' && props.type === 'single' && !props.asChild ? <><SelectionIndicator />{children}</> : children}
    </ToggleGroupPrimitive.Root>
  );
}

export function ToggleGroupItem({ variant = 'pill', className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Item> & Variant) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      className={cn(variant === 'line' ? lineItem : segmentItem, className)}
      {...props}
    />
  );
}
