import { formatSemver, parseSemver } from '@relay-v3/contract';
import { Fragment, useState, type ComponentProps, type ReactNode } from 'react';
import { Icon, type IconName } from '../components/relay/Icon';
import { ContextSwitcher as ContextButton, Skeleton } from '../components/relay/Extras';
import { NavDrawer, NavGroups, NavRail, TopBar } from '../components/relay/Shell';
import { AppShell as ShellFrame } from '../components/relay/Templates';
import { Button, IconButton } from '../components/relay/Button';
import type { ViewValue } from '../transport/ws';
import { RelayLogo } from '../ui/relay-logo';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { useMediaQuery } from '../ui/use-media-query';
import { HeaderSlotOutlet, HeaderSlotProvider, RightRailSlotOutlet } from './header-slot';
import { closeSettings, homeHref, navigate, PROJECT_NAV, projectHref, SETTINGS_NAV, settingsOverlayHref, type AppLocation, type ProjectScreen, type SettingsSection } from './nav';

interface AppShellProps {
  readonly location: AppLocation;
  readonly sidebarHeader?: ReactNode;
  readonly projectChoices?: ProjectChoicesProps;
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

const TREE_KEY = 'relay.projectTree.collapsed';

function useTreeCollapse() {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(TREE_KEY) === 'true'; }
    catch { return false; }
  });
  return [collapsed, () => {
    setCollapsed(!collapsed);
    try { localStorage.setItem(TREE_KEY, String(!collapsed)); }
    catch { /* Storage denied. Keep the choice for this session. */ }
  }] as const;
}

/** Whether the phone's drawer is open. Its unmounting (widening to desktop) never reports a close, so losing `available` closes it; else it would reopen on return. */
function useDrawerOpen(available: boolean): readonly [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  if (open && !available) setOpen(false);
  return [open, setOpen];
}

interface NavigationProps extends Omit<AppShellProps, 'children' | 'projectTitle'> {
  phone: boolean;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
}

function Navigation({ location, sidebarHeader, projectChoices, onOpenQuickSwitcher, unreadScreens = NONE, version, updateTo, offline = false, phone, drawerOpen, setDrawerOpen }: NavigationProps) {
  const [collapsed, toggle] = useTreeCollapse();
  const close = () => setDrawerOpen(false);
  const project = location.kind === 'project' ? location : null;
  const rails = { location, touch: phone, offline, version, updateTo, onNavigate: close };
  const host = <HostRail {...rails} expand={collapsed ? toggle : undefined} search={onOpenQuickSwitcher} />;
  const [listed, setListed] = useState(true);
  const tree = {
    header: sidebarHeader ?? <TreeHeader listed={listed} onList={() => setListed(!listed)} touch={phone} toggle={toggle} close={close} />,
    groups: [],
    activeId: '',
    emptyBody: listed && <ProjectTree choices={projectChoices} project={project} unread={unreadScreens} touch={phone} close={close} />,
    footer: <TreeFooter {...rails} />,
  };
  if (phone) return <NavDrawer {...tree} host={host} open={drawerOpen} onOpenChange={setDrawerOpen} />;
  return <>{host}{!collapsed && <NavRail {...tree} className="w-[var(--project-tree-width)]" />}</>;
}

