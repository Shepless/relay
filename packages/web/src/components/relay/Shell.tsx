import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { useHeaderSlot } from '../../layouts/header-slot';
import { Icon, type IconName } from './Icon';

interface NavItemDef {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly unread?: boolean;
}

const FOCUS_INSET = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';

interface NavRailProps {
  readonly items: readonly NavItemDef[];
  readonly activeId: string;
  readonly onSelect?: (id: string) => void;
  /** Overline above the list (the Settings rail); it also names the landmark. */
  readonly label?: string;
  /** Pinned to the bottom (version and update link in the project sidebar). */
  readonly footer?: ReactNode;
}

/** The flush 224px rail of the project and Settings scopes. */
export function NavRail({ items, activeId, onSelect, label, footer }: NavRailProps) {
  return (
    <nav aria-label={label ?? 'Navigation'} className="flex w-rail-nav shrink-0 flex-col gap-0.5 border-r border-border bg-sidebar p-2">
      {label ? <div className="relay-overline px-2.5 pt-2 pb-1.5 text-muted-foreground">{label}</div> : null}
      {items.map((item) => {
        const on = item.id === activeId;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={on ? 'page' : undefined}
            onClick={() => onSelect?.(item.id)}
            className={cn('flex h-9 shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm font-medium transition-colors duration-100', FOCUS_INSET, on ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:bg-secondary hover:text-foreground')}
          >
            <Icon name={item.icon} />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.unread && !on ? <span role="img" aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" /> : null}
          </button>
        );
      })}
      {footer ? <div className="mt-auto border-t border-border px-2.5 pt-2.5 pb-1 text-xs text-muted-foreground tabular-nums">{footer}</div> : null}
    </nav>
  );
}

interface TabBarProps {
  /** Exactly four: Lead, Work, Releases, and More (or the current screen from More). */
  readonly items: readonly NavItemDef[];
  readonly activeId: string;
  readonly onSelect?: (id: string) => void;
}

/** Mobile project navigation. Hidden while the keyboard is open. */
export function TabBar({ items, activeId, onSelect }: TabBarProps) {
  return (
    <nav aria-label="Primary navigation" className="grid h-16 shrink-0 grid-cols-4 border-t border-border bg-sidebar pb-2">
      {items.map((item) => {
        const on = item.id === activeId;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={on ? 'page' : undefined}
            onClick={() => onSelect?.(item.id)}
            className={cn('relative flex flex-col items-center justify-center gap-0.5 text-[11px] leading-[14px] font-medium', FOCUS_INSET, on ? 'text-foreground' : 'text-muted-foreground')}
          >
            <Icon name={item.icon} size={20} className={on ? 'text-primary' : undefined} />
            {item.label}
            {item.unread && !on ? <span role="img" aria-label="Unread" className="absolute top-2.5 left-[calc(50%+10px)] size-1.5 rounded-full bg-primary" /> : null}
          </button>
        );
      })}
    </nav>
  );
}

type BrandWidth = 'rail' | 'free' | 'compact';

const BRAND_COLUMN: Readonly<Record<BrandWidth, string>> = { rail: 'w-rail-nav border-r border-border px-3', free: 'pr-1 pl-3', compact: 'pl-2' };
const CONTENT_COLUMN: Readonly<Record<BrandWidth, string>> = { rail: 'gap-4 pr-3 pl-5', free: 'gap-4 pr-3 pl-5', compact: 'gap-1.5 px-2' };

interface SettingsGearProps {
  readonly compact: boolean;
  readonly open?: boolean | undefined;
  readonly updateAvailable?: boolean | undefined;
  readonly onClick?: (() => void) | undefined;
}

function SettingsGear({ compact, open, updateAvailable, onClick }: SettingsGearProps) {
  return (
    <button
      type="button"
      aria-label="Settings"
      aria-pressed={open}
      onClick={onClick}
      className={cn('relative grid shrink-0 place-items-center', FOCUS_INSET, compact ? 'w-11' : 'w-13 border-l border-border', open ? 'bg-secondary text-primary' : 'text-muted-foreground hover:text-foreground')}
    >
      <Icon name="settings" size={compact ? 18 : 16} />
      {/* the compact bar's icon is 18px, so its dot sits further out than the desktop one's */}
      {updateAvailable ? <span role="img" aria-label="Update available" className={cn('absolute size-1.5 rounded-full bg-primary', compact ? 'top-3 right-2.5' : 'top-4 right-4')} /> : null}
    </button>
  );
}

interface TopBarProps {
  /** Logo and ContextSwitcher. */
  readonly brand: ReactNode;
  /** rail: 224 wide with a seam (project and Settings scope). free: auto width (Home). compact: 44px context button (mobile). */
  readonly brandWidth?: BrandWidth;
  /** A HeaderSlotOutlet (the screens' PageHeaders portal into it). */
  readonly children: ReactNode;
  readonly settingsOpen?: boolean;
  readonly updateAvailable?: boolean;
  readonly onSettings?: () => void;
}

export function TopBar({ brand, brandWidth = 'rail', children, settingsOpen, updateAvailable, onSettings }: TopBarProps) {
  return (
    <header className="flex h-13 min-w-0 shrink-0 items-stretch border-b border-border bg-sidebar">
      <div className={cn('flex shrink-0 items-center gap-1.5', BRAND_COLUMN[brandWidth])}>{brand}</div>
      <div className={cn('flex min-w-0 flex-1 items-center', CONTENT_COLUMN[brandWidth])}>{children}</div>
      <SettingsGear compact={brandWidth === 'compact'} open={settingsOpen} updateAvailable={updateAvailable} onClick={onSettings} />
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
      {meta ? <div className="small flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">{meta}</div> : null}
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
