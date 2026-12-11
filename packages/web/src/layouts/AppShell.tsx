import { formatSemver, parseSemver } from '@relay-v3/contract';
import { useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { Monogram } from '../components/relay/Badge';
import { Icon, type IconName } from '../components/relay/Icon';
import { PickRow } from '../components/relay/Mobile';
import { NavRail, TabBar, TopBar } from '../components/relay/Shell';
import { AppShell as ShellFrame, Sheet } from '../components/relay/Templates';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { HeaderSlotOutlet, HeaderSlotProvider } from './header-slot';
import { navigate, PROJECT_NAV, projectHref, SETTINGS_NAV, settingsHref, type AppLocation, type ProjectScreen, type SettingsSection } from './nav';

interface AppShellProps {
  readonly location: AppLocation;
  /** The brand column's context switcher, given by the app so the shell stays free of data. */
  readonly contextSwitcher: ReactNode;
  /** The name of the project the location is in, for the phone's More sheet; given by the app, like the switcher. */
  readonly projectTitle?: string | null;
  /** The project screens with news the owner has not read, each marked with a dot; given by the app, like the switcher. */
  readonly unreadScreens?: ReadonlySet<ProjectScreen>;
  /** The running Relay's version, once the `host` view has it. */
  readonly version: string | null;
  /** The newer version the owner can update to, if any. */
  readonly updateTo: string | null;
  /** Where the Settings gear returns to while Settings is open; given by the app, which knows where Settings was opened from. */
  readonly settingsCloseHref: string;
  readonly children: ReactNode;
}

type NavItem = ComponentProps<typeof NavRail>['items'][number];

const NONE: ReadonlySet<ProjectScreen> = new Set();

/** The glyph of each page; `nav.ts` names the pages, the rail and tab bar draw them from the Relay icon set. */
export const NAV_ICON: Readonly<Record<ProjectScreen | SettingsSection, IconName>> = {
  lead: 'messages-square', work: 'square-kanban', releases: 'rocket', preview: 'monitor-play', triggers: 'zap', documents: 'file-text', efficiency: 'gauge', settings: 'settings',
  general: 'sliders-horizontal', subscriptions: 'key-round', integrations: 'plug', workflows: 'workflow', server: 'server',
};

/** The tab bar's own pages; the rest of the project's pages sit behind its fourth slot. */
const TAB_COUNT = 3;
const TAB_SCREENS = PROJECT_NAV.slice(0, TAB_COUNT);
const MORE_SCREENS = PROJECT_NAV.slice(TAB_COUNT);

/** `3.20.0` as `v3.20.0`; a version that is not semver is shown as it is. */
export const shownVersion = (version: string): string => {
  const semver = parseSemver(version);
  return semver === null ? version : formatSemver(semver);
};

/** The software keyboard is up when it takes this much of the layout viewport (a URL bar collapsing is far less). */
const KEYBOARD_PX = 150;

const subscribeToViewport = (onChange: () => void) => {
  window.visualViewport?.addEventListener('resize', onChange);
  return () => window.visualViewport?.removeEventListener('resize', onChange);
};
const keyboardCoversScreen = () => window.visualViewport != null && window.innerHeight - window.visualViewport.height * (window.visualViewport.scale ?? 1) > KEYBOARD_PX;

/** Whether a phone's software keyboard covers the screen, from the visual viewport shrinking; false where there is none (desktop, tests). */
const useKeyboardOpen = (): boolean => useSyncExternalStore(subscribeToViewport, keyboardCoversScreen, () => false);

/** Whether the phone's More sheet is open. Its unmounting (leaving the project, widening past `md`) never reports a close, so losing `available` closes it; else it would reopen on return. */
function useMoreOpen(available: boolean): readonly [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  if (open && !available) setOpen(false);
  return [open, setOpen];
}

/** The project the place is in, or the one Settings was opened from. */
const projectIdOf = (location: AppLocation): string | null => (location.kind === 'project' ? location.projectId : location.kind === 'settings' ? location.fromProjectId : null);

/** The brand column: 44 px on a phone, as wide as the rail beside a project or Settings page, free on Home. */
const brandWidthOf = (phone: boolean, location: AppLocation): NonNullable<ComponentProps<typeof TopBar>['brandWidth']> => (phone ? 'compact' : location.kind === 'home' ? 'free' : 'rail');

/**
 * Relay's frame: a top bar on every screen (brand and context switcher, the screens' headers in the middle, Settings),
 * and beside the page the rail of the place: a project's eight pages, or Settings' five. Home has no rail. Below `md`
 * the rail gives way to a tab bar in a project (Lead, Work, Releases and a fourth slot for the rest), and Settings' sections
 * to a picker in its page header. The page column never sets a width of its own, so at 390 px nothing scrolls sideways.
 */
export function AppShell({ location, contextSwitcher, projectTitle = null, unreadScreens = NONE, version, updateTo, settingsCloseHref, children }: AppShellProps) {
  const phone = useMediaQuery(BELOW_MD);
  const keyboardOpen = useKeyboardOpen();
  const inSettings = location.kind === 'settings';
  const project = location.kind === 'project' ? location : null;
  const fromProjectId = projectIdOf(location);
  const [moreOpen, setMoreOpen] = useMoreOpen(phone && project !== null);
  const versionLine = version === null ? null : <VersionLine version={version} updateTo={updateTo} projectId={fromProjectId} onNavigate={() => setMoreOpen(false)} />;
  return (
    <HeaderSlotProvider>
      <ShellFrame
        className="h-full"
        topBar={
          <TopBar
            brand={contextSwitcher}
            brandWidth={brandWidthOf(phone, location)}
            settingsOpen={inSettings}
            updateAvailable={updateTo !== null}
            onSettings={() => navigate(inSettings ? settingsCloseHref : settingsHref('general', fromProjectId))}
          >
            <HeaderSlotOutlet />
          </TopBar>
        }
        nav={phone ? undefined : <DesktopRail location={location} unreadScreens={unreadScreens} updateTo={updateTo} footer={versionLine} />}
        tabBar={phone && project !== null && !keyboardOpen ? <ProjectTabs project={project} unreadScreens={unreadScreens} onMore={() => setMoreOpen(true)} /> : undefined}
      >
        {/* Until every screen lays out its own scrolling (a template's page), this keeps a tall one reachable. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">{children}</div>
      </ShellFrame>
      {phone && project !== null && <MoreSheet project={project} projectTitle={projectTitle} unreadScreens={unreadScreens} open={moreOpen} onOpenChange={setMoreOpen} footer={versionLine} />}
    </HeaderSlotProvider>
  );
}

interface DesktopRailProps {
  readonly location: AppLocation;
  readonly unreadScreens: ReadonlySet<ProjectScreen>;
  readonly updateTo: string | null;
  readonly footer: ReactNode;
}

/** The flush rail beside the page: a project's pages, or Settings' sections; Home has none. */
function DesktopRail({ location, unreadScreens, updateTo, footer }: DesktopRailProps) {
  if (location.kind === 'project') {
    const { projectId, screen } = location;
    const items = PROJECT_NAV.map((item): NavItem => ({ id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: unreadScreens.has(item.id) }));
    return <NavRail items={items} activeId={screen} footer={footer} onSelect={(id) => goTo(PROJECT_NAV, id, (next) => projectHref(projectId, next))} />;
  }
  if (location.kind !== 'settings') return null;
  const { section, fromProjectId } = location;
  const items = SETTINGS_NAV.map((item): NavItem => ({ id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: item.id === 'server' && updateTo !== null }));
  return <NavRail items={items} activeId={section} label="Settings" onSelect={(id) => goTo(SETTINGS_NAV, id, (next) => settingsHref(next, fromProjectId))} />;
}

interface MoreSheetProps {
  readonly project: Extract<AppLocation, { readonly kind: 'project' }>;
  readonly projectTitle: string | null;
  readonly unreadScreens: ReadonlySet<ProjectScreen>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly footer: ReactNode;
}

/** The phone's picker for the project's pages that are not tabs, headed by the project, with the version at the foot. */
function MoreSheet({ project, projectTitle, unreadScreens, open, onOpenChange, footer }: MoreSheetProps) {
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      kind="picker"
      side="bottom"
      title={
        <span className="flex items-center gap-2">
          {projectTitle !== null && <Monogram name={projectTitle} />}
          {projectTitle ?? 'More'}
        </span>
      }
    >
      {MORE_SCREENS.map((item) => (
        <PickRow
          key={item.id}
          selected={item.id === project.screen}
          onClick={() => {
            onOpenChange(false);
            navigate(projectHref(project.projectId, item.id));
          }}
          leading={<Icon name={NAV_ICON[item.id]} size={18} className="text-muted-foreground" />}
          trailing={
            <>
              {unreadScreens.has(item.id) && item.id !== project.screen && <span role="img" aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
              <Icon name="chevron-right" className="text-muted-foreground" />
            </>
          }
        >
          {item.label}
        </PickRow>
      ))}
      {footer !== null && <div className="mt-1 border-t border-border px-4 pt-3 pb-5 text-xs text-muted-foreground">{footer}</div>}
    </Sheet>
  );
}

/** Goes to the page the rail named; `id` is one of `items`' own, so the lookup always finds it. */
function goTo<Id extends string>(items: readonly { readonly id: Id }[], id: string, hrefOf: (id: Id) => string): void {
  const item = items.find((each) => each.id === id);
  if (item !== undefined) navigate(hrefOf(item.id));
}

interface ProjectTabsProps {
  readonly project: Extract<AppLocation, { readonly kind: 'project' }>;
  readonly unreadScreens: ReadonlySet<ProjectScreen>;
  readonly onMore: () => void;
}

/** A phone's tab bar: Lead, Work, Releases, and a fourth slot that is More, or names the page open from it (tapping that opens More too). */
function ProjectTabs({ project, unreadScreens, onMore }: ProjectTabsProps) {
  const inMore = MORE_SCREENS.find((item) => item.id === project.screen);
  const tabs = TAB_SCREENS.map((item): NavItem => ({ id: item.id, label: item.label, icon: NAV_ICON[item.id], unread: unreadScreens.has(item.id) }));
  const fourth: NavItem =
    inMore === undefined
      ? { id: 'more', label: 'More', icon: 'menu', unread: MORE_SCREENS.some((item) => unreadScreens.has(item.id)) }
      : { id: inMore.id, label: inMore.id === 'settings' ? 'Settings' : inMore.label, icon: NAV_ICON[inMore.id] };
  return <TabBar items={[...tabs, fourth]} activeId={project.screen} onSelect={(id) => (id === fourth.id ? onMore() : goTo(TAB_SCREENS, id, (screen) => projectHref(project.projectId, screen)))} />;
}

interface VersionLineProps {
  readonly version: string;
  readonly updateTo: string | null;
  readonly projectId: string | null;
  readonly onNavigate: () => void;
}

/** The running version and, when there is one, the update to take. */
function VersionLine({ version, updateTo, projectId, onNavigate }: VersionLineProps) {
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
