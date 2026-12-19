import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group';
import type { ComponentProps } from 'react';
import { cn } from './cn';
import { segmentItem, segmentTrack, SelectionIndicator } from './segmented';

/** shadcn/ui's ToggleGroup on Radix as Relay's segmented control: a flat pill track with a selected segment. */
export function ToggleGroup({ children, className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Root>) {
  return (
    <ToggleGroupPrimitive.Root data-slot="toggle-group" className={cn(segmentTrack, className)} {...props}>
      {props.type === 'single' && !props.asChild ? <><SelectionIndicator />{children}</> : children}
    </ToggleGroupPrimitive.Root>
  );
}

export function ToggleGroupItem({ className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      className={cn(segmentItem, className)}
      {...props}
    />
  );
}
