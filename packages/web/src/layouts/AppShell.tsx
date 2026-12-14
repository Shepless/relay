import { formatSemver, parseSemver } from '@relay-v3/contract';
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { IconButton } from '../components/relay/Button';
import { Icon, type IconName } from '../components/relay/Icon';
import { ContextSwitcher as ContextButton } from '../components/relay/Extras';
import { Monogram } from '../components/relay/Badge';
import { NavDrawer, NavRail, TopBar } from '../components/relay/Shell';
import { AppShell as ShellFrame } from '../components/relay/Templates';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { HeaderSlotOutlet, HeaderSlotProvider, RightRailSlotOutlet } from './header-slot';
import { navigate, PROJECT_NAV, projectHref, SETTINGS_NAV, settingsHref, settingsRootHref, type AppLocation, type ProjectScreen, type SettingsSection } from './nav';

interface AppShellProps {
  readonly location: AppLocation;
  /** The desktop sidebar's top row (the project switcher), given by the app so the shell stays free of data. */
  readonly sidebarHeader: ReactNode;
  /** The name of the project the location is in (or Settings was opened from), for the phone's chip and Back; given by the app, like the switcher. */
  readonly projectTitle?: string | null;
  /** Opens the phone's project switcher sheet, which the app owns. */
  readonly onOpenProjectSwitcher?: (() => void) | undefined;
  /** The project screens with news the owner has not read, each marked with a dot; given by the app, like the switcher. */
  readonly unreadScreens?: ReadonlySet<ProjectScreen>;
  /** The running Relay's version, once the `host` view has it. */
  readonly version: string | null;
  /** The newer version the owner can update to, if any. */
  readonly updateTo: string | null;
  /** Where Settings' Back and Esc return to; given by the app, which knows where Settings was opened from. */
  readonly settingsCloseHref: string;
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

/** The project the place is in, or the one Settings was opened from. */
const projectIdOf = (location: AppLocation): string | null => (location.kind === 'project' ? location.projectId : location.kind === 'settings' ? location.fromProjectId : null);

/** The project pages as the sidebar's three space-separated groups. */
const projectGroups = (unreadScreens: ReadonlySet<ProjectScreen>): NavItem[][] =>
  [0, 1, 2].map((group) => PROJECT_NAV.filter((item) => item.group === group).map((item): NavItem => ({ id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: unreadScreens.has(item.id) })));

const settingsGroup = (updateTo: string | null): NavItem[] =>
  SETTINGS_NAV.map((item): NavItem => ({ id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: item.id === 'server' && updateTo !== null, unreadLabel: 'Update available' }));

/** Whether Escape belongs to something else: a field being typed in, or an open dialog, menu, list or popover. */
const escapeIsTaken = (event: KeyboardEvent): boolean => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return true;
  const active = document.activeElement;
  const typing = (element: Element | null) => element instanceof HTMLElement && (element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName));
  return typing(event.target instanceof Element ? event.target : null) || typing(active) || document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-state="open"][data-slot="popover-content"]') !== null;
};

/** Bare Escape leaves desktop Settings for `closeHref`, unless it is closing something else. */
function useSettingsEscape(active: boolean, closeHref: string): void {
  useEffect(() => {
    if (!active) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !escapeIsTaken(event)) navigate(closeHref);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, closeHref]);
}

/** Whether the phone's drawer is open. Its unmounting (widening past `md`, entering Settings) never reports a close, so losing `available` closes it; else it would reopen on return. */
function useDrawerOpen(available: boolean): readonly [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  if (open && !available) setOpen(false);
  return [open, setOpen];
}

/**
 * Relay's frame: one fixed sidebar on a desktop (the project switcher, the pages of Home's hint, a project or Settings,
 * and System settings with the version pinned below), beside a page-level top bar that holds only the screens' headers.
 * Below `md` the sidebar is a drawer from the left, opened from the bar's menu button beside the project chip; Settings
 * has the bar's Back instead. The page column never sets a width of its own, so at 390 px nothing scrolls sideways.
 */