export function AppShell({ children, projectTitle = null, ...props }: AppShellProps) {
  const { location, unreadScreens = NONE, updateTo, onOpenQuickSwitcher } = props;
  const phone = useMediaQuery('(max-width: 999px)');
  const [drawerOpen, setDrawerOpen] = useDrawerOpen(phone);
  const leading = phone ? (
    <PhoneLeading menuDot={hasNews(location, unreadScreens, updateTo)} drawerOpen={drawerOpen} projectTitle={location.kind === 'project' ? projectTitle : null} onMenu={() => setDrawerOpen(true)} onProject={() => onOpenQuickSwitcher?.()} />
  ) : undefined;
  return (
    <HeaderSlotProvider>
      <div className="flex h-full min-w-0 bg-frame">
        <Navigation {...props} phone={phone} drawerOpen={drawerOpen} setDrawerOpen={setDrawerOpen} />
        <ShellFrame
          className="min-w-0 flex-1 md:m-2 md:rounded-xl md:border md:border-hairline"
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
  readonly onNavigate: () => void;
}

function HostRail({ location, touch, offline, updateTo, onNavigate, expand, search }: RailProps & {
  expand: (() => void) | undefined;
  search: (() => void) | undefined;
}) {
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
    <aside aria-label="Host" data-desktop-rails={touch ? undefined : expand ? 'host' : 'both'}
      className="flex w-[var(--host-rail-width)] shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-hairline py-2 text-muted-foreground">
      <Button variant="ghost" aria-label="Home" title="Home" aria-current={location.kind === 'home' ? 'page' : undefined}
        className="size-11 shrink-0 cursor-pointer p-0" onClick={() => { onNavigate(); navigate(homeHref()); }}>
        <RelayLogo className="size-7" />
      </Button>
      <Button variant="ghost" aria-label="Quick switcher" title="Search ⌘K" aria-haspopup="dialog" disabled={!search}
        className="size-11 shrink-0 cursor-pointer flex-col gap-0 p-0" onClick={() => { onNavigate(); search?.(); }}>
        <Icon name="search" size={18} />
        {!touch && <kbd className="font-sans text-[10px]">⌘K</kbd>}
      </Button>
      {!touch && expand && <IconButton icon="ArrowRight" label="Expand project tree" className="cursor-pointer" onClick={expand} />}
      <div data-settings-dock className={cn('mt-auto pt-3', !touch && 'pointer-events-auto')}>
        <SettingsDock activeSection={activeSection} touch={touch} offline={offline} updateAvailable={updateTo !== null} onPick={(id) => (activeSection === id ? close() : go(settingsOverlayHref(location, id)))} />
      </div>
    </aside>
  );
}

function TreeFooter({ location, offline, version, updateTo, onNavigate }: RailProps) {
  const go = (href: string) => {
    onNavigate();
    navigate(href, { replace: !!location.settings });
  };
  return (
    <div className="flex min-h-10 flex-wrap items-center justify-between gap-1 px-1.5 text-[11px] text-muted-foreground tabular-nums">
      <span aria-live="polite" className="flex items-center gap-1.5">
        <span aria-hidden="true" className={cn('size-1.5 rounded-full', offline ? 'bg-muted-foreground' : 'bg-success')} />
        {offline ? 'Offline' : 'Connected'}
      </span>
      {version !== null && <VersionLine version={version} updateTo={updateTo} offline={offline} href={settingsOverlayHref(location, 'server', 'updates')} onOpen={go} />}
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
    <div role="toolbar" aria-label="System settings" className="grid gap-1">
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
              touch ? 'size-11' : 'size-9',
              active && 'bg-primary/22 text-primary hover:text-primary',
            )}
          >
            <Icon name={DOCK_ICON[item.id]} size={18} />
            {item.id === 'server' && updateAvailable && !offline && <span aria-hidden="true" className="absolute top-1 left-[calc(50%+4px)] size-1.5 rounded-full bg-primary ring-2 ring-sidebar" />}
          </button>
        );
        return touch ? (
          <Fragment key={item.id}>{button}</Fragment>
        ) : (
          <Tooltip key={item.id}>
            <TooltipTrigger asChild>{button}</TooltipTrigger>
            <TooltipContent side="right">{item.label}</TooltipContent>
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
}

function TreeHeader({ listed, onList, touch, toggle, close }: { listed: boolean; onList: () => void; touch: boolean; toggle: () => void; close: () => void }) {
  return (
    <div className="flex w-full items-center text-muted-foreground">
      <Button size={touch ? 'touch' : 'sm'} variant="ghost" iconRight={listed ? "CaretDown" : "CaretRight"} aria-expanded={listed} className="min-w-0 cursor-pointer px-1" onClick={onList}>Your projects</Button>
      <IconButton size={touch ? 'touch' : 'sm'} icon="plus" label="Add project" className="ml-auto cursor-pointer" onClick={() => { close(); navigate(homeHref({ add: '1' })); }} />
      {!touch && <IconButton size="sm" icon="ArrowLeft" label="Collapse project tree" className="cursor-pointer" onClick={toggle} />}
    </div>
  );
}

