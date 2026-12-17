import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group';
import { type ComponentProps, useCallback, useLayoutEffect, useRef } from 'react';
import { cn } from './cn';

function SelectionIndicator() {
  const ref = useRef<HTMLSpanElement>(null);
  const previous = useRef<{ item: HTMLElement; bounds: string } | null>(null);

  const position = useCallback((resize: boolean) => {
    const pill = ref.current;
    if (!pill) return;
    const item = pill.parentElement?.querySelector<HTMLElement>('[data-slot="toggle-group-item"][data-state="on"]');
    const width = item?.offsetWidth;
    if (!item || !width) {
      previous.current = null;
      pill.hidden = true;
      return;
    }

    const { offsetLeft: left, offsetTop: top, offsetHeight: height } = item;
    const bounds = `${left},${top},${width},${height}`;
    // An unchanged render (or the observer's initial delivery) must not interrupt a glide.
    const last = previous.current;
    if (last?.item === item && last.bounds === bounds) return;
    pill.toggleAttribute('data-slide', !resize && last !== null && last.item !== item);
    pill.style.transform = `translate3d(${left}px, 0px, 0px)`;
    pill.style.width = `${width}px`;
    pill.style.top = `${top}px`;
    pill.style.height = `${height}px`;
    pill.hidden = false;
    previous.current = { item, bounds };
  }, []);

  useLayoutEffect(() => position(false));
  useLayoutEffect(() => {
    const group = ref.current?.parentElement;
    if (!group) return;
    // Radix can update uncontrolled items without rendering this sibling.
    const selection = new MutationObserver(() => position(false));
    selection.observe(group, { subtree: true, attributes: true, attributeFilter: ['data-state'] });
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => position(true));
    resize?.observe(group);
    group.querySelectorAll('[data-slot="toggle-group-item"]').forEach((item) => resize?.observe(item));
    return () => {
      selection.disconnect();
      resize?.disconnect();
    };
  }, [position]);

  return (
    <span
      ref={ref}
      hidden
      aria-hidden="true"
      data-slot="toggle-group-indicator"
      className="peer/pill pointer-events-none absolute left-0 rounded-full bg-selected transition-none motion-safe:data-slide:transition-[transform,width] motion-safe:data-slide:duration-[160ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
    />
  );
}

/** shadcn/ui's ToggleGroup on Radix as Relay's segmented control: a flat pill track with a selected segment. */
export function ToggleGroup({ children, className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Root>) {
  return (
    <ToggleGroupPrimitive.Root data-slot="toggle-group" className={cn('relative isolate inline-flex w-fit max-w-full shrink-0 gap-0.5 rounded-full border border-edge bg-track pointer-coarse:min-h-13 overflow-x-auto p-[3px]', className)} {...props}>
      {props.type === 'single' && !props.asChild ? <><SelectionIndicator />{children}</> : children}
    </ToggleGroupPrimitive.Root>
  );
}

export function ToggleGroupItem({ className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      className={cn(
        'relative z-10 inline-flex cursor-pointer pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center justify-center gap-1.5 rounded-full px-2.5 font-medium whitespace-nowrap text-muted-foreground outline-none transition-[color] hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 data-[state=on]:bg-selected data-[state=on]:peer-[:not([hidden])]/pill:bg-transparent data-[state=on]:text-foreground',
        className,
      )}
      {...props}
    />
  );
}
