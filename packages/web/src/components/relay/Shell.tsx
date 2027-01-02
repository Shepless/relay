import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { useHeaderSlot } from '../../layouts/header-slot';
import { useBackDismiss } from '../../layouts/nav';
import { Sheet as UiSheet, SheetClose, SheetContent, SheetTitle, useSheetSwipe } from '../../ui/sheet';
import { AttentionCount, type Attention } from './Badge';
import { IconButton } from './Button';
import { Icon, type IconName } from './Icon';

interface NavItemDef {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly attention?: Attention | undefined;
}

const FOCUS_INSET = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';

interface NavBodyProps {
  readonly headings?: readonly string[] | undefined;
  readonly groups: readonly (readonly NavItemDef[])[];
  readonly activeId: string;
  readonly onSelect?: ((id: string) => void) | undefined;
  /** Shown instead of the groups when there are none (Home). */
  readonly emptyBody?: ReactNode;
  /** Touch-sized rows with a check on the active one (the drawer). */
  readonly compact?: boolean;
  readonly touch?: boolean;
}

export function NavGroups({ groups, headings, activeId, onSelect, emptyBody, compact, touch = false }: NavBodyProps) {
  const rowSize = touch ? cn('text-sm', compact || headings ? 'min-h-11' : 'min-h-12') : 'h-[34px] text-sm';
  if (groups.length === 0) return <>{emptyBody}</>;
  return (
    <>
      {groups.map((items, index) => (
        <div key={items[0]?.id} className="flex shrink-0 flex-col gap-0.5">
          {headings
            ? (headings[index]
              ? <h2 className={cn('px-2.25 pb-1.25 text-[10.5px] leading-4 font-semibold tracking-[0.06em] text-muted-foreground/80 uppercase', index > 0 && 'mt-4.5')}>{headings[index]}</h2>
              : <hr className="mx-2.25 mt-2.5 mb-2.25 border-hairline" />)
            : index > 0 && <hr className="mx-2.25 my-1.5 border-hairline" />}
          {items.map((item) => {
            const on = item.id === activeId;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={on ? 'page' : undefined}
                onClick={() => onSelect?.(item.id)}
                className={cn(
                  'group relative flex shrink-0 cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-left font-medium transition-colors duration-100',
                  rowSize,
                  FOCUS_INSET,
                  on ? 'bg-secondary font-semibold text-foreground shadow-pill ring-1 ring-inset ring-raised-edge' : 'text-muted-foreground hover:bg-hairline hover:text-foreground',
                )}
              >
                <Icon name={item.icon} size={18} className={on ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground'} />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.attention && !on ? <AttentionCount attention={item.attention} /> : null}
                {touch && !compact && !headings && on ? <Icon name="check" className="text-primary" /> : null}
              </button>
            );
          })}
        </div>
      ))}
    </>
  );
}

const SURFACE = 'bg-sidebar bg-sidebar-gradient';
/** The desktop sidebar's floating panel, below its top row and inset on the page canvas. */
const CARD = 'm-2 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-raised-edge bg-sidebar-card shadow-sidebar-card';
const PAGES = 'flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pt-2.25 pb-2';
const BASE = 'shrink-0 border-t border-hairline bg-background/25 px-2.5 pt-1.5';

interface NavRailProps extends Omit<NavBodyProps, 'touch'> {
  readonly className?: string;
  /** The switcher, in the sidebar's top row. */
  readonly header?: ReactNode;
  /** Above the groups (Settings' "Back to …"). */
  readonly backAction?: ReactNode;
  /** Names the navigation landmark (the Settings sidebar). */
  readonly label?: string;
  /** Pinned to the bottom (System settings and the version). */
  readonly footer?: ReactNode;
}

/** The fixed, full-height desktop sidebar of Home, a project and Settings. It never collapses. */
export function NavRail({ className, header, backAction, groups, headings, activeId, onSelect, label, emptyBody, footer }: NavRailProps) {
  return (
    <aside data-desktop-sidebar aria-label="Sidebar" className={cn('flex w-rail-nav shrink-0 flex-col bg-background', className)}>
      {header ? <div className="header-surface px-2.5">{header}</div> : null}
      <div data-slot="sidebar-card" className={CARD}>
        <nav aria-label={label ?? 'Navigation'} className={PAGES}>
          {backAction}
          <NavGroups groups={groups} headings={headings} activeId={activeId} onSelect={onSelect} emptyBody={emptyBody} />
        </nav>
        {footer ? <div className={BASE}>{footer}</div> : null}
      </div>
    </aside>
  );
}

