import { Suspense, useState, type ReactNode } from 'react';
import { Icon } from '../components/relay/Icon';
import { PickerTitle, PickRow } from '../components/relay/Mobile';
import { PageHeader } from '../components/relay/Shell';
import { Sheet } from '../components/relay/Templates';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { NAV_ICON } from './AppShell';
import { navigate, SETTINGS_NAV, settingsHref, type SettingsSection } from './nav';

interface SettingsShellProps {
  readonly section: SettingsSection;
  /** The project Settings was opened from; every section link keeps it. */
  readonly fromProjectId: string | null;
  /** Marks Server & Updates in the phone's picker while a newer Relay is waiting. */
  readonly updateAvailable: boolean;
  readonly children: ReactNode;
}

/**
 * The page side of Settings. On a desktop the sections' rail is `AppShell`'s own flush rail, so this is only the chosen
 * section; on a phone the section's name is the top bar's title and opens a picker of the others. The section's lazy
 * chunk suspends here, so the rail never blanks while another section loads.
 */
export function SettingsShell({ section, fromProjectId, updateAvailable, children }: SettingsShellProps) {
  const phone = useMediaQuery(BELOW_MD);
  const label = SETTINGS_NAV.find((item) => item.id === section)?.label ?? section;
  return (
    <>
      {phone && <SectionPicker section={section} label={label} fromProjectId={fromProjectId} updateAvailable={updateAvailable} />}
      <section aria-label={label} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Suspense fallback={null}>{children}</Suspense>
      </section>
    </>
  );
}

interface SectionPickerProps extends Omit<SettingsShellProps, 'children'> {
  readonly label: string;
}

/** The phone's section picker: the section's name in the page header, opening a bottom sheet of all five. */
function SectionPicker({ section, label, fromProjectId, updateAvailable }: SectionPickerProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <PageHeader title={<PickerTitle onClick={() => setOpen(true)}>{label}</PickerTitle>} />
      <Sheet open={open} onOpenChange={setOpen} kind="picker" side="bottom" title="Settings">
        {SETTINGS_NAV.map((item) => (
          <PickRow
            key={item.id}
            selected={item.id === section}
            onClick={() => {
              setOpen(false);
              navigate(settingsHref(item.id, fromProjectId));
            }}
            leading={<Icon name={NAV_ICON[item.id]} size={18} className="text-muted-foreground" />}
            trailing={item.id === 'server' && updateAvailable ? <span role="img" aria-label="Update available" className="size-1.5 rounded-full bg-primary" /> : undefined}
          >
            {item.label}
          </PickRow>
        ))}
      </Sheet>
    </>
  );
}
