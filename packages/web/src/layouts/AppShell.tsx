import { formatSemver, parseSemver } from '@relay-v3/contract';
import { Fragment, useState, type ComponentProps, type ReactNode } from 'react';
import { Icon, type IconName } from '../components/relay/Icon';
import { NavDrawer, NavGroups, NavRail, TopBar } from '../components/relay/Shell';
import { AppShell as ShellFrame } from '../components/relay/Templates';
import { ContextSwitcher } from '../components/ContextSwitcher';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { useMediaQuery } from '../ui/use-media-query';
import { HeaderSlotOutlet, HeaderSlotProvider, RightRailSlotOutlet, useMobileBackAction } from './header-slot';
import { closeSettings, navigate, PROJECT_NAV, projectHref, SETTINGS_NAV, settingsOverlayHref, type AppLocation, type ProjectScreen, type SettingsSection } from './nav';

interface AppShellProps {
  readonly location: AppLocation;
  readonly sidebarHeader?: ReactNode;
  readonly projectChoices?: ComponentProps<typeof ContextSwitcher>['choices'];
  readonly projectTitle?: string | null;
  readonly onOpenQuickSwitcher?: ComponentProps<typeof ContextSwitcher>['onOpenQuickSwitcher'];
  /** The project screens with news the owner has not read, each marked with a dot; given by the app, like the switcher. */
  readonly unreadScreens?: ReadonlySet<ProjectScreen>;
  /** Whether the active project has opted into the Architecture map; hides its sidebar link when not `true`. */
  readonly architectureEnabled?: boolean;
  /** The running Relay's version, once the `host` view has it. */
  readonly version: string | null;
  /** The newer version the owner can update to, if any. */
  readonly updateTo: string | null;
  /** Reloads the page when this tab runs older web code than the server (it missed the update); null when it is current. */
  readonly onReload?: (() => void) | null;
  /** Whether the socket to the server is down: System settings cannot be opened then. */
  readonly offline?: boolean;
  readonly children: ReactNode;
}

type NavItem = ComponentProps<typeof NavRail>['groups'][number][number];

const NONE: ReadonlySet<ProjectScreen> = new Set();

export const NAV_ICON: Readonly<Record<ProjectScreen | SettingsSection, IconName>> = {
  lead: 'message-square', work: 'square-kanban', releases: 'rocket', preview: 'app-window', triggers: 'zap', documents: 'file-text', architecture: 'network', efficiency: 'gauge', settings: 'sliders-horizontal',
  general: 'settings', subscriptions: 'key-round', connections: 'plug', workflows: 'workflow', server: 'server',
};

/** `3.20.0` as `v3.20.0`; a version that is not semver is shown as it is. */
export const shownVersion = (version: string): string => {
  const semver = parseSemver(version);
  return semver === null ? version : formatSemver(semver);
};

/** Whether the phone's drawer is open. Its unmounting (widening to desktop) never reports a close, so losing `available` closes it; else it would reopen on return. */
function useDrawerOpen(available: boolean): readonly [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  if (open && !available) setOpen(false);
  return [open, setOpen];
}

interface NavigationProps extends Omit<AppShellProps, 'children'> {
  offline: boolean;
  phone: boolean;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
}

function Navigation({ location, sidebarHeader, projectTitle, projectChoices, onOpenQuickSwitcher, unreadScreens = NONE, architectureEnabled = false, version, updateTo, onReload = null, offline, phone, drawerOpen, setDrawerOpen }: NavigationProps) {
  const close = () => setDrawerOpen(false);
  const project = location.kind === 'project' ? location : null;
  const visibleNav = PROJECT_NAV.filter((item) => item.id !== 'architecture' || architectureEnabled);
  const pages = visibleNav.map((item): NavItem => ({
    id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: unreadScreens.has(item.id),
  }));
  const sidebar = {
    header: sidebarHeader ?? (
      <ContextSwitcher
        choices={projectChoices}
        projectId={project?.projectId ?? null}
        title={project ? projectTitle ?? project.projectId : 'Home'}
        onNavigate={close}
        onOpenQuickSwitcher={onOpenQuickSwitcher}
        phone={phone}
      />
    ),
    groups: [],
    activeId: '',
    emptyBody: project && <NavGroups groups={[pages]} compact activeId={project.screen} touch={phone} onSelect={(value) => {
      const item = PROJECT_NAV.find(page => page.id === value);
      if (item) { close(); navigate(projectHref(project.projectId, item.id)); }
    }} />,
    footer: <SidebarFooter location={location} touch={phone} offline={offline} version={version} updateTo={updateTo} onReload={onReload} onNavigate={close} />,
  };
  return phone ? <NavDrawer {...sidebar} open={drawerOpen} onOpenChange={setDrawerOpen} />
    : <NavRail {...sidebar} className="w-[var(--workspace-left)] border-r border-hairline" />;
}

