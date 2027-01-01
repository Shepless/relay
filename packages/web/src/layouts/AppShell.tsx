import { GlobalInboxPanel, useGlobalInbox, useInboxSlice } from '../components/home/GlobalInboxTile';
import type { HomeInbox, HomeScope } from '../components/home/global-inbox-model';
import { OwnerSurface } from '../components/relay/OwnerSurface';
import { Button } from '../components/relay/Button';
import { createContext, useState, type ComponentProps, type ReactNode } from 'react';
import { HomeCommandBar, HomePhoneHeader } from '../components/home/HomeCommandBar';
import { Icon } from '../components/relay/Icon';
import { NavDrawer, NavGroups, NavRail, TopBar } from '../components/relay/Shell';
import { AppShell as ShellFrame, Sheet } from '../components/relay/Templates';
import { ContextSwitcher } from '../components/ContextSwitcher';
import type { Attention } from '../components/relay/Badge';
import { SettingsDock } from '../components/SettingsDock';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { BELOW_DESKTOP, useMediaQuery } from '../ui/use-media-query';
import { HeaderSlotOutlet, HeaderSlotProvider, RightRailSlotOutlet, useMobileBackAction } from './header-slot';
import { closeSettings, navigate, PROJECT_NAV, projectHref, settingsOverlayHref, type AppLocation, type ProjectScreen } from './nav';
import { NAV_ICON, shownVersion } from './nav-labels';

