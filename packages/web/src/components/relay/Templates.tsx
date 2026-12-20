import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { useHeaderSlot, useMobileBack } from '../../layouts/header-slot';
import { useDrillDirection, useDrillTargetKey } from '../../layouts/nav';
import { cn } from '../../ui/cn';
import { Sheet as UiSheet, SheetClose, SheetContent, SheetTitle } from '../../ui/sheet';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from './Button';
import { DrillBar } from './Mobile';
import { pressable } from './Panel';

interface AppShellProps {
  readonly topBar: ReactNode;
  /** NavRail on desktop. */
  readonly nav?: ReactNode;
  /** A full-height column after the top bar and page (the right-rail outlet). */
  readonly aside?: ReactNode;
  /** Exactly one template. */
  readonly children: ReactNode;
  readonly className?: string;
}

export function AppShell({ topBar, nav, aside, children, className }: AppShellProps) {
  return (
    <div className={cn('relative flex min-h-0 overflow-hidden bg-background text-foreground', className)}>
      {nav}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col has-[>header_.top-fade-header]:relative has-[>header_.top-fade-header]:[--header-height:--spacing(13)] has-[>header_.top-fade-header]:max-md:[--header-height:calc(--spacing(11)+env(safe-area-inset-top))]">
        {topBar}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</main>
      </div>
      {aside}
    </div>
  );
}

interface PageProps {
  /** default 1024 for dashboards and grids; narrow 768 for forms and reading. */
  readonly width?: 'default' | 'narrow';
  /** 6 between unrelated panels (default); 4 inside Settings. */
  readonly gap?: 4 | 6;
  /** Optional Toolbar above the scroll area. */
  readonly toolbar?: ReactNode;
  readonly children: ReactNode;
}

/**
 * One scrolling column that starts at the same left edge as a MasterDetail detail pane. It is not centred, except
 * that a page EmptyState fills the whole area (alone, or alone inside one full-page wrapper such as a drop target) or
 * centres its column (beside companion content). shrink-0 keeps a tall page at its content height instead of letting
 * min-h-full squeeze it to one viewport.
 */
export function Page({ width = 'default', gap = 6, toolbar, children }: PageProps) {
  return (
    <>
      {toolbar}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 md:p-6">
        <div className={cn('flex min-h-full w-full shrink-0 flex-col has-[[data-empty-state=page]]:mx-auto has-[>[data-empty-state=page]:only-child]:max-w-none has-[>:only-child>[data-empty-state=page]:only-child]:max-w-none', width === 'narrow' ? 'max-w-3xl' : 'max-w-5xl', gap === 4 ? 'gap-4' : 'gap-4 md:gap-6')}>{children}</div>
      </div>
    </>
  );
}

// A caller can wrap the rail in its own component. Only master lists get option semantics.
const MasterList = createContext<{
  header: ReactNode;
  phone: boolean;
  push: () => void;
  listboxRef: RefObject<HTMLDivElement | null>;
} | null>(null);

const OPTION = '[role="option"]';

function entryOption(listbox: HTMLDivElement) {
  return listbox.querySelector<HTMLElement>(`${OPTION}[aria-selected="true"]`) ?? listbox.querySelector<HTMLElement>(OPTION);
}

function watchTabStop(listbox: HTMLDivElement) {
  const update = () => {
    const next = entryOption(listbox);
    const previous = listbox.querySelector<HTMLElement>(`${OPTION}[tabindex="0"]`);
    if (previous === next) return;
    if (previous) previous.tabIndex = -1;
    if (next) next.tabIndex = 0;
  };
  update();
  // Options can change inside caller-owned components without a Rail render.
  const observer = new MutationObserver(update);
  observer.observe(listbox, { childList: true, subtree: true, attributeFilter: ['aria-selected'] });
  return () => observer.disconnect();
}

function moveOption(event: KeyboardEvent<HTMLDivElement>) {
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  const row = event.target;
  if (!step || !(row instanceof HTMLElement) || row.role !== 'option') return;
  event.preventDefault();
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(OPTION));
  const next = options[options.indexOf(row) + step];
  next?.focus();
}

