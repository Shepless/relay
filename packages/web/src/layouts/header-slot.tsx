import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { cn } from '../ui/cn';

interface MobileBackAction {
  readonly label: string;
  readonly onBack: () => void;
}

interface HeaderSlotContext {
  /** The top bar's middle, once `HeaderSlotOutlet` has mounted; null outside `AppShell`. */
  readonly container: HTMLElement | null;
  readonly setContainer: (element: HTMLElement | null) => void;
  /** The full-height right column beside the top bar and page, once `RightRailSlotOutlet` has mounted. */
  readonly rightRail: HTMLElement | null;
  readonly setRightRail: (element: HTMLElement | null) => void;
  /** The phone top bar's back action while drilled in; null on top-level screens or outside `AppShell`. */
  readonly mobileBack: MobileBackAction | null;
  readonly setMobileBack: Dispatch<SetStateAction<MobileBackAction | null>>;
}

const NO_SLOT: HeaderSlotContext = {
  container: null,
  setContainer: () => undefined,
  rightRail: null,
  setRightRail: () => undefined,
  mobileBack: null,
  setMobileBack: () => undefined,
};
const SlotContext = createContext<HeaderSlotContext>(NO_SLOT);

/** Holds the top bar's middle element and mobile back action so any screen below it can fill them. */
export function HeaderSlotProvider({ children }: { readonly children: ReactNode }) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [rightRail, setRightRail] = useState<HTMLElement | null>(null);
  const [mobileBack, setMobileBack] = useState<MobileBackAction | null>(null);
  const value = useMemo(() => ({ container, setContainer, rightRail, setRightRail, mobileBack, setMobileBack }), [container, rightRail, mobileBack]);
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

/** The active mobile back action registered by the open drilled page or pushed detail pane, if any. */
export function useMobileBackAction(): MobileBackAction | null {
  return useContext(SlotContext).mobileBack;
}

/**
 * Registers a mobile back action in `AppShell`'s top bar while `back` is non-null.
 * `onBack` lives in a ref so inline closures never re-register or re-render the shell.
 */
export function useMobileBack(back: MobileBackAction | null): void {
  const { setMobileBack } = useContext(SlotContext);
  const onBackRef = useRef(back?.onBack);
  useLayoutEffect(() => {
    onBackRef.current = back?.onBack;
  });
  const active = back !== null;
  const label = back?.label ?? null;
  useLayoutEffect(() => {
    if (!active || label === null) return;
    const entry: MobileBackAction = { label, onBack: () => onBackRef.current?.() };
    setMobileBack(entry);
    return () => setMobileBack((current) => (current === entry ? null : current));
  }, [active, label, setMobileBack]);
}

/** A full-height column after the top bar and page: a screen's right rail portals here so it spans the viewport. Zero width while empty. */
export function RightRailSlotOutlet() {
  const { setRightRail } = useContext(SlotContext);
  return <div ref={setRightRail} className="flex min-h-0 shrink-0 has-[[data-pane-expanded]]:min-w-0 has-[[data-pane-expanded]]:flex-1" />;
}

/** Where a right rail portals into: the outlet's element, or null outside `AppShell` (the rail then renders inline). */
export function useRightRailSlot(): HTMLElement | null {
  return useContext(SlotContext).rightRail;
}