interface AppShellProps {
  readonly location: AppLocation;
  readonly sidebarHeader?: ReactNode;
  readonly projectChoices?: ComponentProps<typeof ContextSwitcher>['choices'];
  readonly projectTitle?: string | null;
  readonly onOpenQuickSwitcher?: ComponentProps<typeof ContextSwitcher>['onOpenQuickSwitcher'];
  /** The live workspace supplies this even while counts load. Standalone frames without a transport omit it. */
  readonly attention?: ReadonlyMap<string, Attention> | undefined;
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

/** The sidebar's groups, each ruled off from the next: building the software, its supporting pages, then its settings. */
const PROJECT_NAV_GROUPS: readonly (readonly ProjectScreen[])[] = [
  ['lead', 'work', 'architecture', 'releases', 'preview'],
  ['documents', 'triggers', 'efficiency'],
  ['settings'],
];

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

function Navigation({ location, sidebarHeader, projectTitle, projectChoices, onOpenQuickSwitcher, attention, version, updateTo, onReload = null, offline, phone, drawerOpen, setDrawerOpen }: NavigationProps) {
  const close = () => setDrawerOpen(false);
  const project = location.kind === 'project' ? location : null;
  const groups = PROJECT_NAV_GROUPS.map((ids) => PROJECT_NAV.filter((item) => ids.includes(item.id)).map((item): NavItem => ({
    id: item.id, label: item.label, icon: NAV_ICON[item.id], attention: project && item.id === 'lead' ? attention?.get(project.projectId) : undefined,
  }))).filter((items) => items.length > 0);
  const sidebar = {
    header: sidebarHeader ?? (
      <ContextSwitcher
        choices={projectChoices}
        attention={attention}
        projectId={project?.projectId ?? null}
        title={project ? projectTitle ?? 'Project' : 'Home'}
        onNavigate={close}
        onOpenQuickSwitcher={onOpenQuickSwitcher}
        phone={phone}
      />
    ),
    groups: [],
    activeId: '',
    emptyBody: project && <NavGroups groups={groups} compact activeId={project.screen} touch={phone} onSelect={(value) => {
      const item = PROJECT_NAV.find(page => page.id === value);
      if (item) { close(); navigate(projectHref(project.projectId, item.id)); }
    }} />,
    footer: <SidebarFooter location={location} touch={phone} offline={offline} version={version} updateTo={updateTo} onReload={onReload} onNavigate={close} />,
  };
  return phone ? <NavDrawer {...sidebar} open={drawerOpen} onOpenChange={setDrawerOpen} />
    : <NavRail {...sidebar} className="w-[var(--workspace-left)] border-r border-hairline" />;
}

export const ShellInbox = createContext({ open: false, strip: false, trigger: null as ReactNode });

export function AppShell(props: AppShellProps) {
  return 'attention' in props && props.projectChoices
    ? <ConnectedShell {...props} projectChoices={props.projectChoices} />
    : <Frame {...props} />;
}

function placeInboxTrigger(location: AppLocation, trigger: ReactNode) {
  return location.kind === 'project' && location.screen === 'lead'
    ? { leadTrigger: trigger, frameTrigger: null }
    : { leadTrigger: null, frameTrigger: trigger };
}

function ConnectedShell(props: AppShellProps & { projectChoices: NonNullable<AppShellProps['projectChoices']> }) {
  const { location, projectTitle, offline, projectChoices: choices } = props;
  const slice = useInboxSlice();
  const source = useGlobalInbox(choices.projects);
  const { all, entry } = source;
  const [drawer, setDrawer] = useState<{ location: AppLocation; scope: HomeScope } | null>(null);
  // Also close on navigation outside the Inbox, including browser history.
  if (drawer && drawer.location !== location) setDrawer(null);
  const [opening, setOpening] = useState(0);
  const open = (scope: HomeScope) => {
    setOpening(count => count + 1);
    setDrawer({ location, scope });
  };
  const outdated = offline || choices.error !== null || entry.status === 'error' || !!all?.stale.length;
  const trigger = <InboxTrigger all={all} outdated={outdated} expanded={!!drawer} onOpen={() => open('all')} />;
  const { leadTrigger, frameTrigger } = placeInboxTrigger(location, trigger);
  const strip = projectAttentionStrip(all, location, projectTitle, open);
  return (
    <ShellInbox.Provider value={{ open: !!drawer, strip: !!strip, trigger: leadTrigger }}>
      <Frame {...props} trigger={frameTrigger} strip={strip} />
      <Sheet open={!!drawer} onOpenChange={shown => { if (!shown) setDrawer(null); }} title="Inbox" kind="inspector"
        className="max-md:h-[90dvh] md:w-[clamp(28rem,38vw,34rem)] md:max-w-none">
        <div className="min-w-0 px-4 pb-4 md:px-6">
          {choices.error && <OwnerSurface variant="inline" failure={choices.error} />}
          <GlobalInboxPanel key={opening} projects={choices.projects ?? []} source={source} drawerScope={drawer?.scope ?? 'all'} onNavigate={() => setDrawer(null)}
            onOpenSlice={(projectId, sliceId) => { setDrawer(null); slice.open(projectId, sliceId); }} />
        </div>
      </Sheet>
      {slice.drawer}
    </ShellInbox.Provider>
  );
}

function InboxTrigger({ all, outdated, expanded, onOpen }: {
  all: HomeInbox | null;
  outdated: boolean;
  expanded: boolean;
  onOpen: () => void;
}) {
  const count = all && all.rows.length + all.more.reduce((total, row) => total + row.count, 0);
  return (
    <Button size="sm" variant="toolbar" icon="inbox" aria-haspopup="dialog" aria-expanded={expanded}
      aria-label={`Inbox${count === null ? '' : `, ${count} waiting`}${outdated ? ', may be out of date' : ''}`}
      className="gap-1 px-2" onClick={onOpen}>
      <span className="hidden md:inline">Inbox</span>
      <span aria-live="polite" className="rounded-full bg-selection px-1.5 text-xs text-primary tabular-nums">{count ?? (outdated ? '!' : '…')}</span>
    </Button>
  );
}

function projectAttentionStrip(all: HomeInbox | null, location: AppLocation, projectTitle: AppShellProps['projectTitle'], open: (scope: HomeScope) => void) {
  if (!all || location.kind !== 'project') return null;
  const { projectId } = location;
  const local = all.rows.filter(row => row.projectId === projectId);
  const latest = local.reduce<typeof local[number] | undefined>((top, row) =>
    !top || row.item.occurredAt > top.item.occurredAt ? row : top, undefined);
  const waiting = local.length + (all.more.find(row => row.projectId === projectId)?.count ?? 0);
  return waiting > 0 ? (
    <Button variant="ghost" iconRight="chevron-right" onClick={() => open({ projectId })}
      className="h-11 min-w-0 justify-start rounded-none border-b-hairline bg-primary/5 px-3 text-xs text-foreground hover:bg-primary/10 md:h-9 md:px-5">
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
      <span className="truncate">{waiting} waiting in {projectTitle ?? latest?.project ?? 'this project'} · {latest?.item.title ?? 'Open Inbox'}</span>
    </Button>
  ) : null;
}

function Frame({ children, offline = false, projectTitle = null, trigger, strip, ...props }: AppShellProps & { trigger?: ReactNode; strip?: ReactNode }) {
  const { location } = props;
  const phone = useMediaQuery(BELOW_DESKTOP);
  const home = location.kind === 'home';
  const [drawerOpen, setDrawerOpen] = useDrawerOpen(phone && !home);
  return (
    <HeaderSlotProvider>
      <div className="flex h-full min-w-0 bg-background">
        {/* Home has no sidebar or drawer: its bar and page stand in, and `--workspace-left` falls to 0 with no `data-desktop-sidebar`. */}
        {!home && <Navigation {...props} offline={offline} projectTitle={projectTitle} phone={phone} drawerOpen={drawerOpen} setDrawerOpen={setDrawerOpen} />}
        <ShellFrame
          className="min-w-0 flex-1"
          aside={<RightRailSlotOutlet />}
          topBar={<><ShellTopBar {...props} trigger={trigger} offline={offline} phone={phone} drawerOpen={drawerOpen} onMenu={() => setDrawerOpen(true)} />{strip}</>}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">{children}</div>
        </ShellFrame>
      </div>
    </HeaderSlotProvider>
  );
}

type ShellTopBarProps = Omit<NavigationProps, 'setDrawerOpen'> & { readonly trigger: ReactNode; readonly onMenu: () => void };

/** Home brings its own bar (the command bar on desktop, the brand header on a phone, neither with a menu); project screens get the slot bar. */
function ShellTopBar({ trigger, location, attention, updateTo, version, onReload = null, offline, onOpenQuickSwitcher, phone, drawerOpen, onMenu }: ShellTopBarProps) {
  if (location.kind === 'home') {
    const bar = { version, updateTo, offline, onReload, onOpenQuickSwitcher };
    if (phone) return (
      <TopBar>
        <div className={cn('flex min-w-0 flex-1 items-center gap-1.5', !offline && (onReload || updateTo) && 'max-sm:[&>h1]:sr-only')}>
          <HomePhoneHeader {...bar} />
        </div>
        {trigger}
      </TopBar>
    );
    return (
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline bg-sidebar px-4 py-2 [&>header]:contents max-[92rem]:[&_nav]:order-last max-[92rem]:[&_nav]:basis-full">
        <HomeCommandBar location={location} {...bar} />
        {trigger}
      </div>
    );
  }
  const leading = phone ? <PhoneLeading menuDot={hasNews(location, attention, updateTo)} drawerOpen={drawerOpen} onMenu={onMenu} /> : undefined;
  return <TopBar leading={leading}><HeaderSlotOutlet />{trigger}</TopBar>;
}

/** Whether anything outside the open page wants the owner: an update, or High items while away from Lead. */
const hasNews = (location: AppLocation, attention: AppShellProps['attention'], updateTo: string | null): boolean =>
  updateTo !== null || (location.kind === 'project' && location.screen !== 'lead' && (attention?.get(location.projectId)?.high ?? 0) > 0);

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
