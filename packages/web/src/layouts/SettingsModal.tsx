import { createContext, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../components/relay/Icon';
import { Modal, ModalClose, ModalDescription, ModalTitle } from '../ui/modal';
import { segmentSize } from '../ui/segmented';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { cn } from '../ui/cn';
import { NAV_ICON } from './nav-labels';
import { closeSettings, navigate, SETTINGS_NAV, SETTINGS_TABS, settingsOverlayHref, type AppLocation, type SettingsOverlay, type SettingsSection } from './nav';

/** What each tab is called; `nav.ts` names the tabs, the modal words them. */
const TAB_LABEL: Readonly<Record<string, string>> = {
  appearance: 'Appearance', lead: 'Lead', notifications: 'Notifications', rules: 'Engineering standards',
  accounts: 'Accounts', usage: 'Usage & burn',
  registries: 'Registries', tools: 'Agent tools', work: 'Work & docs',
  access: 'Access & Network', updates: 'Updates', resources: 'Resources', upkeep: 'Upkeep',
};

/** Short labels for `<768px` touch tab strips so every tab fits at 390px without horizontal scroll. */
const TAB_SHORT_LABEL: Readonly<Record<string, string>> = {
  notifications: 'Alerts',
  rules: 'Standards',
  usage: 'Usage',
  tools: 'Tools',
  work: 'Work',
  access: 'Access',
  resources: 'Load',
};

type TabCounts = Readonly<Record<string, number | undefined>>;
const NO_COUNTS: TabCounts = {};

const sameCounts = (a: TabCounts, b: TabCounts): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => a[key] === b[key]);
};

interface ChromeSlots {
  /** Where the screen's status and actions land, in the modal's header. */
  readonly headerContainer: HTMLElement | null;
  /** Where the screen's tab-bar actions land; none for a section without tabs. */
  readonly tabActionsContainer: HTMLElement | null;
  readonly setTabCounts: (counts: TabCounts) => void;
}

/** Null outside `SettingsModal` (a screen's own unit test), where the chrome lays out inline. */
const ChromeContext = createContext<ChromeSlots | null>(null);

interface SettingsModalChromeProps {
  /** Passive status and header actions, beside the title. */
  readonly header?: ReactNode;
  /** Actions at the tab bar's trailing end. */
  readonly tabActions?: ReactNode;
  /** A count beside each tab's label, by tab. */
  readonly tabCounts?: TabCounts;
}

/**
 * What a settings screen gives the modal around it, in place of a `PageHeader`: its header status and actions, its tab
 * bar's actions and its tab counts. The modal paints its own header and tabs at once, so a lazy screen never blanks them.
 */
export function SettingsModalChrome({ header, tabActions, tabCounts }: SettingsModalChromeProps): ReactNode {
  const chrome = useContext(ChromeContext);
  const setTabCounts = chrome?.setTabCounts;
  useEffect(() => {
    if (setTabCounts === undefined || tabCounts === undefined) return undefined;
    setTabCounts(tabCounts);
    return () => setTabCounts(NO_COUNTS);
  }, [setTabCounts, tabCounts]);
  if (chrome === null) {
    return header == null && tabActions == null ? null : <div data-slot="settings-chrome-fallback" className="flex items-center justify-end gap-2">{header}{tabActions}</div>;
  }
  return (
    <>
      {header != null && chrome.headerContainer !== null && createPortal(header, chrome.headerContainer)}
      {tabActions != null && chrome.tabActionsContainer !== null && createPortal(tabActions, chrome.tabActionsContainer)}
    </>
  );
}

interface SettingsModalProps {
  readonly location: AppLocation;
  /** The newer version waiting, which marks Server & Updates' Updates tab. */
  readonly updateTo: string | null;
  /** The shown overlay's screen, which the app lazy-loads; called with the last overlay while the modal fades out, so it never flips to a default. */
  readonly render: (overlay: SettingsOverlay) => ReactNode;
}

/** The last non-null `value`, so a closing modal keeps showing what it showed while it fades out. */
function useLast<T>(value: T | null): T | null {
  const [last, setLast] = useState(value);
  if (value !== null && value !== last) setLast(value);
  return value ?? last;
}

/**
 * System settings as a modal over the page the location names, which stays mounted beneath it. Open while the
 * location has a `settings` overlay, so the hash is what opens it; Esc, Close and the scrim all replace it away. The
 * scrim leaves the desktop sidebar uncovered so the dock stays in reach: another icon switches section
 * and the open one toggles it closed. Nested sheets and dialogs stack above it, and Esc dismisses only the top one.
 */
