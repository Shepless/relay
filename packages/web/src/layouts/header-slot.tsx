import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';

interface HeaderSlotContext {
  /** The top bar's middle, once `HeaderSlotOutlet` has mounted; null outside `AppShell`. */
  readonly container: HTMLElement | null;
  readonly setContainer: (element: HTMLElement | null) => void;
  /** The full-height right column beside the top bar and page, once `RightRailSlotOutlet` has mounted. */
  readonly rightRail: HTMLElement | null;
  readonly setRightRail: (element: HTMLElement | null) => void;
}

const NO_SLOT: HeaderSlotContext = { container: null, setContainer: () => undefined, rightRail: null, setRightRail: () => undefined };
const SlotContext = createContext<HeaderSlotContext>(NO_SLOT);

/** Holds the top bar's middle element so any screen below it can portal its controls there. */
export function HeaderSlotProvider({ children }: { readonly children: ReactNode }) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [rightRail, setRightRail] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ container, setContainer, rightRail, setRightRail }), [container, rightRail]);
  return <SlotContext.Provider value={value}>{children}</SlotContext.Provider>;
}

/** The top bar's middle: where a `PageHeader`'s children land. Empty (a spacer) while no screen fills it. */
export function HeaderSlotOutlet({ className }: { readonly className?: string }) {
  const { setContainer } = useContext(SlotContext);
  // the gaps are the top bar's own: tight on a phone, 16px from md up
  return <div ref={setContainer} className={cn('flex h-full min-w-0 flex-1 items-center gap-1.5 md:gap-4', className)} />;
}

/** Where a screen portals its header into: the outlet's element, or null outside `AppShell` (a unit test, a standalone page). */
export function useHeaderSlot(): HTMLElement | null {
  return useContext(SlotContext).container;
}

/** A full-height column after the top bar and page: a screen's right rail portals here so it spans the viewport. Zero width while empty. */
export function RightRailSlotOutlet() {
  const { setRightRail } = useContext(SlotContext);
  return <div ref={setRightRail} className="flex min-h-0 shrink-0" />;
}

/** Where a right rail portals into: the outlet's element, or null outside `AppShell` (the rail then renders inline). */
export function useRightRailSlot(): HTMLElement | null {
  return useContext(SlotContext).rightRail;
}