export function AppShell({ location, sidebarHeader, projectTitle = null, onOpenProjectSwitcher, unreadScreens = NONE, version, updateTo, settingsCloseHref, children }: AppShellProps) {
  const phone = useMediaQuery(BELOW_MD);
  const inSettings = location.kind === 'settings';
  const fromProjectId = projectIdOf(location);
  const [drawerOpen, setDrawerOpen] = useDrawerOpen(phone && !inSettings);
  useSettingsEscape(inSettings && !phone, settingsCloseHref);
  const backLabel = backLabelOf(fromProjectId, projectTitle);
  const footer = <SidebarFooter inSettings={inSettings} touch={phone} version={version} updateTo={updateTo} projectId={fromProjectId} onNavigate={() => setDrawerOpen(false)} />;
  const leading = !phone ? undefined : inSettings ? (location.section === null ? (
    <IconButton icon="arrow-left" label={backLabel} size="touch" onClick={() => navigate(settingsCloseHref)} />
  ) : undefined) : (
    <PhoneLeading menuDot={hasNews(location, unreadScreens, updateTo)} drawerOpen={drawerOpen} projectTitle={location.kind === 'project' ? projectTitle : null} onMenu={() => setDrawerOpen(true)} onProject={() => onOpenProjectSwitcher?.()} />
  );
  return (
    <HeaderSlotProvider>
      <ShellFrame
        className="h-full"
        aside={<RightRailSlotOutlet />}
        topBar={<TopBar leading={leading}><HeaderSlotOutlet /></TopBar>}
        nav={phone ? undefined : <DesktopRail location={location} sidebarHeader={sidebarHeader} unreadScreens={unreadScreens} updateTo={updateTo} backLabel={backLabel} settingsCloseHref={settingsCloseHref} footer={footer} />}
      >
        {/* Until every screen lays out its own scrolling (a template's page), this keeps a tall one reachable. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">{children}</div>
      </ShellFrame>
      {phone && !inSettings && (
        <PhoneDrawer open={drawerOpen} onOpenChange={setDrawerOpen} location={location} projectTitle={projectTitle} unreadScreens={unreadScreens} onOpenProjectSwitcher={onOpenProjectSwitcher} footer={footer} />
      )}
    </HeaderSlotProvider>
  );
}

/** Settings' Back names where it returns: the project it was opened from, else Home. */
const backLabelOf = (fromProjectId: string | null, projectTitle: string | null): string => `Back to ${fromProjectId !== null && projectTitle !== null ? projectTitle : 'Home'}`;

/** Whether anything outside the open page wants the owner: an update, or news on another project page. */
const hasNews = (location: AppLocation, unreadScreens: ReadonlySet<ProjectScreen>, updateTo: string | null): boolean =>
  updateTo !== null || [...unreadScreens].some((screen) => !(location.kind === 'project' && location.screen === screen));

interface SidebarFooterProps {
  readonly inSettings: boolean;
  readonly touch: boolean;
  readonly version: string | null;
  readonly updateTo: string | null;
  readonly projectId: string | null;
  readonly onNavigate: () => void;
}

/** What the sidebar and drawer pin below their pages: System settings, and the running version. */
function SidebarFooter({ inSettings, touch, version, updateTo, projectId, onNavigate }: SidebarFooterProps) {
  return (
    <div className="flex flex-col gap-1">
      <SystemSettingsRow
        active={inSettings}
        updateAvailable={updateTo !== null}
        touch={touch}
        onClick={() => {
          onNavigate();
          if (!inSettings) navigate(touch ? settingsRootHref(projectId) : settingsHref('general', projectId));
        }}
      />
      {version !== null && (
        <div className="px-2.5 pb-1 text-xs text-muted-foreground">
          <VersionLine version={version} updateTo={updateTo} projectId={projectId} onNavigate={onNavigate} />
        </div>
      )}
    </div>
  );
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

interface SystemSettingsRowProps {
  readonly active: boolean;
  readonly updateAvailable: boolean;
  readonly touch: boolean;
  readonly onClick: () => void;
}

/** The pinned System settings entry: the gear, with a dot while an update waits. */
function SystemSettingsRow({ active, updateAvailable, touch, onClick }: SystemSettingsRowProps) {
  return (
    <button
      type="button"
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      className={cn('flex items-center gap-2.5 rounded-md px-2.5 text-left text-sm font-medium transition-colors duration-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary', touch ? 'min-h-12' : 'h-9', active ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:bg-secondary hover:text-foreground')}
    >
      <Icon name="settings" className={active ? 'text-primary' : undefined} />
      <span className="min-w-0 flex-1 truncate">System settings</span>
      {updateAvailable && <span role="img" aria-label="Update available" className="size-1.5 shrink-0 rounded-full bg-primary" />}
      {touch && <Icon name="chevron-right" className="text-muted-foreground" />}
    </button>
  );
}

interface DesktopRailProps {
  readonly location: AppLocation;
  readonly sidebarHeader: ReactNode;
  readonly unreadScreens: ReadonlySet<ProjectScreen>;
  readonly updateTo: string | null;
  readonly backLabel: string;
  readonly settingsCloseHref: string;
  readonly footer: ReactNode;
}

/** The fixed sidebar beside the page: a project's pages, Settings' sections with a Back, or Home's hint. */
function DesktopRail({ location, sidebarHeader, unreadScreens, updateTo, backLabel, settingsCloseHref, footer }: DesktopRailProps) {
  if (location.kind === 'settings') {
    const { section, fromProjectId } = location;
    return (
      <NavRail
        header={sidebarHeader}
        label="Settings"
        backAction={
          <button type="button" onClick={() => navigate(settingsCloseHref)} className="flex h-9 shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm font-medium text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
            <Icon name="arrow-left" />
            <span className="min-w-0 flex-1 truncate">{backLabel}</span>
            <kbd className="rounded-sm border border-border px-1 text-[11px] leading-4">Esc</kbd>
          </button>
        }
        groups={[settingsGroup(updateTo)]}
        activeId={section ?? 'general'}
        onSelect={(id) => goTo(SETTINGS_NAV, id, (next) => settingsHref(next, fromProjectId))}
        footer={footer}
      />
    );
  }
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
  readonly projectId: string | null;
  readonly onNavigate: () => void;
}

/** The running version and, when there is one, the update to take. */
export function VersionLine({ version, updateTo, projectId, onNavigate }: VersionLineProps) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="tabular-nums">{shownVersion(version)}</span>
      {updateTo !== null && (
        <a href={settingsHref('server', projectId)} onClick={onNavigate} className="font-medium text-primary underline-offset-4 hover:underline">
          Update to {shownVersion(updateTo)}
        </a>
      )}
    </span>
  );
}
