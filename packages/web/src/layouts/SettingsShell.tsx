import { ChevronsUpDown } from 'lucide-react';
import { Suspense, useState, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '../ui/sheet';
import { SETTINGS_NAV, settingsHref, type SettingsSection } from './nav';

interface SettingsShellProps {
  readonly section: SettingsSection;
  /** The project Settings was opened from; every section link keeps it. */
  readonly fromProjectId: string | null;
  /** Dots Server & Updates while a newer Relay is waiting. */
  readonly updateAvailable: boolean;
  readonly children: ReactNode;
}

/**
 * Settings as one bordered master–detail panel, the Roadmap's shape: the sections in a tinted rail on the left, the
 * chosen one beside it. On a phone the rail gives way to a sticky switcher naming the section, picking another from a
 * bottom sheet. CSS alone switches the two, so the section renders once. The section's lazy chunk suspends here, in the
 * right pane, so the rail never blanks while another section loads.
 */
export function SettingsShell({ section, fromProjectId, updateAvailable, children }: SettingsShellProps) {
  const [picking, setPicking] = useState(false);
  const label = SETTINGS_NAV.find((item) => item.id === section)?.label ?? section;
  return (
    <div className="w-full px-3 pb-6 md:flex md:h-full md:min-h-0 md:flex-col md:px-5 md:py-4">
      <div className="sticky top-0 z-10 -mx-3 mb-3 border-b border-border bg-background/95 px-3 py-2 backdrop-blur md:hidden">
        <Sheet open={picking} onOpenChange={setPicking}>
          <SheetTrigger asChild>
            <Button variant="outline" aria-label={`Switch settings section: ${label}`} className="h-auto min-h-11 w-full cursor-pointer justify-between text-sm font-semibold">
              {label}
              <ChevronsUpDown className="text-muted-foreground" />
            </Button>
          </SheetTrigger>
          <SheetContent side="bottom" className="gap-3">
            <SheetHeader className="pb-0">
              <SheetTitle>Settings</SheetTitle>
              <SheetDescription className="sr-only">Pick the settings section to show.</SheetDescription>
            </SheetHeader>
            <SectionLinks section={section} fromProjectId={fromProjectId} updateAvailable={updateAvailable} onNavigate={() => setPicking(false)} className="px-4" />
          </SheetContent>
        </Sheet>
      </div>
      <div className="min-w-0 md:grid md:min-h-0 md:flex-1 md:grid-cols-[220px_minmax(0,1fr)] md:overflow-hidden md:rounded-[14px] md:border md:border-border">
        <nav aria-label="Settings" className="hidden flex-col border-r border-border bg-card/25 p-2.5 md:flex md:overflow-y-auto">
          <p className="px-2.5 pb-1.5 text-[11px] font-semibold tracking-[.06em] text-muted-foreground uppercase">Settings</p>
          <SectionLinks section={section} fromProjectId={fromProjectId} updateAvailable={updateAvailable} />
        </nav>
        <section aria-label={label} className="min-w-0 md:overflow-y-auto">
          <Suspense fallback={null}>{children}</Suspense>
        </section>
      </div>
    </div>
  );
}

interface SectionLinksProps extends Omit<SettingsShellProps, 'children'> {
  readonly onNavigate?: () => void;
  readonly className?: string;
}

function SectionLinks({ section, fromProjectId, updateAvailable, onNavigate, className }: SectionLinksProps) {
  return (
    <div className={cn('flex flex-col gap-0.5', className)}>
      {SETTINGS_NAV.map((item) => {
        const Icon = item.icon;
        const active = item.id === section;
        return (
          <a
            key={item.id}
            href={settingsHref(item.id, fromProjectId)}
            onClick={onNavigate}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex h-9 items-center gap-2.5 rounded-lg border border-transparent px-2.5 text-sm text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring/60 max-md:h-10.5',
              active && 'border-input bg-card font-medium text-foreground',
            )}
          >
            <Icon className="size-4" />
            {item.label}
            {item.id === 'server' && updateAvailable && <span aria-label="Update available" className="ml-auto size-1.5 shrink-0 rounded-full bg-primary" />}
          </a>
        );
      })}
    </div>
  );
}
