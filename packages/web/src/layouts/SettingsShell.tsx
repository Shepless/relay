import { createContext, Suspense, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { Icon } from '../components/relay/Icon';
import { PickerTitle, PickRow } from '../components/relay/Mobile';
import { PageHeader } from '../components/relay/Shell';
import { Sheet } from '../components/relay/Templates';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { NAV_ICON } from './AppShell';
import { navigate, SETTINGS_NAV, settingsHref, type SettingsSection } from './nav';

interface SettingsHeader {
  /** The phone's section picker as a page-header title; null on a desktop, where the rail picks the section. */
  readonly pickerTitle: ReactNode;
  /** Says a section's screen draws the page header itself; the returned function takes that back. */
  readonly claim: () => () => void;
}

const SettingsHeaderContext = createContext<SettingsHeader | null>(null);

/**
 * The title for a Settings screen's own `PageHeader`: the section picker on a phone, else `fallback`. Calling it claims
 * the header, so `SettingsShell` stops drawing its own and the top bar never holds two.
 */
export function useSettingsHeaderTitle(fallback: string): ReactNode {
  const header = useContext(SettingsHeaderContext);
  const claim = header?.claim;
  // A layout effect, so the shell's own header is gone before the first paint with the screen's.
  useLayoutEffect(() => claim?.(), [claim]);
  return header?.pickerTitle ?? fallback;
}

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
 * section; on a phone the section's name is the top bar's title and opens a picker of the others. A screen with its own
 * `PageHeader` takes that title from `useSettingsHeaderTitle`; for one without, this draws the header. The section's
 * lazy chunk suspends here, so the rail never blanks while another section loads.
 */
export function SettingsShell({ section, fromProjectId, updateAvailable, children }: SettingsShellProps) {
  const phone = useMediaQuery(BELOW_MD);
  const [open, setOpen] = useState(false);
  if (open && !phone) setOpen(false);
  const [claims, setClaims] = useState(0);
  const label = SETTINGS_NAV.find((item) => item.id === section)?.label ?? section;
  const claim = useCallback(() => {
    setClaims((count) => count + 1);
    return () => setClaims((count) => count - 1);
  }, []);
  const header = useMemo((): SettingsHeader => ({ pickerTitle: phone ? <PickerTitle onClick={() => setOpen(true)}>{label}</PickerTitle> : null, claim }), [phone, label, claim]);
  return (
    <SettingsHeaderContext.Provider value={header}>
      {phone && claims === 0 && <PageHeader title={header.pickerTitle} />}
      {phone && <SectionSheet section={section} fromProjectId={fromProjectId} updateAvailable={updateAvailable} open={open} onOpenChange={setOpen} />}
      <section aria-label={label} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Suspense fallback={null}>{children}</Suspense>
      </section>
    </SettingsHeaderContext.Provider>
  );
}

interface SectionSheetProps extends Omit<SettingsShellProps, 'children'> {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** The phone's bottom sheet of all five sections, opened from the section's name in the page header. */
function SectionSheet({ section, fromProjectId, updateAvailable, open, onOpenChange }: SectionSheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange} kind="picker" side="bottom" title="Settings">
      {SETTINGS_NAV.map((item) => (
        <PickRow
          key={item.id}
          selected={item.id === section}
          onClick={() => {
            onOpenChange(false);
            navigate(settingsHref(item.id, fromProjectId));
          }}
          leading={<Icon name={NAV_ICON[item.id]} size={18} className="text-muted-foreground" />}
          trailing={item.id === 'server' && updateAvailable ? <span role="img" aria-label="Update available" className="size-1.5 rounded-full bg-primary" /> : undefined}
        >
          {item.label}
        </PickRow>
      ))}
    </Sheet>
  );
}
