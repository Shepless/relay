import * as TabsPrimitive from '@radix-ui/react-tabs';
import type { ComponentProps } from 'react';
import { cn } from './cn';
import { segmentItem, segmentTrack, SelectionIndicator } from './segmented';

/** shadcn/ui's Tabs on Radix as Relay's segmented tabs; the root adds no box of its own, so the list and panels lay out in the caller's. */
export function Tabs({ className, ...props }: ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root data-slot="tabs" className={cn('contents', className)} {...props} />;
}

export function TabsList({ children, className, ...props }: ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List data-slot="tabs-list" className={cn(segmentTrack, className)} {...props}>
      {props.asChild ? children : (
        // The smallest tab is 20px tall. Give its scroller 12px above and below without growing the painted track.
        <div className="contents pointer-coarse:flex relative flex-auto self-stretch gap-[inherit] overflow-x-auto overflow-y-hidden scrollbar-none -my-3 py-3">
          <SelectionIndicator />
          {children}
        </div>
      )}
    </TabsPrimitive.List>
  );
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return <TabsPrimitive.Trigger data-slot="tabs-trigger" className={cn(segmentItem, className)} {...props} />;
}

export function TabsContent({ className, ...props }: ComponentProps<typeof TabsPrimitive.Content>) {
  return <TabsPrimitive.Content data-slot="tabs-content" className={cn('outline-none', className)} {...props} />;
}
