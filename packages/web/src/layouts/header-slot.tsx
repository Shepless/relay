import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

interface HeaderSlotContext {
  /** The top bar's middle, once `HeaderSlotOutlet` has mounted; null outside `AppShell`. */
  readonly container: HTMLElement | null;
  readonly setContainer: (element: HTMLElement | null) => void;
}

const NO_SLOT: HeaderSlotContext = { container: null, setContainer: () => undefined };
const SlotContext = createContext<HeaderSlotContext>(NO_SLOT);

/** Holds the top bar's middle element so any screen below it can portal its controls there. */
export function HeaderSlotProvider({ children }: { readonly children: ReactNode }) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ container, setContainer }), [container]);
  return <SlotContext.Provider value={value}>{children}</SlotContext.Provider>;
}

/** The top bar's middle: where a `HeaderSlot`'s or a `PageHeader`'s children land. Empty (a spacer) while no screen fills it. */
export function HeaderSlotOutlet({ className }: { readonly className?: string }) {
  const { setContainer } = useContext(SlotContext);
  // the gaps are the top bar's own: tight on a phone, 16px from md up
  return <div ref={setContainer} className={cn('flex h-full min-w-0 flex-1 items-center gap-1.5 md:gap-4', className)} />;
}

/** Where a screen portals its header into: the outlet's element, or null outside `AppShell` (a unit test, a standalone page). */
export function useHeaderSlot(): HTMLElement | null {
  return useContext(SlotContext).container;
}

interface HeaderSlotProps {
  /** The screen's header controls, shown in the top bar on a desktop. */
  readonly children: ReactNode;
  /** What shows in the page instead on a phone, or when there is no `AppShell` above. */
  readonly fallback: ReactNode;
}

/** Puts a screen's header controls in the desktop top bar, or its `fallback` in the page below `md` and outside `AppShell`. */
export function HeaderSlot({ children, fallback }: HeaderSlotProps) {
  const container = useHeaderSlot();
  const phone = useMediaQuery(BELOW_MD);
  return container !== null && !phone ? createPortal(children, container) : fallback;
}