interface RailProps {
  /** Overline label. */
  readonly label?: string;
  readonly count?: number;
  /** One icon action at most. */
  readonly action?: ReactNode;
  /** Replaces the label row, e.g. Tabs for LeadRail. */
  readonly header?: ReactNode;
  readonly width?: 'list' | 'lead';
  readonly resize?: { width: number; handle: ReactNode };
  readonly side?: 'left' | 'right';
  /** The header row is the top bar's 52px, for a rail that sits beside it at full height. */
  readonly topBarAligned?: boolean;
  /** Names the landmark when `header` replaces the label; defaults to `label`. */
  readonly 'aria-label'?: string;
  readonly children: ReactNode;
}

/** Master lists retain their 280px column when Lead opts into the wider inspector. */
export function Rail(props: RailProps) {
  const { resize, label, width, side, 'aria-label': ariaLabel, children } = props;
  const { phone, listboxRef } = useContext(MasterList) ?? {};
  useLayoutEffect(() => {
    if (listboxRef?.current) return watchTabStop(listboxRef.current);
  }, [listboxRef]);
  const name = ariaLabel ?? label;
  const listbox = listboxRef && {
    role: 'listbox',
    'aria-label': name,
    onKeyDown: moveOption,
  };
  return (
    <aside aria-label={name} style={resize && { width: resize.width }} className={cn(resize && 'relative', 'flex min-h-0 shrink-0 flex-col border-hairline', phone ? 'w-full' : width === 'lead' ? 'w-rail-lead' : 'w-rail-list', !phone && (side === 'right' ? 'border-l' : 'border-r'))}>
      <RailHead {...props} />
      <div ref={listboxRef} {...listbox} className={cn('chat-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2', listboxRef && 'overflow-x-hidden')}>{children}</div>
      {resize?.handle}
    </aside>
  );
}

function RailHead({ label, count, action, header, topBarAligned }: RailProps) {
  const list = useContext(MasterList);
  if (list?.header != null) {
    return <div className="flex min-h-11 shrink-0 flex-col justify-center gap-2 px-4 py-1 md:py-3">{list.header}</div>;
  }
  return (
    <div className={cn('flex shrink-0 items-center gap-2', topBarAligned ? 'h-13 [&>[data-slot=toggle-group]]:h-full [&>[data-slot=toggle-group]]:rounded-none' : 'h-11 px-4', !list && !topBarAligned && 'border-b border-border')}>
      {header ?? (
        <>
          <span className="relay-overline text-muted-foreground">{label}</span>
          {count != null ? <span className="text-xs font-medium tabular-nums text-muted-foreground">{count}</span> : null}
          <span className="flex-1" />
          {action}
        </>
      )}
    </div>
  );
}

/** An overline that groups items inside a Rail: "Needs you · 2". */
export function RailLabel({ children }: { readonly children: ReactNode }) {
  return <div className="relay-overline px-2 pt-3 pb-1 text-muted-foreground first:pt-1">{children}</div>;
}

interface RailItemProps {
  readonly selected?: boolean;
  readonly onClick?: () => void;
  readonly children: ReactNode;
}

export function RailItem({ selected, onClick, children }: RailItemProps) {
  const list = useContext(MasterList);
  const activate = () => {
    onClick?.();
    if (list?.phone) list.push();
  };
  const props = list
    ? { ...pressable(onClick && activate), role: 'option', 'aria-selected': !!selected, tabIndex: -1 }
    : { ...pressable(onClick), 'aria-current': selected || undefined };
  return (
    <div {...props} className={cn('flex min-w-0 items-start gap-2.5 rounded-md p-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary', onClick && 'cursor-pointer', list?.phone && 'min-h-11 shrink-0', selected ? 'bg-sidebar-accent' : 'hover:bg-secondary')}>
      {children}
    </div>
  );
}

function DetailBack({ label, onBack }: { readonly label: string; readonly onBack: () => void }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      icon="arrow-left"
      aria-label={`Back to ${label}`}
      onClick={onBack}
      className="-ml-2 w-fit max-w-full justify-start text-muted-foreground hover:text-foreground"
    >
      <span className="truncate">{label}</span>
    </Button>
  );
}

interface DetailHeaderProps {
  readonly back?: { readonly label: string; readonly onBack: () => void } | undefined;
  readonly breadcrumb?: ReactNode;
  readonly title: ReactNode;
  readonly badges?: ReactNode;
  readonly actions?: ReactNode;
  readonly className?: string | undefined;
}