interface TreeProps {
  choices: ProjectChoicesProps | undefined;
  project: Extract<AppLocation, { kind: 'project' }> | null;
  unread: ReadonlySet<ProjectScreen>;
  touch: boolean;
  close: () => void;
}

function ProjectTree({ choices, project, ...props }: TreeProps) {
  if (!choices?.projects) return choices?.error ? <p role="alert">{choices.error}</p> : <Skeleton className="h-8" />;
  if (!choices.projects.length) return <p role="status" className="p-2 text-muted-foreground">No projects yet</p>;
  return <div>{choices.projects.map(({ projectId, summary }) => (
    <ProjectBranch key={`${projectId}:${project?.projectId === projectId}`} {...props} id={projectId} summary={summary} active={project?.projectId === projectId ? project.screen : null} />
  ))}</div>;
}

type BranchProps = Pick<TreeProps, 'touch' | 'unread' | 'close'> & {
  id: string;
  active: ProjectScreen | null;
  summary: ViewValue<'projects'>['projects'][number]['summary'];
};

function ProjectBranch({ id, summary, active, touch, unread, close }: BranchProps) {
  const selected = active !== null;
  const [expanded, setExpanded] = useState(selected);
  const title = summary.title || id;
  const size = touch ? 'touch' : 'sm';
  const go = (screen: ProjectScreen) => { setExpanded(true); close(); navigate(projectHref(id, screen)); };
  const pages = PROJECT_NAV.map((item): NavItem => ({
    id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: selected && unread.has(item.id),
  }));
  return (
    <div className="mb-1">
      <div className="flex items-center rounded-sm hover:bg-hairline">
        <IconButton size={size} icon={expanded ? 'CaretDown' : 'CaretRight'} label={`${expanded ? 'Collapse' : 'Expand'} ${title}`} aria-expanded={expanded}
          className="cursor-pointer text-muted-foreground" onClick={() => setExpanded(!expanded)} />
        <Button size={size} variant="ghost" className="min-w-0 flex-1 cursor-pointer justify-start px-1" onClick={() => go('lead')}>
          <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-sm bg-secondary text-xs">{title[0]?.toUpperCase()}</span>
          <span className="flex-1 truncate text-left">{title}</span>
          <ProjectCount {...summary} />
        </Button>
      </div>
      {expanded && <div className="pl-3">
        <NavGroups groups={[pages]} nested activeId={active ?? ''} touch={touch} onSelect={(value) => {
          const item = PROJECT_NAV.find(page => page.id === value);
          if (item) go(item.id);
        }} />
      </div>}
    </div>
  );
}

function ProjectCount({ needs, active }: Pick<BranchProps['summary'], 'needs' | 'active'>) {
  if (!needs && !active) return null;
  const label = needs ? `${needs} waiting` : `${active} active`;
  return <span aria-label={label} title={label} className={cn('rounded-sm px-1 text-xs tabular-nums', needs ? 'bg-secondary' : 'text-muted-foreground')}>{needs || active}</span>;
}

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
        className="relative grid size-11 cursor-pointer shrink-0 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
      >
        <Icon name="menu" size={18} />
        {menuDot && <span role="img" aria-label="Needs attention" className="absolute top-2.5 right-2.5 size-1.5 rounded-full bg-primary" />}
      </button>
      {projectTitle !== null && (
        <ContextButton project="Relay" label={projectTitle} aria-haspopup="dialog" aria-label={`Switch project: ${projectTitle}`} onClick={onProject} className="h-11 w-auto max-w-28 cursor-pointer" />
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
  const pill = 'break-all';
  const label = shownVersion(version);
  if (updateTo === null) return <span className={pill}>{label}</span>;
  const action = `Update to ${shownVersion(updateTo)}`;
  if (offline) return <span className={pill} aria-disabled="true" title={action}>{label}</span>;
  return (
    <a href={href} aria-label={`${label}, ${action}`} title={action}
      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md hover:text-foreground min-[1000px]:min-h-0 min-[1000px]:min-w-0"
      onClick={(event) => {
        event.preventDefault();
        onOpen(href);
      }}>
      <span className={pill}>{label}</span>
    </a>
  );
}