export function AppShell({ children, offline = false, projectTitle = null, ...props }: AppShellProps) {
  const { location, unreadScreens = NONE, updateTo } = props;
  const phone = useMediaQuery('(max-width: 999px)');
  const [drawerOpen, setDrawerOpen] = useDrawerOpen(phone);
  const leading = phone ? (
    <PhoneLeading menuDot={hasNews(location, unreadScreens, updateTo)} drawerOpen={drawerOpen} onMenu={() => setDrawerOpen(true)} />
  ) : undefined;
  return (
    <HeaderSlotProvider>
      <div className="flex h-full min-w-0 bg-background">
        <Navigation {...props} offline={offline} projectTitle={projectTitle} phone={phone} drawerOpen={drawerOpen} setDrawerOpen={setDrawerOpen} />
        <ShellFrame
          className="min-w-0 flex-1"
          aside={<RightRailSlotOutlet />}
          topBar={<TopBar leading={leading}><HeaderSlotOutlet /></TopBar>}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">{children}</div>
        </ShellFrame>
      </div>
    </HeaderSlotProvider>
  );
}

/** Whether anything outside the open page wants the owner: an update, or news on another project page. */
const hasNews = (location: AppLocation, unreadScreens: ReadonlySet<ProjectScreen>, updateTo: string | null): boolean =>
  updateTo !== null || [...unreadScreens].some((screen) => !(location.kind === 'project' && location.screen === screen));

interface RailProps {
  readonly location: AppLocation;
  readonly touch: boolean;
  readonly offline: boolean;
  readonly version: string | null;
  readonly updateTo: string | null;
  readonly onReload: (() => void) | null;
  readonly onNavigate: () => void;
}

function SidebarFooter({ location, touch, offline, version, updateTo, onReload, onNavigate }: RailProps) {
  const activeSection = location.settings?.section ?? null;
  // Another section replaces the open one in place, so Back still closes Settings in one step.
  const go = (href: string) => {
    onNavigate();
    navigate(href, { replace: activeSection !== null });
  };
  // The open section's icon toggles it closed the way Back would, not by stacking another copy of the page.
  const close = () => {
    onNavigate();
    closeSettings(location);
  };
  const footer = (
    <footer className="pt-2 pb-3">
      <div data-settings-dock className={cn('mb-2', !touch && 'pointer-events-auto')}>
        <SettingsDock activeSection={activeSection} touch={touch} offline={offline} onPick={(id) => (activeSection === id ? close() : go(settingsOverlayHref(location, id)))} />
      </div>
      {!offline && version !== null && onReload !== null ? (
        <button
          type="button"
          onClick={onReload}
          className="mx-auto flex h-7 w-fit max-w-full touch-target cursor-pointer items-center gap-1.5 rounded-full bg-primary/12 px-3 text-xs font-medium whitespace-nowrap text-primary ring-1 ring-inset ring-primary/25 transition-colors hover:bg-primary/18 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary tabular-nums"
        >
          <Icon name="rotate-cw" size={12} className="shrink-0" />
          <span className="truncate">Reload for {shownVersion(version)}</span>
        </button>
      ) : (
        <div className="mx-auto flex min-h-7 w-fit max-w-full items-center gap-2 rounded-full bg-hairline px-3 text-xs text-muted-foreground tabular-nums">
          <span aria-live="polite" className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span aria-hidden="true" className={cn('size-1.5 rounded-full', offline ? 'bg-muted-foreground' : 'bg-success')} />
            {offline ? 'Offline' : 'Connected'}
          </span>
          {version !== null && <><span aria-hidden className="shrink-0">·</span><VersionLine version={version} updateTo={updateTo} offline={offline} touch={touch} href={settingsOverlayHref(location, 'server', 'updates')} onOpen={go} /></>}
        </div>
      )}
    </footer>
  );
  return touch ? footer : <TooltipProvider>{footer}</TooltipProvider>;
}

