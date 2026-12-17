import { formatSemver, parseSemver } from '@relay-v3/contract';
import { Fragment, useState, type ComponentProps, type ReactNode } from 'react';
import { Icon, type IconName } from '../components/relay/Icon';
import { ContextSwitcher as ContextButton, Skeleton } from '../components/relay/Extras';
import { NavDrawer, NavRail, TopBar } from '../components/relay/Shell';
import { AppShell as ShellFrame } from '../components/relay/Templates';
import { Button } from '../components/relay/Button';
import type { ViewValue } from '../transport/ws';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { HeaderSlotOutlet, HeaderSlotProvider, RightRailSlotOutlet } from './header-slot';
import { closeSettings, homeHref, navigate, PROJECT_NAV, projectHref, SETTINGS_NAV, settingsOverlayHref, type AppLocation, type ProjectScreen, type SettingsSection } from './nav';

interface AppShellProps {
  readonly location: AppLocation;
  readonly sidebarHeader?: ReactNode;
  readonly projectChoices?: Omit<ProjectChoicesProps, 'onPick'>;
  readonly projectTitle?: string | null;
  readonly onOpenQuickSwitcher?: () => void;
  /** The project screens with news the owner has not read, each marked with a dot; given by the app, like the switcher. */
  readonly unreadScreens?: ReadonlySet<ProjectScreen>;
  /** The running Relay's version, once the `host` view has it. */
  readonly version: string | null;
  /** The newer version the owner can update to, if any. */
  readonly updateTo: string | null;
  /** Whether the socket to the server is down: System settings cannot be opened then. */
  readonly offline?: boolean;
  readonly children: ReactNode;
}

type NavItem = ComponentProps<typeof NavRail>['groups'][number][number];

const NONE: ReadonlySet<ProjectScreen> = new Set();

export const NAV_ICON: Readonly<Record<ProjectScreen | SettingsSection, IconName>> = {
  lead: 'ChatCircleDots', work: 'Kanban', releases: 'RocketLaunch', preview: 'AppWindow', triggers: 'Lightning', documents: 'FileText', efficiency: 'Gauge', settings: 'SlidersHorizontal',
  general: 'sliders-horizontal', subscriptions: 'key-round', connections: 'plug', workflows: 'workflow', server: 'server',
};

const DOCK_ICON: Readonly<Record<SettingsSection, IconName>> = {
  general: 'GearSix', subscriptions: 'CreditCard', connections: 'PlugsConnected', workflows: 'FlowArrow', server: 'HardDrives',
};

/** `3.20.0` as `v3.20.0`; a version that is not semver is shown as it is. */
export const shownVersion = (version: string): string => {
  const semver = parseSemver(version);
  return semver === null ? version : formatSemver(semver);
};

/** The project pages as the sidebar's three space-separated groups. */
const projectGroups = (unreadScreens: ReadonlySet<ProjectScreen>): NavItem[][] =>
  [0, 1, 2].map((group) => PROJECT_NAV.filter((item) => item.group === group).map((item): NavItem => ({ id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: unreadScreens.has(item.id) })));

function navigationPages(project: Extract<AppLocation, { kind: 'project' }> | null, unreadScreens: ReadonlySet<ProjectScreen>, close: () => void, footer: ReactNode) {
  return {
    headings: ['Workspace', 'Insights'],
    groups: project ? projectGroups(unreadScreens) : [],
    activeId: project?.screen ?? '',
    onSelect: (id: string) => {
      close();
      const item = PROJECT_NAV.find((page) => page.id === id);
      if (project && item) navigate(projectHref(project.projectId, item.id));
    },
    emptyBody: HOME_HINT,
    footer,
  };
}

/** Whether the phone's drawer is open. Its unmounting (widening past `md`) never reports a close, so losing `available` closes it; else it would reopen on return. */
function useDrawerOpen(available: boolean): readonly [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  if (open && !available) setOpen(false);
  return [open, setOpen];
}

/**
 * Relay's frame: one fixed sidebar on a desktop (the project switcher, the pages of Home's hint or a project,
 * and the System settings dock with the version pinned below), beside a page-level top bar that holds only the screens' headers.
 * Below `md` the sidebar is a drawer from the left, opened from the bar's menu button beside the project chip. System
 * settings are an overlay the app mounts beside the shell, never a page of it. The page column never sets a width of its
 * own, so at 390 px nothing scrolls sideways.
 */
