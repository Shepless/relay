import { Suspense, type ReactNode } from 'react';
import { Icon } from '../components/relay/Icon';
import { PickRow } from '../components/relay/Mobile';
import { PageHeader } from '../components/relay/Shell';
import { DrillBar } from '../components/relay/Templates';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { NAV_ICON, VersionLine } from './AppShell';
import { navigate, SETTINGS_NAV, settingsHref, settingsRootHref, type SettingsSection } from './nav';

interface SettingsShellProps {
  /** The section the hash names; null is the Settings root, which is the phone's list of sections. */
  readonly section: SettingsSection | null;
  /** The project Settings was opened from; every section link keeps it. */
  readonly fromProjectId: string | null;
  /** The running Relay's version, once the host is known. */
  readonly version: string | null;
  /** The newer version waiting, which marks Server & Updates in the phone's list. */
  readonly updateTo: string | null;
  readonly children: ReactNode;
}

/**
 * The page side of Settings. On a desktop the sections' rail is `AppShell`'s own flush rail, so this is only the chosen
 * section. On a phone the root (`#/settings`) lists the sections and a tap pushes one (`#/settings/<section>`) under a
 * `DrillBar`; the hash is the only state, so the system Back button steps out of a section. The section's lazy chunk
 * suspends here, so the rail never blanks while another section loads.
 */
export function SettingsShell({ section, fromProjectId, version, updateTo, children }: SettingsShellProps) {
  const phone = useMediaQuery(BELOW_MD);
  if (section === null) return phone ? <SectionList fromProjectId={fromProjectId} version={version} updateTo={updateTo} /> : null;
  const label = SETTINGS_NAV.find((item) => item.id === section)?.label ?? section;
  return (
    <>
      {phone && <DrillBar backLabel="System settings" onBack={() => navigate(settingsRootHref(fromProjectId))} />}
      <section aria-label={label} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Suspense fallback={null}>{children}</Suspense>
      </section>
    </>
  );
}

/** The phone's Settings root: all five sections, the running version below. */
function SectionList({ fromProjectId, version, updateTo }: Omit<SettingsShellProps, 'section' | 'children'>) {
  return (
    <>
      {/* The scope note sits in the body: beside the title it would clip both in a phone's narrow TopBar. */}
      <PageHeader title="System settings" />
      <p className="m-0 px-4 py-3 text-xs text-muted-foreground">Applies to all projects on this host</p>
      <nav aria-label="Settings sections" className="flex flex-col">
        {SETTINGS_NAV.map((item) => (
          <PickRow
            key={item.id}
            onClick={() => navigate(settingsHref(item.id, fromProjectId))}
            leading={<Icon name={NAV_ICON[item.id]} size={18} className="text-muted-foreground" />}
            trailing={
              <>
                {item.id === 'server' && updateTo !== null && <span role="img" aria-label="Update available" className="size-1.5 rounded-full bg-primary" />}
                <Icon name="chevron-right" className="text-muted-foreground" />
              </>
            }
          >
            {item.label}
          </PickRow>
        ))}
      </nav>
      {version !== null && (
        <div className="px-4 py-3 text-xs text-muted-foreground">
          <VersionLine version={version} updateTo={updateTo} projectId={fromProjectId} onNavigate={() => undefined} />
        </div>
      )}
    </>
  );
}