interface SettingsDockProps {
  readonly activeSection: SettingsSection | null;
  readonly touch: boolean;
  readonly offline: boolean;
  readonly onPick: (id: SettingsSection) => void;
}

const DOCK_SHORT_LABEL: Readonly<Record<SettingsSection, string>> = {
  general: 'General',
  subscriptions: 'Accounts',
  connections: 'Connections',
  workflows: 'Workflows',
  server: 'Server',
};

const dockLabel = (name: string, offline: boolean): string =>
  offline ? `${name}, unavailable while offline` : name;

/** One icon per System settings area, in `SETTINGS_NAV`'s order. Touch screens show short labels with no tooltips. */
function SettingsDock({ activeSection, touch, offline, onPick }: SettingsDockProps) {
  return (
    <div role="toolbar" aria-label="System settings" className={touch ? 'grid grid-cols-5 gap-0.5' : 'flex justify-between'}>
      {SETTINGS_NAV.map((item) => {
        const active = activeSection === item.id;
        const button = (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={active}
            aria-label={dockLabel(item.label, offline)}
            data-settings-section={item.id}
            disabled={offline}
            onClick={() => onPick(item.id)}
            className={cn(
              'relative cursor-pointer rounded-md text-muted-foreground transition-colors duration-100 hover:bg-hairline hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted-foreground',
              touch ? 'flex min-w-0 flex-col items-center justify-center gap-0.5 px-0.5 py-1.5 touch-target' : 'grid size-9 place-items-center touch-target',
              active && 'bg-sidebar-accent text-foreground',
            )}
          >
            <Icon name={NAV_ICON[item.id]} size={18} />
            {touch && <span className="max-w-full truncate text-[10px] leading-3 font-medium">{DOCK_SHORT_LABEL[item.id]}</span>}
          </button>
        );
        return touch ? (
          <Fragment key={item.id}>{button}</Fragment>
        ) : (
          <Tooltip key={item.id}>
            <TooltipTrigger asChild>{button}</TooltipTrigger>
            <TooltipContent side="top">{item.label}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

const LEADING_BTN = 'relative grid size-9 touch-target cursor-pointer shrink-0 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';

interface PhoneLeadingProps {
  readonly menuDot: boolean;
  readonly drawerOpen: boolean;
  readonly onMenu: () => void;
}

/** The phone bar's back button while drilled in, or its menu button (dotted while anything elsewhere wants the owner). */
function PhoneLeading({ menuDot, drawerOpen, onMenu }: PhoneLeadingProps) {
  const mobileBack = useMobileBackAction();
  if (mobileBack !== null) {
    return (
      <button key="back" type="button" aria-label={`Back to ${mobileBack.label}`} onClick={mobileBack.onBack} className={LEADING_BTN}>
        <Icon name="arrow-left" size={18} />
      </button>
    );
  }
  return (
    <button key="menu" type="button" aria-label="Open navigation" aria-expanded={drawerOpen} onClick={onMenu} className={LEADING_BTN}>
      <Icon name="menu" size={18} />
      {menuDot && <span role="img" aria-label="Needs attention" className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary" />}
    </button>
  );
}

interface VersionLineProps {
  readonly version: string;
  readonly updateTo: string | null;
  readonly offline: boolean;
  readonly touch: boolean;
  /** Server & Updates' Updates tab, over the page the owner is on. */
  readonly href: string;
  readonly onOpen: (href: string) => void;
}

/**
 * The running version and, when there is one, the update to take (not while offline, when settings cannot open).
 */
function VersionLine({ version, updateTo, offline, touch, href, onOpen }: VersionLineProps) {
  const pill = 'truncate whitespace-nowrap';
  const label = shownVersion(version);
  if (updateTo === null) return <span className={pill}>{label}</span>;
  const action = `Update to ${shownVersion(updateTo)}`;
  if (offline) return <span className={pill} aria-disabled="true" title={action}>{label}</span>;
  const link = (
    <a
      href={href}
      aria-label={`${label}, ${action}`}
      title={touch ? action : undefined}
      className="inline-flex min-w-0 touch-target items-center justify-center gap-1.5 rounded-md hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      onClick={(event) => {
        event.preventDefault();
        onOpen(href);
      }}
    >
      <span className={pill}>{label}</span>
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary" />
    </a>
  );
  if (touch) return link;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="top">{action}</TooltipContent>
    </Tooltip>
  );
}