/** Shared object header for desktop detail panes and pushed mobile drill pages. Actions show on desktop only. */
export function DetailHeader({ back, breadcrumb, title, badges, actions, className }: DetailHeaderProps) {
  return (
    <header data-slot="detail-header" className={cn('flex shrink-0 flex-col gap-2 px-4 pt-3 pb-2.5 md:px-6 md:pt-4', className)}>
      {back ? <DetailBack label={back.label} onBack={back.onBack} /> : null}
      <div className="flex min-w-0 flex-col gap-1">
        {breadcrumb != null ? <span className="text-xs tabular-nums text-muted-foreground">{breadcrumb}</span> : null}
        <div className="flex min-w-0 flex-wrap items-start gap-2">
          <h2 className="title m-0 min-w-0 flex-1 wrap-anywhere">{title}</h2>
          {actions != null ? <div className="hidden shrink-0 items-center gap-2 md:flex">{actions}</div> : null}
        </div>
      </div>
      {badges != null ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs tabular-nums text-muted-foreground">{badges}</div> : null}
    </header>
  );
}

interface MasterDetailProps {
  /** URL-backed pages own the push via their option links, including browser Back and Forward. */
  readonly phoneDetail?: { readonly open: boolean; readonly backLabel: string; readonly onBack: () => void };
  /**
   * Desktop inline drill: a self-contained pane (its own `DetailHeader` with `back`, navigation and scrolling body) that
   * replaces the detail pane while the Rail stays mounted. Key it by the drilled item so only this pane remounts.
   */
  readonly drill?: ReactNode;
  /** A Rail. */
  readonly rail: ReactNode;
  /** Replaces the default label row above the scrolling options. */
  readonly railHeader?: ReactNode;
  readonly listBar?: ReactNode;
  /** Code, title, status badge, then the item's ButtonGroup; optional description below. */
  readonly detailHeader?: ReactNode;
  /** Optional Toolbar or banner spanning both panes. */
  readonly toolbar?: ReactNode;
  readonly children: ReactNode;
}

type DrillDir = 'push' | 'pop' | null;

interface DrillMotionState {
  readonly phone: boolean;
  readonly pushed: boolean;
  readonly drilled: boolean;
  readonly urlDir: DrillDir;
  readonly paneDir: DrillDir;
  readonly railDir: DrillDir;
}

function nextDrillMotion(prev: DrillMotionState, phone: boolean, pushed: boolean, drilled: boolean, urlDir: DrillDir): { readonly paneDir: DrillDir; readonly railDir: DrillDir } {
  if (prev.phone === phone) {
    if (drilled !== prev.drilled) return { paneDir: drilled ? 'push' : 'pop', railDir: null };
    if (pushed !== prev.pushed) return pushed ? { paneDir: 'push', railDir: null } : { paneDir: null, railDir: 'pop' };
  }
  const showPane = !phone || pushed;
  return {
    paneDir: showPane ? urlDir : null,
    railDir: !showPane && urlDir === 'pop' ? 'pop' : null,
  };
}

function useMasterDetailMotion(phone: boolean, pushed: boolean, drilled: boolean): { readonly paneDir: DrillDir; readonly railDir: DrillDir } {
  const urlDir = useDrillDirection();
  const [prev, setPrev] = useState<DrillMotionState>({ phone, pushed, drilled, urlDir, paneDir: null, railDir: null });
  if (prev.phone !== phone || prev.pushed !== pushed || prev.drilled !== drilled || prev.urlDir !== urlDir) {
    const next = nextDrillMotion(prev, phone, pushed, drilled, urlDir);
    setPrev({ phone, pushed, drilled, urlDir, ...next });
    return next;
  }
  return { paneDir: prev.paneDir, railDir: prev.railDir };
}

interface MasterDetailPaneProps {
  readonly drill: ReactNode;
  readonly paneDir: DrillDir;
  readonly pushed: boolean;
  readonly showInlineDrillBar: boolean;
  readonly detail: { readonly backLabel: string; readonly onBack: () => void };
  readonly detailHeader: ReactNode;
  readonly listBar: ReactNode;
  readonly children: ReactNode;
}

function MasterDetailPane({ drill, paneDir, pushed, showInlineDrillBar, detail, detailHeader, listBar, children }: MasterDetailPaneProps) {
  const drillKey = useDrillTargetKey();
  const dirAttr = paneDir ?? undefined;
  const motion = cn('flex min-h-0 min-w-0 flex-1 flex-col', paneDir && 'motion-drill');
  if (drill != null) return <section key={`drill:${drillKey}`} data-dir={dirAttr} className={motion}>{drill}</section>;
  return (
    <section key={`parent:${drillKey}`} data-dir={dirAttr} className={motion}>
      {pushed && showInlineDrillBar && <DrillBar autoFocus backLabel={detail.backLabel} onBack={detail.onBack} />}
      {detailHeader != null && <div className="flex shrink-0 flex-col gap-2.5 px-4 py-3 md:px-6 md:py-4">{detailHeader}</div>}
      {listBar != null && <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 pb-1 text-sm text-muted-foreground tabular-nums md:px-6">{listBar}</div>}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-4 py-4 md:px-6">{children}</div>
    </section>
  );
}

export function MasterDetail({ phoneDetail, drill, rail, railHeader, detailHeader, listBar, toolbar, children }: MasterDetailProps) {
  const phone = useMediaQuery(BELOW_MD);
  const slot = useHeaderSlot();
  const [opened, setOpened] = useState(false);
  const listboxRef = useRef<HTMLDivElement>(null);
  const detail = phoneDetail ?? { open: opened, backLabel: 'List', onBack: () => setOpened(false) };
  const pushed = phone && detail.open;
  const { paneDir, railDir } = useMasterDetailMotion(phone, pushed, !phone && drill != null);
  useMobileBack(pushed ? { label: detail.backLabel, onBack: detail.onBack } : null);
  const wasPushed = useRef(false);
  useLayoutEffect(() => {
    if (wasPushed.current && !pushed && listboxRef.current) entryOption(listboxRef.current)?.focus();
    wasPushed.current = pushed;
  }, [pushed]);
  function push() {
    if (!phoneDetail) setOpened(true);
  }
  return (
    <>
      {toolbar}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden wrap-anywhere">
        <div hidden={pushed} data-dir={railDir ?? undefined} className={cn(!pushed && 'flex', phone && 'w-full', railDir && 'motion-drill')}>
          <MasterList.Provider value={{ header: railHeader, phone, push, listboxRef }}>
            {rail}
          </MasterList.Provider>
        </div>
        {(!phone || pushed) && (
          <MasterDetailPane
            drill={phone ? undefined : drill}
            paneDir={paneDir}
            pushed={pushed}
            showInlineDrillBar={slot === null}
            detail={detail}
            detailHeader={detailHeader}
            listBar={listBar}
          >
            {children}
          </MasterDetailPane>
        )}
      </div>
    </>
  );
}

interface WorkspaceSplitProps {
  /** The feed; capped at 768 and centred. */
  readonly children: ReactNode;
  /** Pinned under the feed (the composer). */
  readonly footer?: ReactNode;
  /** A Rail side="right", docked at xl; a Sheet below. */
  readonly inspector?: ReactNode;
  /** The children scroll themselves (a virtualized feed with a pinned search bar): they fill the pane, uncapped, with no scroller or padding here. */
  readonly selfScrolling?: boolean;
}

/** A feed that sits at the bottom while it is short and scrolls from its top once it is tall. */
export function WorkspaceSplit({ children, footer, inspector, selfScrolling }: WorkspaceSplitProps) {
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selfScrolling ? (
          <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        ) : (
          /* `mt-auto` on the feed, not `justify-end` on the scroller: a justified overflow clips its start above the scroll top */
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 md:p-6">
            <div className="mx-auto mt-auto flex w-full max-w-3xl flex-col gap-4">{children}</div>
          </div>
        )}
        {footer ? (
          <div className="relative z-10 shrink-0 bg-background px-4 pb-3 pt-3 md:px-6">
            <div className="mx-auto max-w-3xl">{footer}</div>
          </div>
        ) : null}
      </div>
      {inspector}
    </div>
  );
}

