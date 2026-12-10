import { Menu } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { RelayLogo } from '../ui/relay-logo';
import { Separator } from '../ui/separator';
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '../ui/sheet';
import { hrefOf, PROJECT_NAV, SYSTEM_NAV, type RouteId } from './nav';

interface AppShellProps {
  readonly route: RouteId;
  /** The Project Selector, given by the app so the shell stays free of data. */
  readonly projectSelector: ReactNode;
  /** The pages with news the owner has not read, each marked with a dot; given by the app, like the selector. */
  readonly unreadRoutes?: ReadonlySet<RouteId>;
  readonly children: ReactNode;
}

const NONE: ReadonlySet<RouteId> = new Set();

/**
 * Relay's frame: one left sidebar (on a phone, a drawer behind the menu button) and the page beside it. The page
 * column never sets a width of its own, so at 390 px nothing scrolls sideways.
 */
export function AppShell({ route, projectSelector, unreadRoutes = NONE, children }: AppShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  return (
    <div className="flex h-full min-w-0">
      <aside aria-label="Sidebar" className="hidden w-64 shrink-0 border-r bg-sidebar text-sidebar-foreground md:flex">
        <SidebarBody route={route} projectSelector={projectSelector} unreadRoutes={unreadRoutes} />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 md:hidden">
          <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Open navigation" className="relative">
                <Menu />
                {unreadRoutes.size > 0 && <span aria-label="Unread" className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary" />}
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="gap-0 bg-sidebar p-0 text-sidebar-foreground md:w-72">
              <SheetTitle className="sr-only">Navigation</SheetTitle>
              <SheetDescription className="sr-only">Projects, their pages and Relay's system pages</SheetDescription>
              <SidebarBody route={route} projectSelector={projectSelector} unreadRoutes={unreadRoutes} onNavigate={() => setDrawerOpen(false)} />
            </SheetContent>
          </Sheet>
          <a href={hrefOf('home')} className="flex items-center gap-2 font-semibold">
            <RelayLogo />
            Relay
          </a>
        </header>
        <main className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto">{children}</main>
      </div>
    </div>
  );
}

interface SidebarBodyProps {
  readonly route: RouteId;
  readonly projectSelector: ReactNode;
  readonly unreadRoutes: ReadonlySet<RouteId>;
  readonly onNavigate?: () => void;
}

function SidebarBody({ route, projectSelector, unreadRoutes, onNavigate }: SidebarBodyProps) {
  return (
    <div className="flex h-full w-full flex-col gap-2 overflow-y-auto p-3">
      <a href={hrefOf('home')} onClick={onNavigate} className="flex items-center gap-2 px-2 py-1 text-base font-semibold tracking-tight">
        <RelayLogo />
        Relay
      </a>
      {projectSelector}
      <nav aria-label="Project" className="flex flex-col gap-0.5">
        {PROJECT_NAV.map((item) => (
          <NavLink key={item.id} item={item} active={route === item.id} unread={unreadRoutes.has(item.id)} onNavigate={onNavigate} />
        ))}
      </nav>
      <div className="flex-1" />
      <Separator />
      <nav aria-label="System" className="flex flex-col gap-0.5 text-muted-foreground">
        {SYSTEM_NAV.map((item) => (
          <NavLink key={item.id} item={item} active={route === item.id} unread={unreadRoutes.has(item.id)} onNavigate={onNavigate} />
        ))}
      </nav>
    </div>
  );
}

interface NavLinkProps {
  readonly item: (typeof PROJECT_NAV)[number] | (typeof SYSTEM_NAV)[number];
  readonly active: boolean;
  readonly unread?: boolean;
  readonly onNavigate: (() => void) | undefined;
}

function NavLink({ item, active, unread = false, onNavigate }: NavLinkProps) {
  const Icon = item.icon;
  return (
    <a
      href={hrefOf(item.id)}
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex h-8 items-center gap-2 rounded-md px-2 text-sm font-medium outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring',
        active && 'bg-sidebar-accent text-sidebar-primary',
      )}
    >
      <Icon className="size-4" />
      {item.label}
      {unread && <span aria-label="Unread" className="ml-auto size-1.5 shrink-0 rounded-full bg-primary" />}
    </a>
  );
}