interface NavDrawerProps extends Omit<NavBodyProps, 'touch'> {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The switcher row, beside the close button. */
  readonly header: ReactNode;
  readonly footer?: ReactNode;
}

/** The phone's sidebar: the same groups as `NavRail`, in a slide-over drawer from the left. */
export function NavDrawer({ open, onOpenChange, header, groups, headings, activeId, onSelect, emptyBody, footer }: NavDrawerProps) {
  const swipe = useSheetSwipe('left', onOpenChange);
  useBackDismiss(open, () => onOpenChange(false));
  return (
    <UiSheet open={open} onOpenChange={onOpenChange}>
      <SheetContent ref={swipe.contentRef} {...swipe.dragProps} side="left" aria-describedby={undefined} className={cn('flex-row gap-0 px-0 pt-0 touch-pan-y', SURFACE)}>
        <SheetTitle className="sr-only">Navigation</SheetTitle>
        <div data-slot="sheet-inner" className="flex min-w-0 flex-1 flex-col">
          <div className="header-surface gap-1.5 px-2.5">
            <div className="min-w-0 flex-1">{header}</div>
            <SheetClose asChild>
              <IconButton icon="x" label="Close navigation" className="size-9" />
            </SheetClose>
          </div>
          <nav aria-label="Navigation" className={PAGES}>
            <NavGroups groups={groups} headings={headings} activeId={activeId} onSelect={onSelect} emptyBody={emptyBody} touch />
          </nav>
          {footer ? <div className={BASE}>{footer}</div> : null}
        </div>
      </SheetContent>
    </UiSheet>
  );
}

interface TopBarProps {
  /** Before the page header: the phone's menu or back button. */
  readonly leading?: ReactNode;
  /** A HeaderSlotOutlet (the screens' PageHeaders portal into it). */
  readonly children: ReactNode;
}

/** The page-level bar: no brand, no Settings; those live in the sidebar. */
export function TopBar({ leading, children }: TopBarProps) {
  return (
    <header className={cn(
      'header-surface gap-1.5 px-2.5 md:px-3.5',
      'has-[.floating-header]:absolute has-[.floating-header]:inset-x-0 has-[.floating-header]:top-0 has-[.floating-header]:z-20',
      leading && '[&>button:first-child]:size-8',
    )}>
      {leading}
      {children}
    </header>
  );
}

export function HeaderDivider() {
  return <span aria-hidden="true" className="mx-0.5 hidden h-4 w-px shrink-0 bg-hairline md:block" />;
}

interface PageHeaderProps {
  /** Parent page or link before the title on desktop. */
  readonly breadcrumb?: ReactNode;
  /** Float the shared bar over a self-scrolling workspace. */
  readonly floating?: boolean;
  /** Screen name, or a custom node (chat switcher, mobile section picker). Omit when it repeats the context switcher. */
  readonly title?: ReactNode;
  /** A Tabs with variant="bar". */
  readonly tabs?: ReactNode;
  /** Passive status: text and dots only. */
  readonly meta?: ReactNode;
  /** A ButtonGroup: one primary at most. */
  readonly actions?: ReactNode;
}

/**
 * Fills the top bar's slot in a fixed order: title, tabs, spacer, meta, actions. Inside `AppShell` it portals into the
 * `HeaderSlotOutlet` on every breakpoint; with no outlet above it (a unit test, a standalone page) it lays out inline.
 */
export function PageHeader({ breadcrumb, title, tabs, meta, actions, floating }: PageHeaderProps) {
  const slot = useHeaderSlot();
  const heading = typeof title === 'string' ? <h1 className="title m-0 truncate whitespace-nowrap max-md:text-base">{title}</h1> : title;
  const header = (
    <>
      {floating && slot && <span hidden className="floating-header" />}
      {breadcrumb != null ? (
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="hidden shrink-0 text-[13px] font-medium text-muted-foreground md:inline">{breadcrumb}</span>
          <span aria-hidden="true" className="hidden text-muted-foreground/60 md:inline">/</span>
          {heading}
        </div>
      ) : heading}
      {tabs}
      <span className="min-w-0 flex-1" />
      {meta ? <div className="small flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-muted-foreground">{meta}</div> : null}
      {actions}
    </>
  );
  if (slot !== null) return createPortal(header, slot);
  return (
    <div data-slot="page-header" className="flex h-full min-w-0 flex-1 items-center gap-1.5 md:gap-4">
      {header}
    </div>
  );
}
