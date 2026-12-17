import { formatSemver, parseSemver } from '@relay-v3/contract';
import { Fragment, useState, type ComponentProps, type ReactNode } from 'react';
import { Icon, type IconName } from '../components/relay/Icon';
import { ContextSwitcher as ContextButton } from '../components/relay/Extras';
import { Monogram } from '../components/relay/Badge';
import { NavDrawer, NavRail, TopBar } from '../components/relay/Shell';
import { AppShell as ShellFrame } from '../components/relay/Templates';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { HeaderSlotOutlet, HeaderSlotProvider, RightRailSlotOutlet } from './header-slot';
import { closeSettings, navigate, PROJECT_NAV, projectHref, SETTINGS_NAV, settingsOverlayHref, type AppLocation, type ProjectScreen, type SettingsSection } from './nav';

interface AppShellProps {
  readonly location: AppLocation;
  /** The desktop sidebar's top row (the project switcher), given by the app so the shell stays free of data. */
  readonly sidebarHeader: ReactNode;
  /** The name of the project the location is in, for the phone's chip; given by the app, like the switcher. */
  readonly projectTitle?: string | null;
  /** Opens the phone's project switcher sheet, which the app owns. */
  readonly onOpenProjectSwitcher?: (() => void) | undefined;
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

/** The glyph of each page; `nav.ts` names the pages, the sidebar and drawer draw them from the Relay icon set. The gear is System settings' alone. */
export const NAV_ICON: Readonly<Record<ProjectScreen | SettingsSection, IconName>> = {
  lead: 'messages-square', work: 'square-kanban', releases: 'rocket', preview: 'monitor-play', triggers: 'zap', documents: 'file-text', efficiency: 'gauge', settings: 'wrench',
  general: 'sliders-horizontal', subscriptions: 'key-round', connections: 'plug', workflows: 'workflow', server: 'server',
};

/** `3.20.0` as `v3.20.0`; a version that is not semver is shown as it is. */
export const shownVersion = (version: string): string => {
  const semver = parseSemver(version);
  return semver === null ? version : formatSemver(semver);
};

/** The project pages as the sidebar's three space-separated groups. */
const projectGroups = (unreadScreens: ReadonlySet<ProjectScreen>): NavItem[][] =>
  [0, 1, 2].map((group) => PROJECT_NAV.filter((item) => item.group === group).map((item): NavItem => ({ id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: unreadScreens.has(item.id) })));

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
export function AppShell({ location, sidebarHeader, projectTitle = null, onOpenProjectSwitcher, unreadScreens = NONE, version, updateTo, offline = false, children }: AppShellProps) {
  const phone = useMediaQuery(BELOW_MD);
  const [drawerOpen, setDrawerOpen] = useDrawerOpen(phone);
  const footer = <SidebarFooter location={location} touch={phone} offline={offline} version={version} updateTo={updateTo} onNavigate={() => setDrawerOpen(false)} />;
  const leading = phone ? (
    <PhoneLeading menuDot={hasNews(location, unreadScreens, updateTo)} drawerOpen={drawerOpen} projectTitle={location.kind === 'project' ? projectTitle : null} onMenu={() => setDrawerOpen(true)} onProject={() => onOpenProjectSwitcher?.()} />
  ) : undefined;
  return (
    <HeaderSlotProvider>
      <ShellFrame
        className="h-full"
        aside={<RightRailSlotOutlet />}
        topBar={<TopBar leading={leading}><HeaderSlotOutlet /></TopBar>}
        nav={phone ? undefined : <DesktopRail location={location} sidebarHeader={sidebarHeader} unreadScreens={unreadScreens} footer={footer} />}
      >
        {/* Until every screen lays out its own scrolling (a template's page), this keeps a tall one reachable. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">{children}</div>
      </ShellFrame>
      {phone && (
        <PhoneDrawer open={drawerOpen} onOpenChange={setDrawerOpen} location={location} projectTitle={projectTitle} unreadScreens={unreadScreens} onOpenProjectSwitcher={onOpenProjectSwitcher} footer={footer} />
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
    <div data-settings-dock className={cn('flex flex-col gap-1.5', !touch && 'pointer-events-auto')}>
      <SettingsDock activeSection={activeSection} touch={touch} offline={offline} updateAvailable={updateTo !== null} onPick={(id) => (activeSection === id ? close() : go(settingsOverlayHref(location, id)))} />
      {version !== null && (
        <div className="px-1 text-xs text-muted-foreground">
          <VersionLine version={version} updateTo={updateTo} offline={offline} href={settingsOverlayHref(location, 'server', 'updates')} onOpen={go} />
        </div>
      )}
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

/** One icon per System settings area, in `SETTINGS_NAV`'s order; the open one is underlined, and Server & Updates is dotted while an update waits. Phones get 44 px targets and no tooltips. */
function SettingsDock({ activeSection, touch, offline, updateAvailable, onPick }: SettingsDockProps) {
  const toolbar = (
    <div role="toolbar" aria-label="System settings" className="flex items-center justify-between gap-0.5">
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
              'relative grid place-items-center rounded-md text-muted-foreground transition-colors duration-100 hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted-foreground',
              touch ? 'size-11' : 'size-9',
              active && 'bg-secondary text-primary after:pointer-events-none after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-primary',
            )}
          >
            <Icon name={NAV_ICON[item.id]} size={touch ? 18 : 16} />
            {item.id === 'server' && updateAvailable && !offline && <span aria-hidden="true" className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary ring-2 ring-sidebar" />}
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

interface PhoneDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly location: AppLocation;
  readonly projectTitle: string | null;
  readonly unreadScreens: ReadonlySet<ProjectScreen>;
  readonly onOpenProjectSwitcher: (() => void) | undefined;
  readonly footer: ReactNode;
}

/** The phone's sidebar: a project's pages (Home has a hint), opened from the bar; choosing anything closes it first. */
function PhoneDrawer({ open, onOpenChange, location, projectTitle, unreadScreens, onOpenProjectSwitcher, footer }: PhoneDrawerProps) {
  const project = location.kind === 'project' ? location : null;
  return (
    <NavDrawer
      open={open}
      onOpenChange={onOpenChange}
      header={
        <DrawerSwitcher
          projectTitle={project === null ? null : projectTitle}
          onClick={() => {
            onOpenChange(false);
            onOpenProjectSwitcher?.();
          }}
        />
      }
      groups={project === null ? [] : projectGroups(unreadScreens)}
      activeId={project?.screen ?? ''}
      onSelect={(id) => {
        onOpenChange(false);
        if (project !== null) goTo(PROJECT_NAV, id, (screen) => projectHref(project.projectId, screen));
      }}
      emptyBody={HOME_HINT}
      footer={footer}
    />
  );
}

/** The drawer's top row: the project (or "All projects" on Home), opening the app's project switcher. */
function DrawerSwitcher({ projectTitle, onClick }: { readonly projectTitle: string | null; readonly onClick: () => void }) {
  return projectTitle === null ? <ContextButton label="All projects" aria-label="Switch project" onClick={onClick} /> : <ContextButton project={projectTitle} label={projectTitle} aria-label="Switch project" onClick={onClick} />;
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
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`Switch project: ${projectTitle}`}
          onClick={onProject}
          className="flex h-9 max-w-36 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-sm font-medium text-foreground hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        >
          <Monogram name={projectTitle} />
          <span className="min-w-0 flex-1 truncate">{projectTitle}</span>
          <Icon name="chevron-down" size={14} className="text-muted-foreground" />
        </button>
      )}
    </>
  );
}