interface CanvasPageProps {
  readonly toolbar?: ReactNode;
  /** Optional tool Rail on the left (the Workflows palette). */
  readonly rail?: ReactNode;
  /** The canvas; it owns its own scrolling or panning. */
  readonly children: ReactNode;
}

export function CanvasPage({ toolbar, rail, children }: CanvasPageProps) {
  return (
    <div className="flex min-h-0 flex-1">
      {rail}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {toolbar}
        <div className="relative min-h-0 flex-1 overflow-hidden">{children}</div>
      </div>
    </div>
  );
}

interface SheetProps {
  readonly open: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onEscapeKeyDown?: ComponentProps<typeof SheetContent>['onEscapeKeyDown'];
  /** picker: choose one of a few siblings. form: short form with a sticky footer. inspector: one object, tall. */
  readonly kind: 'picker' | 'form' | 'inspector';
  /** right on desktop (448, or 680 for an inspector); a bottom sheet below md whatever this says. */
  readonly side?: 'right' | 'bottom';
  readonly title: ReactNode;
  /** Allow long inspector subjects to wrap beside the close control. */
  readonly wrapTitle?: boolean;
  /** Muted caption above the title: "M65 › 03". */
  readonly breadcrumb?: ReactNode;
  /** A row under the title. */
  readonly badges?: ReactNode;
  /** Desktop: the object's ButtonGroup in the title row. */
  readonly actions?: ReactNode;
  /** Fixed under the header: a StepTrack, then Tabs variant="row". */
  readonly below?: ReactNode;
  /** Sticky footer: mobile actions, or Cancel and confirm for a form. */
  readonly footer?: ReactNode;
  readonly className?: string;
  /** Runs as the sheet closes; `preventDefault` leaves focus where an action put it instead of returning it to what opened the sheet. */
  readonly onCloseAutoFocus?: ComponentProps<typeof SheetContent>['onCloseAutoFocus'];
  readonly children: ReactNode;
}