export function AppShell({ location, sidebarHeader, projectChoices = { projects: null, error: null, selected: null }, projectTitle = null, onOpenQuickSwitcher, unreadScreens = NONE, version, updateTo, offline = false, children }: AppShellProps) {
  const phone = useMediaQuery(BELOW_MD);
  const [drawerOpen, setDrawerOpen] = useDrawerOpen(phone);
  const footer = <SidebarFooter location={location} touch={phone} offline={offline} version={version} updateTo={updateTo} onNavigate={() => setDrawerOpen(false)} />;
  const project = location.kind === 'project' ? location : null;
  const title = project ? projectTitle : null;
  const pages = navigationPages(project, unreadScreens, () => setDrawerOpen(false), footer);
  const header = onOpenQuickSwitcher ? (
    <WorkspaceSwitcher title={title} touch={phone} onOpen={onOpenQuickSwitcher} {...projectChoices} onPick={() => setDrawerOpen(false)} />
  ) : sidebarHeader;
  const leading = phone ? (
    <PhoneLeading menuDot={hasNews(location, unreadScreens, updateTo)} drawerOpen={drawerOpen} projectTitle={title} onMenu={() => setDrawerOpen(true)} onProject={() => onOpenQuickSwitcher?.()} />
  ) : undefined;
  return (
    <HeaderSlotProvider>
      <ShellFrame
        className="h-full"
        aside={<RightRailSlotOutlet />}
        topBar={<TopBar leading={leading}><HeaderSlotOutlet /></TopBar>}
        nav={phone ? undefined : <NavRail {...pages} header={header} />}
      >
        {/* Until every screen lays out its own scrolling (a template's page), this keeps a tall one reachable. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">{children}</div>
      </ShellFrame>
      {phone && (
        <NavDrawer {...pages} header={header} open={drawerOpen} onOpenChange={setDrawerOpen} />
      )}
    </HeaderSlotProvider>
  );
}

/** Whether anything outside the open page wants the owner: an update, or news on another project page. */
const hasNews = (location: AppLocation, unreadScreens: ReadonlySet<ProjectScreen>, updateTo: string | null): boolean =>
  updateTo !== null || [...unreadScreens].some((screen) => !(location.kind === 'project' && location.screen === screen));

interface SidebarFooterProps {
  readonly location: AppLocation;
  readonly touch: boolean;
  readonly offline: boolean;
  readonly version: string | null;
  readonly updateTo: string | null;
  readonly onNavigate: () => void;
}

/** What the sidebar and drawer pin below their pages: the System settings dock, and the running version. */
function SidebarFooter({ location, touch, offline, version, updateTo, onNavigate }: SidebarFooterProps) {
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
  return (
    <div data-settings-dock className={cn('flex flex-col', !touch && 'pointer-events-auto')}>
      <SettingsDock activeSection={activeSection} touch={touch} offline={offline} updateAvailable={updateTo !== null} onPick={(id) => (activeSection === id ? close() : go(settingsOverlayHref(location, id)))} />
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-1 px-1.5 text-[11px] text-muted-foreground tabular-nums">
        <span aria-live="polite" className="flex items-center gap-1.5">
          <span aria-hidden="true" className={cn('size-1.5 rounded-full', offline ? 'bg-muted-foreground' : 'bg-success')} />
          {offline ? 'Offline' : 'Connected'}
        </span>
        {version !== null && <VersionLine version={version} updateTo={updateTo} offline={offline} href={settingsOverlayHref(location, 'server', 'updates')} onOpen={go} />}
      </div>
    </div>
  );
}

interface SettingsDockProps {
  readonly activeSection: SettingsSection | null;
  readonly touch: boolean;
  readonly offline: boolean;
  readonly updateAvailable: boolean;
  readonly onPick: (id: SettingsSection) => void;
}

const dockLabel = (id: SettingsSection, name: string, offline: boolean, updateAvailable: boolean): string =>
  offline ? `${name}, unavailable while offline` : id === 'server' && updateAvailable ? `${name}, update available` : name;

/** One icon per System settings area, in `SETTINGS_NAV`'s order; Server & Updates is dotted while an update waits. Phones get 44 px targets and no tooltips. */
function SettingsDock({ activeSection, touch, offline, updateAvailable, onPick }: SettingsDockProps) {
  const toolbar = (
    <div role="toolbar" aria-label="System settings" className="grid grid-cols-5">
      {SETTINGS_NAV.map((item) => {
        const active = activeSection === item.id;
        const button = (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={active}
            aria-label={dockLabel(item.id, item.label, offline, updateAvailable)}
            data-settings-section={item.id}
            disabled={offline}
            onClick={() => onPick(item.id)}
            className={cn(
              'relative grid cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors duration-100 hover:bg-hairline hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted-foreground',
              touch ? 'h-11' : 'h-7',
              active && 'bg-primary/22 text-primary hover:text-primary',
            )}
          >
            <Icon name={DOCK_ICON[item.id]} size={touch ? 18 : 16} />
            {item.id === 'server' && updateAvailable && !offline && <span aria-hidden="true" className="absolute top-1 left-[calc(50%+4px)] size-1.5 rounded-full bg-primary ring-2 ring-sidebar" />}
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
  return touch ? toolbar : <TooltipProvider>{toolbar}</TooltipProvider>;
}

interface ProjectChoicesProps {
  projects: ViewValue<'projects'>['projects'] | null;
  error: string | null;
  selected: string | null;
  onPick: () => void;
}

const CHOICE_CLASS = 'w-full cursor-pointer justify-start max-md:h-11';

function ProjectChoices({ projects, error, selected, onPick }: ProjectChoicesProps) {
  const go = (href: string) => {
    onPick();
    navigate(href);
  };
  return (
    <>
      <Button variant="ghost" className={CHOICE_CLASS} icon="house" onClick={() => go(homeHref())}>Home</Button>
      <div className="max-h-64 overflow-y-auto">
        {projects === null && (error ? <p role="alert">{error}</p> : <Skeleton className="h-8" />)}
        {projects?.length === 0 && <p role="status" className="p-2 text-muted-foreground">No projects yet</p>}
        {projects?.map(({ projectId, summary }) => (
          <Button key={projectId} variant="ghost" className={CHOICE_CLASS} aria-current={selected === projectId || undefined}
            onClick={() => go(projectHref(projectId, 'lead'))}>
            <span className="flex-1 truncate text-left">{summary.title || projectId}</span>
            {selected === projectId && <Icon name="check" className="text-primary" />}
          </Button>
        ))}
      </div>
      <Button variant="ghost" className={CHOICE_CLASS} icon="plus" onClick={() => go(homeHref({ add: '1' }))}>Add project</Button>
    </>
  );
}

function WorkspaceSwitcher({ title, touch, onOpen, ...choices }: ProjectChoicesProps & { title: string | null; touch: boolean; onOpen: () => void }) {
  const [open, setOpen] = useState(false);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <div className="flex w-full min-w-0 items-center gap-1.5 pr-1.5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <ContextButton project="Relay" label={title ?? 'All projects'} aria-label="Switch project"
            className="h-11 flex-1 cursor-pointer font-semibold md:h-8 [&>span:first-child]:size-6 [&>span:first-child]:bg-primary [&>span:first-child]:text-primary-foreground [&>span:nth-child(2)]:flex-initial" />
        </PopoverTrigger>
        <PopoverContent align="start" aria-label="Switch project" className="w-64 max-w-[calc(100vw-1rem)] p-1">
          <ProjectChoices {...choices} onPick={() => { setOpen(false); choices.onPick(); }} />
        </PopoverContent>
      </Popover>
      {!touch && (
        <button type="button" aria-label="Quick switcher" aria-haspopup="dialog" onClick={onOpen}
          className="h-7 shrink-0 cursor-pointer rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
          <kbd className="rounded-sm bg-hairline px-1.5 py-0.5 font-sans text-[11px] font-medium">{mac ? '⌘K' : 'Ctrl+K'}</kbd>
        </button>
      )}
    </div>
  );
}

const HOME_HINT = <p className="px-2.5 py-2 text-xs text-muted-foreground">Pick a project from the switcher above to see its pages.</p>;

interface PhoneLeadingProps {
  readonly menuDot: boolean;
  readonly drawerOpen: boolean;
  /** The project chip's name; none on Home. */
  readonly projectTitle: string | null;
  readonly onMenu: () => void;
  readonly onProject: () => void;
}

/** The phone bar's menu button (dotted while anything elsewhere wants the owner) and, in a project, its chip. */
function PhoneLeading({ menuDot, drawerOpen, projectTitle, onMenu, onProject }: PhoneLeadingProps) {
  return (
    <>
      <button
        type="button"
        aria-label="Open navigation"
        aria-expanded={drawerOpen}
        onClick={onMenu}
        className="relative grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
      >
        <Icon name="menu" size={18} />
        {menuDot && <span role="img" aria-label="Needs attention" className="absolute top-2.5 right-2.5 size-1.5 rounded-full bg-primary" />}
      </button>
      {projectTitle !== null && (
        <ContextButton project="Relay" label={projectTitle} aria-haspopup="dialog" aria-label={`Switch project: ${projectTitle}`} onClick={onProject} className="h-11 w-auto max-w-36" />
      )}
    </>
  );
}

interface VersionLineProps {
  readonly version: string;
  readonly updateTo: string | null;
  readonly offline: boolean;
  /** Server & Updates' Updates tab, over the page the owner is on. */
  readonly href: string;
  readonly onOpen: (href: string) => void;
}

/** The running version and, when there is one, the update to take (not while offline, when settings cannot open). */
function VersionLine({ version, updateTo, offline, href, onOpen }: VersionLineProps) {
  const pill = 'rounded-full bg-secondary px-2 py-0.5 break-all';
  const label = shownVersion(version);
  if (updateTo === null) return <span className={pill}>{label}</span>;
  const action = `Update to ${shownVersion(updateTo)}`;
  if (offline) return <span className={pill} aria-disabled="true" title={action}>{label}</span>;
  return (
    <a href={href} aria-label={`${label}, ${action}`} title={action}
      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md hover:text-foreground md:min-h-0 md:min-w-0"
      onClick={(event) => {
        event.preventDefault();
        onOpen(href);
      }}>
      <span className={pill}>{label}</span>
    </a>
  );
}
