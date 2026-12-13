import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { useHeaderSlot } from '../../layouts/header-slot';
import { Sheet as UiSheet, SheetClose, SheetContent, SheetTitle } from '../../ui/sheet';
import { IconButton } from './Button';
import { Icon, type IconName } from './Icon';

interface NavItemDef {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly unread?: boolean;
  /** Names the unread dot for assistive tech; "Unread" by default. */
  readonly unreadLabel?: string;
}

const FOCUS_INSET = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';

interface NavBodyProps {
  /** Space-separated groups of items, no headings. */
  readonly groups: readonly (readonly NavItemDef[])[];
  readonly activeId: string;
  readonly onSelect?: ((id: string) => void) | undefined;
  /** Shown instead of the groups when there are none (Home). */
  readonly emptyBody?: ReactNode;
  /** Touch-sized rows with a check on the active one (the drawer). */
  readonly touch?: boolean;
}

function NavGroups({ groups, activeId, onSelect, emptyBody, touch = false }: NavBodyProps) {
  if (groups.length === 0) return <>{emptyBody}</>;
  return (
    <>
      {groups.map((items) => (
        <div key={items[0]?.id} className="flex flex-col gap-0.5">
          {items.map((item) => {
            const on = item.id === activeId;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={on ? 'page' : undefined}
                onClick={() => onSelect?.(item.id)}
                className={cn('flex shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm font-medium transition-colors duration-100', touch ? 'min-h-12' : 'h-9', FOCUS_INSET, on ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:bg-secondary hover:text-foreground')}
              >
                <Icon name={item.icon} />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.unread && !on ? <span role="img" aria-label={item.unreadLabel ?? 'Unread'} className="size-1.5 shrink-0 rounded-full bg-primary" /> : null}
                {touch && on ? <Icon name="check" className="text-primary" /> : null}
              </button>
            );
          })}
        </div>
      ))}
    </>
  );
}

interface NavRailProps extends Omit<NavBodyProps, 'touch'> {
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
export function NavRail({ header, backAction, groups, activeId, onSelect, label, emptyBody, footer }: NavRailProps) {
  return (
    <aside aria-label="Sidebar" className="flex w-rail-nav shrink-0 flex-col border-r border-border bg-sidebar">
      {header ? <div className="flex h-13 shrink-0 items-center px-2">{header}</div> : null}
      <nav aria-label={label ?? 'Navigation'} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pt-1 pb-2">
        {backAction}
        <NavGroups groups={groups} activeId={activeId} onSelect={onSelect} emptyBody={emptyBody} />
      </nav>
      {footer ? <div className="shrink-0 border-t border-border p-2">{footer}</div> : null}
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
export function NavDrawer({ open, onOpenChange, header, groups, activeId, onSelect, emptyBody, footer }: NavDrawerProps) {
  return (
    <UiSheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="left" aria-describedby={undefined} className="gap-0 bg-sidebar p-0">
        <SheetTitle className="sr-only">Navigation</SheetTitle>
        <div className="flex h-13 shrink-0 items-center gap-1 pr-1 pl-2">
          <div className="min-w-0 flex-1">{header}</div>
          <SheetClose asChild>
            <IconButton icon="x" label="Close navigation" size="touch" />
          </SheetClose>
        </div>
        <nav aria-label="Navigation" className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pt-1 pb-2">
          <NavGroups groups={groups} activeId={activeId} onSelect={onSelect} emptyBody={emptyBody} touch />
        </nav>
        {footer ? <div className="shrink-0 border-t border-border p-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{footer}</div> : null}
      </SheetContent>
    </UiSheet>
  );
}

interface TopBarProps {
  /** Before the page header: the phone's menu button and project chip. */
  readonly leading?: ReactNode;
  /** A HeaderSlotOutlet (the screens' PageHeaders portal into it). */
  readonly children: ReactNode;
}

/** The page-level bar: no brand, no Settings; those live in the sidebar. */
export function TopBar({ leading, children }: TopBarProps) {
  return (
    <header className="flex h-13 min-w-0 shrink-0 items-center gap-1.5 border-b border-border bg-background px-2 md:gap-4 md:pr-3 md:pl-5">
      {leading}
      {children}
    </header>
  );
}

interface PageHeaderProps {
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
export function PageHeader({ title, tabs, meta, actions }: PageHeaderProps) {
  const slot = useHeaderSlot();
  const header = (
    <>
      {title != null ? typeof title === 'string' ? <h1 className="title m-0 truncate whitespace-nowrap">{title}</h1> : title : null}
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

interface ToolbarProps {
  /** Scope SegmentedControl, search Input, Selects, chips. All size="sm". No primary button. */
  readonly children: ReactNode;
  /** Muted result count on the right: "5 slices". */
  readonly result?: ReactNode;
}

export function Toolbar({ children, result }: ToolbarProps) {
  return (
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
      {children}
      <span className="min-w-0 flex-1" />
      {result ? <span className="text-[13px] whitespace-nowrap text-muted-foreground">{result}</span> : null}
    </div>
  );
}