const DISMISS_DISTANCE_PX = 84;
const FLICK_MIN_DISTANCE_PX = 24;
const FLICK_VELOCITY_PX_PER_MS = 0.55;
const SNAP_BACK_CLEAR_MS = 220;
const INTERACTIVE_DRAG_IGNORE = 'button, a, input, textarea, select, [role="button"]';

interface SheetDrag {
  readonly pointerId: number;
  readonly startY: number;
  readonly startTime: number;
}

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INTERACTIVE_DRAG_IGNORE) !== null;
}

function clearSheetMotion(el: HTMLDivElement | null) {
  if (!el) return;
  el.style.transform = '';
  el.style.transition = '';
}

function capturePointer(target: HTMLElement, pointerId: number) {
  try {
    target.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic pointers in tests or cancelled touches have no active pointer capture handle.
  }
}

function releasePointer(target: HTMLElement, pointerId: number) {
  try {
    if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
  } catch {
    // Browser may already have released capture before pointerup/pointercancel.
  }
}

function shouldDismissSheet(dy: number, elapsedMs: number): boolean {
  return dy >= DISMISS_DISTANCE_PX || (dy >= FLICK_MIN_DISTANCE_PX && dy / Math.max(1, elapsedMs) >= FLICK_VELOCITY_PX_PER_MS);
}

function useBottomSheetSwipe(bottom: boolean, onOpenChange: ((open: boolean) => void) | undefined) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<SheetDrag | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const clearReset = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  // React nulls refs before useEffect cleanup on unmount, so clear inline styles as the node detaches.
  const setContentRef = useCallback((el: HTMLDivElement | null) => {
    if (el === null && contentRef.current !== null) clearSheetMotion(contentRef.current);
    contentRef.current = el;
  }, []);

  useEffect(() => {
    if (!bottom) {
      dragRef.current = null;
      clearReset();
      clearSheetMotion(contentRef.current);
    }
    return () => {
      dragRef.current = null;
      clearReset();
      clearSheetMotion(contentRef.current);
    };
  }, [bottom, clearReset]);

  const snapBack = useCallback((el: HTMLDivElement) => {
    clearReset();
    el.style.transition = 'transform var(--overlay-open) var(--ease-drawer-open)';
    el.style.transform = 'translate3d(0, 0, 0)';
    const finish = () => {
      clearReset();
      clearSheetMotion(el);
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === el && event.propertyName === 'transform') finish();
    };
    const timer = window.setTimeout(finish, SNAP_BACK_CLEAR_MS);
    el.addEventListener('transitionend', onEnd);
    cleanupRef.current = () => {
      window.clearTimeout(timer);
      el.removeEventListener('transitionend', onEnd);
    };
  }, [clearReset]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!bottom || dragRef.current !== null || event.button > 0 || isInteractiveDragTarget(event.target)) return;
    clearReset();
    dragRef.current = { pointerId: event.pointerId, startY: event.clientY, startTime: performance.now() };
    capturePointer(event.currentTarget, event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    const el = contentRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !el) return;
    const dy = Math.max(0, event.clientY - drag.startY);
    el.style.transition = 'none';
    el.style.transform = `translate3d(0, ${dy}px, 0)`;
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    releasePointer(event.currentTarget, event.pointerId);
    const el = contentRef.current;
    const dy = Math.max(0, (cancelled ? drag.startY : event.clientY) - drag.startY);
    if (!cancelled && shouldDismissSheet(dy, performance.now() - drag.startTime)) {
      clearReset();
      clearSheetMotion(el);
      onOpenChange?.(false);
      return;
    }
    if (el && (el.style.transform !== '' || el.style.transition !== '')) snapBack(el);
  };

  const dragProps = bottom ? {
    onPointerDown,
    onPointerMove,
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, false),
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, true),
  } : {};

  return { contentRef: setContentRef, dragProps };
}