export function SettingsModal({ location, updateTo, render }: SettingsModalProps) {
  const phone = useMediaQuery(BELOW_MD);
  const overlay = useLast<SettingsOverlay>(location.settings);
  // Closing may step Back, which lands tasks later; shut at once, or a swiped-away sheet reads that wait as a refusal and
  // returns. Every navigation makes a new location, so this never outlives the one it closed.
  const [closed, setClosed] = useState<AppLocation | null>(null);
  const open = location.settings !== null && closed !== location;
  const close = () => {
    setClosed(location);
    closeSettings(location);
  };
  const returnFocus = useFocusReturn(open, overlay?.section ?? null);
  const [headerContainer, setHeaderContainer] = useState<HTMLElement | null>(null);
  const [tabActionsContainer, setTabActionsContainer] = useState<HTMLElement | null>(null);
  const [tabCounts, setCounts] = useState<TabCounts>(NO_COUNTS);
  const setTabCounts = useCallback((next: TabCounts) => setCounts((current) => (sameCounts(current, next) ? current : next)), []);
  const slots = useMemo(() => ({ headerContainer, tabActionsContainer, setTabCounts }), [headerContainer, tabActionsContainer, setTabCounts]);
  if (overlay === null) return null;
  const { section } = overlay;
  const tabs = SETTINGS_TABS[section];
  const activeTab = overlay.tab ?? tabs[0];
  const screen = render(overlay);
  return (
    <ChromeContext.Provider value={slots}>
      {/* One Tabs root around the modal keeps the card mounted across tabbed/tabless switches while sharing context through the portal. */}
      <Tabs value={activeTab ?? ''} onValueChange={(tab) => tab && navigate(settingsOverlayHref(location, section, tab), { replace: true })}>
        <Modal
          open={open}
          onOpenChange={(next) => !next && close()}
          // Accounts & Connections carries five tabs plus tab actions, which overflow the narrower card on desktop.
          size={section === 'workflows' || section === 'workers' || section === 'subscriptions' ? 'settings-wide' : 'settings'}
          onPointerDownOutside={keepDockClicks}
          onCloseAutoFocus={returnFocus}
          header={
            <SettingsHeader
              phone={phone}
              section={section}
              tabs={tabs}
              counts={tabCounts}
              updateDot={section === 'server' && updateTo !== null}
              statusRef={setHeaderContainer}
              actionsRef={setTabActionsContainer}
            />
          }
        >
          <Body section={section} tabs={tabs} tab={activeTab}>{screen}</Body>
        </Modal>
      </Tabs>
    </ChromeContext.Provider>
  );
}

/** A click on the dock is the owner switching or toggling a section, not dismissing the modal: let it through to the dock. */
const keepDockClicks: NonNullable<ComponentProps<typeof Modal>['onPointerDownOutside']> = (event) => {
  const target = event.detail.originalEvent.target;
  if (target instanceof Element && target.closest('[data-settings-dock]') !== null) event.preventDefault();
};

/**
 * Where focus goes when the modal closes: what had it when it opened, else that section's dock icon. Radix would send it
 * to a trigger, and a modal opened by the hash has none.
 */
function useFocusReturn(open: boolean, section: SettingsSection | null): NonNullable<ComponentProps<typeof Modal>['onCloseAutoFocus']> {
  const opener = useRef<Element | null>(null);
  const lastSection = useRef<SettingsSection | null>(null);
  // Layout effects run before the modal's focus scope takes focus, so this still reads the opener.
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement;
  }, [open]);
  useEffect(() => {
    if (section !== null) lastSection.current = section;
  }, [section]);
  return (event) => {
    event.preventDefault();
    const from = opener.current;
    const target = from instanceof HTMLElement && from.isConnected ? from : document.querySelector<HTMLElement>(`[data-settings-dock] button[data-settings-section="${lastSection.current}"]`);
    target?.focus();
  };
}

const desktopBar = segmentSize('sm');
const touchBar = segmentSize('touch', true);

interface SettingsHeaderProps {
  readonly phone: boolean;
  readonly section: SettingsSection;
  readonly tabs: readonly string[];
  readonly counts: TabCounts;
  /** Marks the Updates tab while an update waits. */
  readonly updateDot: boolean;
  /** Takes the element the screen's header status portals into. */
  readonly statusRef: (element: HTMLElement | null) => void;
  /** Takes the element the screen's tab actions portal into. */
  readonly actionsRef: (element: HTMLElement | null) => void;
}

const sectionLabel = (section: SettingsSection) => SETTINGS_NAV.find((item) => item.id === section)?.label ?? section;
const sectionDescription = (section: SettingsSection) =>
  (section === 'workflows' ? 'Global defaults and project overrides' : 'Applies to all projects on this host');

function TabTriggers({ tabs, counts, updateDot, shortLabels = false, itemClassName }: { readonly tabs: readonly string[]; readonly counts: TabCounts; readonly updateDot: boolean; readonly shortLabels?: boolean; readonly itemClassName: string }) {
  return tabs.map((tab) => (
    <TabsTrigger key={tab} value={tab} className={cn(itemClassName, 'shrink-0')}>
      {(shortLabels ? TAB_SHORT_LABEL[tab] : undefined) ?? TAB_LABEL[tab] ?? tab}
      {counts[tab] !== undefined && <span className="text-[11px] text-muted-foreground tabular-nums">{counts[tab]}</span>}
      {updateDot && tab === 'updates' && <span role="img" aria-label="Update available" className="size-1.5 rounded-full bg-primary" />}
    </TabsTrigger>
  ));
}