interface DesktopRailProps {
  readonly location: AppLocation;
  readonly sidebarHeader: ReactNode;
  readonly unreadScreens: ReadonlySet<ProjectScreen>;
  readonly footer: ReactNode;
}

/** The fixed sidebar beside the page: a project's pages, or Home's hint. */
function DesktopRail({ location, sidebarHeader, unreadScreens, footer }: DesktopRailProps) {
  if (location.kind === 'project') {
    const { projectId, screen } = location;
    return <NavRail header={sidebarHeader} groups={projectGroups(unreadScreens)} activeId={screen} onSelect={(id) => goTo(PROJECT_NAV, id, (next) => projectHref(projectId, next))} footer={footer} />;
  }
  return <NavRail header={sidebarHeader} groups={[]} activeId="" emptyBody={HOME_HINT} footer={footer} />;
}

/** Goes to the page the sidebar named; `id` is one of `items`' own, so the lookup always finds it. */
function goTo<Id extends string>(items: readonly { readonly id: Id }[], id: string, hrefOf: (id: Id) => string): void {
  const item = items.find((each) => each.id === id);
  if (item !== undefined) navigate(hrefOf(item.id));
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
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="tabular-nums">{shownVersion(version)}</span>
      {updateTo !== null && (offline ? (
        <span aria-disabled="true">Update to {shownVersion(updateTo)}</span>
      ) : (
        <a
          href={href}
          onClick={(event) => {
            event.preventDefault();
            onOpen(href);
          }}
          className="font-medium text-primary underline-offset-4 hover:underline"
        >
          Update to {shownVersion(updateTo)}
        </a>
      ))}
    </span>
  );
}