type SheetHeadProps = Pick<SheetProps, 'title' | 'wrapTitle' | 'breadcrumb' | 'badges' | 'actions'> & {
  readonly bottom: boolean;
  readonly dragProps?: ComponentProps<'header'>;
};

function SheetHead({ bottom, dragProps, title, wrapTitle, breadcrumb, badges, actions }: SheetHeadProps) {
  return (
    <header
      {...dragProps}
      className={cn('flex shrink-0 flex-col gap-2', bottom ? 'touch-none select-none px-4 pt-2 pb-2' : 'px-6 pt-4 pb-3.5')}
    >
      {bottom ? <span aria-hidden="true" data-slot="sheet-drag-handle" className="mx-auto -mb-1 h-1 w-9 shrink-0 rounded-full bg-input" /> : null}
      <div className="flex min-h-11 items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col">
          {breadcrumb ? <span className="text-xs tabular-nums text-muted-foreground">{breadcrumb}</span> : null}
          <SheetTitle tabIndex={-1} className={cn('title outline-none', wrapTitle ? 'line-clamp-3 wrap-anywhere' : 'truncate')}>{title}</SheetTitle>
        </div>
        {bottom ? null : actions}
        <SheetClose asChild>
          <IconButton icon="x" label="Close" size="md" className={cn('rounded-sm focus-visible:-outline-offset-2', bottom && '-mr-3')} />
        </SheetClose>
      </div>
      {badges ? <div className="flex flex-wrap items-center gap-2">{badges}</div> : null}
    </header>
  );
}

// Controlled sheets have no Radix Trigger. A replacement dialog may already own focus on dismissal.
function useSheetFocus(onCloseAutoFocus: SheetProps['onCloseAutoFocus']) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus(event: Event) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const title = event.target instanceof HTMLElement && event.target.querySelector<HTMLElement>('[data-slot="sheet-title"]');
      if (title) {
        event.preventDefault();
        title.focus({ preventScroll: true });
      }
    },
    onCloseAutoFocus(event: Event) {
      onCloseAutoFocus?.(event);
      if (!event.defaultPrevented && document.activeElement === document.body && opener.current?.isConnected) {
        event.preventDefault();
        opener.current.focus({ preventScroll: true });
      }
      opener.current = null;
    },
  };
}

/**
 * The panel that slides over the page, on the Radix Dialog: scrim, focus trap, Esc, and focus returns to what opened
 * it. Below `md` it is always a bottom sheet (`ui/sheet.tsx` docks every side there), so it always has the drag
 * handle, a touch-size close and no desktop actions.
 */
export function Sheet({ open, onOpenChange, onEscapeKeyDown, kind, side = 'right', title, wrapTitle = false, breadcrumb, badges, actions, below, footer, className, onCloseAutoFocus, children }: SheetProps) {
  const focus = useSheetFocus(onCloseAutoFocus);
  const phone = useMediaQuery(BELOW_MD);
  const bottom = side === 'bottom' || phone;
  const swipe = useBottomSheetSwipe(bottom, onOpenChange);
  return (
    <UiSheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        ref={swipe.contentRef}
        side={bottom ? 'bottom' : side}
        aria-describedby={undefined}
        onEscapeKeyDown={onEscapeKeyDown}
        {...focus}
        // the footer carries the bottom inset itself, so the sheet adds none under it
        className={cn('gap-0 overflow-hidden', kind === 'inspector' && 'md:w-sheet-lg md:max-w-sheet-lg', bottom && footer && 'pb-0', className)}
      >
        <SheetHead bottom={bottom} dragProps={swipe.dragProps} title={title} wrapTitle={wrapTitle} breadcrumb={breadcrumb} badges={badges} actions={actions} />
        {below}
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        {footer ? <footer className={cn('flex shrink-0 flex-wrap gap-2 border-t border-hairline px-4 pt-3', bottom ? 'pb-[max(1.25rem,env(safe-area-inset-bottom))]' : 'pb-5')}>{footer}</footer> : null}
      </SheetContent>
    </UiSheet>
  );
}
