import { useCallback, useLayoutEffect, useRef } from 'react';
import { cn } from './cn';
import { pillActive, pillTrack } from './pill';

// Both Tabs and ToggleGroup need the tap area to extend beyond the painted track. Tabs scroll inside it on touch.
export const segmentTrack = cn('relative isolate inline-flex w-fit max-w-full shrink-0 gap-0.5 overflow-x-auto overflow-y-hidden pointer-coarse:overflow-visible p-[3px]', pillTrack);
export const segmentItem = 'relative z-10 inline-flex touch-target cursor-pointer items-center justify-center gap-1.5 rounded-full px-2.5 font-medium whitespace-nowrap text-muted-foreground outline-none transition-[color] hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 [&:is([data-state=on],[data-state=active])]:bg-secondary [&:is([data-state=on],[data-state=active])]:shadow-pill [&:is([data-state=on],[data-state=active])]:ring-1 [&:is([data-state=on],[data-state=active])]:ring-inset [&:is([data-state=on],[data-state=active])]:ring-raised-edge [&:is([data-state=on],[data-state=active])]:peer-[:not([hidden])]/pill:bg-transparent [&:is([data-state=on],[data-state=active])]:peer-[:not([hidden])]/pill:shadow-none [&:is([data-state=on],[data-state=active])]:peer-[:not([hidden])]/pill:ring-0 [&:is([data-state=on],[data-state=active])]:text-foreground [&:is([data-state=on],[data-state=active])_svg]:text-primary';

/** The underline strip: words over a 2px rule under the chosen one, with no track or pill. */
export const lineTrack = 'inline-flex w-fit max-w-full shrink-0 gap-5';
export const lineItem = 'inline-flex h-9 touch-target cursor-pointer items-center justify-center gap-1.5 border-b-2 border-transparent text-xs font-medium whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary data-[state=on]:border-foreground data-[state=on]:font-semibold data-[state=on]:text-foreground';

const GROUP = {
  slim: 'h-7 items-center border-0 p-[2px] inset-ring inset-ring-edge pointer-coarse:h-auto',
  sm: 'h-7', md: 'h-8', touch: 'h-8 border-0 p-[2px] inset-ring inset-ring-edge',
} as const;
// Each item fills the track's content box: touch 32 - 2 * 2 = 28 (board A: track 32, item 28). On touch the slim track is
// sized by its 32px items (36). `segmentItem` already carries `touch-target`; the slim item repeats it so its touch-only
// height sits next to the utility (touch-density.test.ts), and cn keeps one copy.
const ITEM = { slim: 'h-6 text-xs touch-target pointer-coarse:h-8', sm: 'text-xs', md: 'text-[13px]', touch: 'h-7 text-[13px]' } as const;

export function segmentSize(size: keyof typeof GROUP, block = false) {
  return {
    track: cn(GROUP[size], block && 'flex w-full'),
    item: cn(ITEM[size], block && 'flex-1'),
  };
}

export function SelectionIndicator() {
  const ref = useRef<HTMLSpanElement>(null);
  const previous = useRef<{ item: HTMLElement; bounds: string } | null>(null);

  const position = useCallback((resize: boolean) => {
    const pill = ref.current;
    if (!pill) return;
    const item = pill.parentElement?.querySelector<HTMLElement>(':scope > :is([data-state="on"], [data-state="active"])');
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
    group.querySelectorAll(':scope > [data-state]').forEach((item) => resize?.observe(item));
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
      data-slot="segment-indicator"
      className={cn('peer/pill pointer-events-none absolute left-0 rounded-full transition-none motion-safe:data-slide:transition-[transform,width] motion-safe:data-slide:duration-[160ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none', pillActive)}
    />
  );
}
