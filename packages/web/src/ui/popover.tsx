import * as PopoverPrimitive from '@radix-ui/react-popover';
import { useEffect, useRef, useState, type ComponentProps, type PointerEvent, type MouseEvent } from 'react';
import { cn } from './cn';

// Keep the base fill opaque on browsers without backdrop filtering.
const glass = 'bg-popover text-popover-foreground supports-[backdrop-filter]:bg-popover/90 backdrop-blur-md';
export const floatingSurface = cn(glass, 'border-raised-edge shadow-lg');
export const menuSurface = cn(glass, 'rounded-lg border border-glass-edge shadow-glass');

/** How long a mouse rests on (or leaves) a hover popover before it opens (or closes). */
const HOVER_DELAY_MS = 150;

export function Popover(props: ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

export function PopoverTrigger(props: ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

/** What the popover is placed against when its trigger is not the element it hangs from (a text box's `@` picker). */
export function PopoverAnchor(props: ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />;
}

type PopoverContentProps = ComponentProps<typeof PopoverPrimitive.Content> & {
  readonly variant?: 'default' | 'menu';
};

export function PopoverContent({ className, variant = 'default', align = variant === 'menu' ? 'start' : 'center', sideOffset = 4, ...props }: PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          menuSurface,
          'overlay-motion z-50 w-fit max-w-[calc(100vw-1.5rem)] px-3 py-2 text-xs outline-hidden animate-in fade-in-0 zoom-in-95',
          variant === 'menu' && 'w-64 max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-1.5 text-[13px]',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

/**
 * A popover that opens while a mouse rests on its trigger or content (after a short delay) and pins open on a click or
 * tap until clicked again, Escape or a click elsewhere. Spread `root` on `Popover`, `trigger` on `PopoverTrigger` and
 * `content` on `PopoverContent`. Only a pinned popover takes focus, so hovering never steals it from the composer.
 */
export function useHoverPopover() {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // whether the closing popover was pinned: Radix re-renders the content once with `pinned` already false before it
  // unmounts, so the state alone would lose the trigger's focus after an Escape
  const wasPinned = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);
  const hoverTo = (next: boolean) => (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return; // a touch is a tap: the click pins it
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setHovered(next), HOVER_DELAY_MS);
  };
  const hover = { onPointerEnter: hoverTo(true), onPointerLeave: hoverTo(false) };
  return {
    root: {
      open: hovered || pinned,
      onOpenChange: (open: boolean) => {
        if (open) return;
        clearTimeout(timer.current);
        setHovered(false);
        setPinned(false);
      },
    },
    trigger: {
      ...hover,
      onClick: (event: MouseEvent) => {
        event.preventDefault(); // the pin decides, not Radix's own toggle
        clearTimeout(timer.current);
        setHovered(false);
        wasPinned.current = !pinned;
        setPinned(!pinned);
      },
    },
    content: {
      ...hover,
      onOpenAutoFocus: (event: Event) => !pinned && event.preventDefault(),
      onCloseAutoFocus: (event: Event) => {
        if (!wasPinned.current) event.preventDefault(); // a hover leaves focus where it was
        wasPinned.current = false;
      },
    },
  };
}
