import { formatSemver, parseSemver } from '@relay-v3/contract';
import { Menu, Settings } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { RelayLogo } from '../ui/relay-logo';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '../ui/sheet';
import { HeaderSlotOutlet, HeaderSlotProvider } from './header-slot';
import { homeHref, PROJECT_NAV, projectHref, settingsHref, type AppLocation, type ProjectScreen } from './nav';

interface AppShellProps {
  readonly location: AppLocation;
  /** The context switcher, given by the app so the shell stays free of data. */
  readonly contextSwitcher: ReactNode;
  /** The project screens with news the owner has not read, each marked with a dot; given by the app, like the switcher. */
  readonly unreadScreens?: ReadonlySet<ProjectScreen>;
  /** The running Relay's version, once the `server` view has it. */
  readonly version: string | null;
  /** The newer version the owner can update to, if any. */
  readonly updateTo: string | null;
  /** Where the Settings gear returns to while Settings is open; given by the app, which knows where Settings was opened from. */
  readonly settingsCloseHref: string;
  readonly children: ReactNode;
}

const NONE: ReadonlySet<ProjectScreen> = new Set();

/** `3.20.0` as `v3.20.0`; a version that is not semver is shown as it is. */
export const shownVersion = (version: string): string => {
  const semver = parseSemver(version);
  return semver === null ? version : formatSemver(semver);
};

/**
 * Relay's frame: a slim top bar on every screen (Home link, context switcher, a middle slot a screen can fill on a desktop, Settings), and only inside a project a
 * left sidebar of its pages (on a phone, a drawer behind the menu button). Home and Settings get the whole width. The
 * page column never sets a width of its own, so at 390 px nothing scrolls sideways.
 */
export function AppShell({ location, contextSwitcher, unreadScreens = NONE, version, updateTo, settingsCloseHref, children }: AppShellProps) {
  const project = location.kind === 'project' ? location : null;
  const fromProjectId = project?.projectId ?? (location.kind === 'settings' ? location.fromProjectId : null);
  const nav = project === null ? null : { projectId: project.projectId, screen: project.screen, unreadScreens, version, updateTo };
  return (
    <HeaderSlotProvider>
      <div className="flex h-full min-w-0 flex-col">
        <header className="flex h-13 shrink-0 items-center gap-1.5 border-b bg-sidebar px-1.5 text-sidebar-foreground md:pl-0 md:pr-2.5">
          {/* On a desktop in a project this column is as wide as the sidebar below, so the two share one seam. */}
          <div className={cn('flex h-full min-w-0 items-center gap-1.5 md:pl-2.5', nav !== null && 'md:w-56 md:shrink-0 md:border-r md:border-sidebar-border md:pr-2.5')}>
            {nav !== null && <ProjectMenu {...nav} />}
            <a href={homeHref()} aria-label="Relay home" className="grid size-9 shrink-0 place-items-center rounded-full outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring">
              <RelayLogo className="size-6" />
            </a>
            <div className="min-w-0 max-w-[150px] md:max-w-[220px]">{contextSwitcher}</div>
          </div>
          <HeaderSlotOutlet className="md:px-2" />
          <SettingsLink fromProjectId={fromProjectId} closeHref={location.kind === 'settings' ? settingsCloseHref : null} updateAvailable={updateTo !== null} />
        </header>
        <div className="flex min-h-0 min-w-0 flex-1">
          {nav !== null && (
            <aside aria-label="Sidebar" className="hidden w-56 shrink-0 border-r bg-sidebar text-sidebar-foreground md:flex">
              <ProjectNav {...nav} />
            </aside>
          )}
          <main className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto">{children}</main>
        </div>
      </div>
    </HeaderSlotProvider>
  );
}

/** On a phone, the project's pages in a drawer behind the menu button, dotted while any page is unread. */
function ProjectMenu(props: ProjectNavProps) {
  const [open, setOpen] = useState(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Open project menu" className="relative text-muted-foreground md:hidden">
          <Menu />
          {props.unreadScreens.size > 0 && <span aria-label="Unread" className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary" />}
        </Button>
      </SheetTrigger>
      <SheetContent side="left" className="gap-0 bg-sidebar p-0 text-sidebar-foreground">
        {/* The header clears the sheet's corner close button so it never sits over the first page link. */}
        <SheetHeader className="border-b border-sidebar-border py-3 pr-12">
          <SheetTitle>Project menu</SheetTitle>
          <SheetDescription className="sr-only">The project's pages</SheetDescription>
        </SheetHeader>
        <ProjectNav {...props} onNavigate={() => setOpen(false)} />
      </SheetContent>
    </Sheet>
  );
}

/** The top bar's one right-hand control: Settings, a toggle that closes it back to where it was opened from; dotted while an update waits. */
function SettingsLink({ fromProjectId, closeHref, updateAvailable }: { readonly fromProjectId: string | null; readonly closeHref: string | null; readonly updateAvailable: boolean }) {
  const open = closeHref !== null;
  return (
    <Button asChild variant="ghost" size="icon" className={cn('relative text-muted-foreground', open && 'bg-sidebar-accent text-primary')}>
      <a href={open ? closeHref : settingsHref('general', fromProjectId)} aria-label={open ? 'Close settings' : 'Settings'} aria-current={open ? 'page' : undefined}>
        <Settings />
        {updateAvailable && <span aria-label="Update available" className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary" />}
      </a>
    </Button>
  );
}

interface ProjectNavProps {
  readonly projectId: string;
  readonly screen: ProjectScreen;
  readonly unreadScreens: ReadonlySet<ProjectScreen>;
  readonly version: string | null;
  readonly updateTo: string | null;
  readonly onNavigate?: () => void;
}

/** The project's pages, then a quiet footer: the running version and, when there is one, the update to take. */
function ProjectNav({ projectId, screen, unreadScreens, version, updateTo, onNavigate }: ProjectNavProps) {
  return (
    <div className="flex h-full w-full flex-col gap-2 overflow-y-auto p-2.5">
      <nav aria-label="Project" className="flex flex-col gap-0.5">
        {PROJECT_NAV.map((item) => {
          const Icon = item.icon;
          const active = item.id === screen;
          return (
            <a
              key={item.id}
              href={projectHref(projectId, item.id)}
              onClick={onNavigate}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'flex h-8.5 items-center gap-2.5 rounded-md px-2.5 text-sm text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring max-md:h-10.5',
                active && 'bg-sidebar-accent font-medium text-sidebar-accent-foreground',
              )}
            >
              <Icon className="size-4" />
              {item.label}
              {unreadScreens.has(item.id) && <span aria-label="Unread" className="ml-auto size-1.5 shrink-0 rounded-full bg-primary" />}
            </a>
          );
        })}
      </nav>
      {version !== null && (
        <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 border-t px-2.5 pt-2.5 pb-1 text-xs text-muted-foreground">
          <span className="font-mono">{shownVersion(version)}</span>
          {updateTo !== null && (
            <a href={settingsHref('server', projectId)} onClick={onNavigate} className="font-medium text-primary underline-offset-4 hover:underline">
              Update to {shownVersion(updateTo)}
            </a>
          )}
        </div>
      )}
    </div>
  );
}
