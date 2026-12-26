import { closeSettings, homeHref, navigate, openSettings, SETTINGS_NAV, type AppLocation } from '../../layouts/nav';
import { NAV_ICON, shownVersion } from '../../layouts/nav-labels';
import { cn } from '../../ui/cn';
import { RelayLogo } from '../../ui/relay-logo';
import { Kbd } from '../relay/Badge';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { StatusDot } from '../relay/Status';

const openAdd = () => navigate(homeHref({ add: '1' }), { replace: true });

const openTask = () => navigate(homeHref({ task: '1' }), { replace: true });

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';
const PILL = 'inline-flex h-7 min-w-0 touch-target items-center gap-1.5 rounded-full bg-hairline px-3 text-xs text-muted-foreground tabular-nums';

interface StatusPillProps {
  readonly version: string | null;
  readonly updateTo: string | null;
  readonly offline: boolean;
  readonly onReload: (() => void) | null;
}

/** Connection and version; turns into the reload (stale tab) or update action when one is due. */
function StatusPill({ version, updateTo, offline, onReload }: StatusPillProps) {
  const shown = version === null ? null : shownVersion(version);
  if (!offline && shown !== null && onReload !== null) {
    return (
      <button type="button" onClick={onReload} className={cn(PILL, 'cursor-pointer bg-primary/12 text-primary hover:text-foreground', FOCUS)}>
        <Icon name="rotate-cw" size={12} />
        <span className="truncate">Reload for {shown}</span>
      </button>
    );
  }
  const update = !offline && updateTo !== null ? `Update to ${shownVersion(updateTo)}` : null;
  const body = (
    <>
      <StatusDot tone={offline ? 'planned' : 'completed'} />
      <span className="truncate">{[update === null ? (offline ? 'Offline' : 'Connected') : null, shown, update].filter((part) => part !== null).join(' · ')}</span>
    </>
  );
  if (update === null) return <span aria-live="polite" className={PILL}>{body}</span>;
  return (
    <button type="button" onClick={() => openSettings('server', 'updates')} className={cn(PILL, 'cursor-pointer bg-primary/12 text-primary hover:text-foreground', FOCUS)}>
      {body}
    </button>
  );
}

interface HomeCommandBarProps extends StatusPillProps {
  readonly location: AppLocation;
  readonly onOpenQuickSwitcher?: (() => void) | undefined;
}

/** Desktop Home's top bar, standing in for the sidebar: brand, search, every host settings area, status, Add project and Quick task. */
export function HomeCommandBar({ location, onOpenQuickSwitcher, version, updateTo, offline, onReload }: HomeCommandBarProps) {
  const activeSection = location.settings?.section ?? null;
  return (
    <header className="flex h-13 min-w-0 shrink-0 items-center gap-3 border-b border-hairline bg-sidebar px-4">
      <a href={homeHref()} className={cn('flex shrink-0 items-center gap-2 rounded-sm text-[15px] font-semibold tracking-tight', FOCUS)}>
        <RelayLogo className="size-5" />
        Relay
      </a>
      <button
        type="button"
        aria-label="Search projects and commands"
        aria-haspopup="dialog"
        disabled={!onOpenQuickSwitcher}
        onClick={onOpenQuickSwitcher}
        className={cn('flex h-8 shrink-0 cursor-pointer touch-target items-center gap-2 rounded-md bg-track pr-2 pl-2.5 text-muted-foreground ring-1 ring-inset ring-edge hover:bg-sidebar-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 min-[77.5rem]:w-52', FOCUS)}
      >
        <Icon name="search" size={14} />
        <span className="hidden flex-1 text-left text-[13px] min-[77.5rem]:block">Search</span>
        <Kbd>⌘K</Kbd>
      </button>
      <span className="min-w-0 flex-1" />
      <nav aria-label={offline ? 'System settings, unavailable while offline' : 'System settings'} data-settings-dock className="pointer-events-auto flex shrink-0 gap-0.5">
        {SETTINGS_NAV.map((item) => {
          const dot = item.id === 'server' && updateTo !== null && !offline;
          return (
            <button
              key={item.id}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={activeSection === item.id}
              data-settings-section={item.id}
              disabled={offline}
              onClick={() => (activeSection === item.id ? closeSettings(location) : openSettings(item.id))}
              className={cn('inline-flex h-8 cursor-pointer touch-target items-center gap-1.5 rounded-sm px-2 text-[13px] font-medium whitespace-nowrap text-muted-foreground hover:bg-hairline hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted-foreground', activeSection === item.id && 'bg-sidebar-accent text-foreground', FOCUS)}
            >
              <Icon name={NAV_ICON[item.id]} className="hidden min-[77.5rem]:block" />
              {item.label}
              {dot && <StatusDot tone="needs_user" label="Update available" className="text-primary" />}
            </button>
          );
        })}
      </nav>
      <StatusPill version={version} updateTo={updateTo} offline={offline} onReload={onReload} />
      <Button variant="outline" size="md" disabled={offline} onClick={openAdd} className="shrink-0">Add project</Button>
      <Button variant="primary" size="md" icon="plus" disabled={offline} onClick={openTask} className="shrink-0">Quick task</Button>
    </header>
  );
}

interface HomePhoneHeaderProps extends StatusPillProps {
  readonly onOpenQuickSwitcher?: (() => void) | undefined;
}

/** The phone's Home header, inside the standard top bar: brand, search, add and Quick task, plus a reload or update only when one is due. */
export function HomePhoneHeader({ version, updateTo, offline, onReload, onOpenQuickSwitcher }: HomePhoneHeaderProps) {
  const actionDue = !offline && version !== null && (onReload !== null || updateTo !== null);
  return (
    <>
      <RelayLogo className="size-5" />
      <h1 className="title m-0 shrink-0 text-base whitespace-nowrap">Home</h1>
      <span className="min-w-0 flex-1" />
      {actionDue && <StatusPill version={version} updateTo={updateTo} offline={offline} onReload={onReload} />}
      <IconButton icon="search" label="Search" disabled={!onOpenQuickSwitcher} onClick={onOpenQuickSwitcher} />
      <IconButton icon="folder" label="Add project" disabled={offline} onClick={openAdd} />
      <Button variant="primary" size="sm" disabled={offline} onClick={openTask} className="shrink-0 touch-target">Quick task</Button>
    </>
  );
}