function DesktopClose() {
  return (
    <ModalClose
      aria-label="Close"
      className="inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-sm px-1.5 text-muted-foreground outline-none hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
    >
      <kbd className="rounded-[4px] border border-border px-1 text-[11px] leading-4 font-medium">Esc</kbd>
      <Icon name="x" size={16} />
    </ModalClose>
  );
}

function PhoneClose() {
  return (
    <ModalClose
      aria-label="Close"
      className="inline-flex size-9 touch-target shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
    >
      <Icon name="x" size={20} />
    </ModalClose>
  );
}

/** Single 52px desktop header bar or 36×4 grabber + 44px header + 36px touch tab strip on phones; strictly one TabsList mounts. */
function SettingsHeader(props: SettingsHeaderProps) {
  return props.phone ? <PhoneHeader {...props} /> : <DesktopHeader {...props} />;
}

function DesktopHeader({ section, tabs, counts, updateDot, statusRef, actionsRef }: SettingsHeaderProps) {
  const label = sectionLabel(section);
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-hairline bg-sidebar pr-2.5 pl-4">
      <div className="flex min-w-0 shrink-0 items-center gap-2">
        <Icon name={NAV_ICON[section]} size={16} className="text-muted-foreground" />
        <ModalTitle className="title m-0 truncate whitespace-nowrap text-foreground">{label}</ModalTitle>
        <ModalDescription className="sr-only">{sectionDescription(section)}</ModalDescription>
      </div>
      {tabs.length > 0 && (
        <TabsList aria-label={label} className={cn(desktopBar.track, 'ml-1.5 min-w-0 shrink scrollbar-none')}>
          <TabTriggers tabs={tabs} counts={counts} updateDot={updateDot} itemClassName={desktopBar.item} />
        </TabsList>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <div ref={statusRef} className="flex shrink-0 items-center gap-2 empty:hidden" />
        <div ref={actionsRef} className="flex shrink-0 items-center gap-1.5 empty:hidden" />
      </div>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-hairline" />
      <DesktopClose />
    </header>
  );
}

function PhoneHeader({ section, tabs, counts, updateDot, statusRef, actionsRef }: SettingsHeaderProps) {
  const label = sectionLabel(section);
  return (
    <header className="flex shrink-0 flex-col border-b border-hairline bg-sidebar">
      <div data-slot="sheet-head" className="flex shrink-0 flex-col">
        <span aria-hidden="true" className="mx-auto mt-1.5 mb-0.5 block h-1 w-9 shrink-0 rounded-full bg-selected" />
        <div className="flex h-11 shrink-0 items-center gap-2 pr-1 pl-4">
          <ModalTitle className="title m-0 min-w-0 flex-1 truncate text-foreground">{label}</ModalTitle>
          <ModalDescription className="sr-only">{sectionDescription(section)}</ModalDescription>
          <div ref={statusRef} className="flex shrink-0 items-center gap-1.5 empty:hidden" />
          <div ref={actionsRef} className="flex shrink-0 items-center gap-1.5 empty:hidden" />
          <PhoneClose />
        </div>
      </div>
      {tabs.length > 0 && (
        <div className="px-4 pt-1 pb-2.5">
          <TabsList aria-label={label} className={cn(touchBar.track, 'h-9 min-w-0 p-[3px] scrollbar-none')}>
            <TabTriggers tabs={tabs} counts={counts} updateDot={updateDot} shortLabels itemClassName={cn(touchBar.item, 'h-[30px] px-1.5')} />
          </TabsList>
        </div>
      )}
    </header>
  );
}

interface BodyProps {
  readonly section: SettingsSection;
  readonly tabs: readonly string[];
  /** The shown tab; none for a section with a single panel. */
  readonly tab: string | undefined;
  readonly children: ReactNode;
}

/**
 * The screen's room: a scrolling panel under the tabs, or for a canvas section the whole body. Re-keying by section fades
 * the body in with `motion-screen` without remounting the modal card. Every tab has its panel so `aria-controls` resolves;
 * the shown tab keeps one key so switching tabs never remounts the screen.
 */
function Body({ section, tabs, tab, children }: BodyProps) {
  const screen = <Suspense key={section} fallback={null}>{children}</Suspense>;
  if (tab === undefined) {
    return <div key={section} className="motion-screen flex min-h-0 flex-1 flex-col overflow-hidden">{screen}</div>;
  }
  return (
    <div key={section} className="motion-screen flex min-h-0 flex-1 flex-col overflow-hidden">
      <TabsContent key="shown" value={tab} aria-label={TAB_LABEL[tab] ?? tab} className="chat-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 md:px-6 md:pt-5 md:pb-6">
        {screen}
      </TabsContent>
      {tabs.filter((each) => each !== tab).map((each) => <TabsContent key={each} value={each} forceMount className="hidden" />)}
    </div>
  );
}
