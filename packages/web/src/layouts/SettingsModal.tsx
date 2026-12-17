import { createContext, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../components/relay/Icon';
import { Modal, ModalClose, ModalDescription, ModalTitle } from '../ui/modal';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { cn } from '../ui/cn';
import { NAV_ICON } from './AppShell';
import { closeSettings, navigate, SETTINGS_NAV, SETTINGS_TABS, settingsOverlayHref, type AppLocation, type SettingsOverlay, type SettingsSection } from './nav';

/** What each tab is called; `nav.ts` names the tabs, the modal words them. */
const TAB_LABEL: Readonly<Record<string, string>> = {
  appearance: 'Appearance', lead: 'Lead', notifications: 'Notifications', rules: 'House rules',
  accounts: 'Accounts', usage: 'Usage & burn',
  registries: 'Registries', tools: 'Agent tools',
  host: 'Host', access: 'Access & Network', updates: 'Updates', resources: 'Resources', upkeep: 'Upkeep',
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
 * System settings as a modal over the page the location names, which stays mounted beneath it. Open exactly while the
 * location has a `settings` overlay, so the hash is the only state; Esc, Close and the scrim all replace it away. The
 * scrim leaves visible desktop rails uncovered so the dock stays in reach: another icon switches section
 * and the open one toggles it closed. Nested sheets and dialogs stack above it, and Esc dismisses only the top one.
 */
export function SettingsModal({ location, updateTo, render }: SettingsModalProps) {
  const phone = useMediaQuery(BELOW_MD);
  const overlay = useLast<SettingsOverlay>(location.settings);
  const open = location.settings !== null;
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
      <Modal
        open={open}
        onOpenChange={(next) => !next && closeSettings(location)}
        size={phone ? 'full' : section === 'workflows' ? 'settings-wide' : 'settings'}
        overlayClassName="left-[var(--workspace-left)]"
        onPointerDownOutside={keepDockClicks}
        onCloseAutoFocus={returnFocus}
        header={<SettingsHeader section={section} bordered={tabs.length === 0} statusRef={setHeaderContainer} />}
      >
        {activeTab === undefined ? (
          <Body section={section} tabs={tabs} tab={undefined}>{screen}</Body>
        ) : (
          // One Tabs root over the bar and the panels, so each tab's `aria-controls` names a panel that exists.
          <Tabs value={activeTab} onValueChange={(tab) => navigate(settingsOverlayHref(location, section, tab), { replace: true })}>
            <TabBar section={section} tabs={tabs} counts={tabCounts} updateDot={section === 'server' && updateTo !== null} actionsRef={setTabActionsContainer} />
            <Body section={section} tabs={tabs} tab={activeTab}>{screen}</Body>
          </Tabs>
        )}
      </Modal>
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

interface SettingsHeaderProps {
  readonly section: SettingsSection;
  /** A section with no tab bar closes its header with the rule the bar would have. */
  readonly bordered: boolean;
  /** Takes the element the screen's header status portals into. */
  readonly statusRef: (element: HTMLElement | null) => void;
}

/** The icon tile, the section's name and scope, the screen's own status and Close. */
function SettingsHeader({ section, bordered, statusRef }: SettingsHeaderProps) {
  const label = SETTINGS_NAV.find((item) => item.id === section)?.label ?? section;
  return (
    <header className={cn('flex shrink-0 items-center gap-3 pt-2 pr-1 pl-3 md:pt-3 md:pr-3 md:pl-5', bordered && 'border-b border-border pb-2 md:pb-3')}>
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary text-primary">
        <Icon name={NAV_ICON[section]} size={18} />
      </span>
      <div className="min-w-0 flex-1">
        <ModalTitle className="title m-0 truncate text-foreground">{label}</ModalTitle>
        <ModalDescription className="sr-only text-xs text-muted-foreground md:not-sr-only md:block">{section === 'workflows' ? 'Global defaults and project overrides' : 'Applies to all projects on this host'}</ModalDescription>
      </div>
      <div ref={statusRef} className="flex shrink-0 items-center gap-2" />
      <ModalClose
        aria-label="Close"
        className="inline-flex size-11 shrink-0 items-center justify-center gap-1.5 rounded-md text-muted-foreground outline-none hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:h-8 md:w-auto md:pr-1.5 md:pl-2"
      >
        <kbd className="hidden rounded-sm border border-border px-1 text-[11px] leading-4 md:inline">Esc</kbd>
        <Icon name="x" size={16} />
      </ModalClose>
    </header>
  );
}

interface TabBarProps {
  readonly section: SettingsSection;
  readonly tabs: readonly string[];
  readonly counts: TabCounts;
  /** Marks the Updates tab while an update waits. */
  readonly updateDot: boolean;
  readonly actionsRef: (element: HTMLElement | null) => void;
}

/** The section's tabs, which scroll sideways rather than wrap, and the screen's actions at the trailing end. */
function TabBar({ section, tabs, counts, updateDot, actionsRef }: TabBarProps) {
  const label = SETTINGS_NAV.find((item) => item.id === section)?.label ?? section;
  return (
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border pr-3 md:pr-5">
      <TabsList aria-label={label} className="h-full min-w-0 flex-1 gap-4 overflow-x-auto pl-3 [scrollbar-width:none] md:gap-5 md:pl-5 [&::-webkit-scrollbar]:hidden">
        {tabs.map((tab) => (
          <TabsTrigger key={tab} value={tab} className="text-sm md:text-[13px]">
            {TAB_LABEL[tab] ?? tab}
            {counts[tab] !== undefined && <span className="text-xs text-muted-foreground tabular-nums">{counts[tab]}</span>}
            {updateDot && tab === 'updates' && <span role="img" aria-label="Update available" className="size-1.5 rounded-full bg-primary" />}
          </TabsTrigger>
        ))}
      </TabsList>
      <div ref={actionsRef} className="flex shrink-0 items-center gap-1.5" />
    </div>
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
 * The screen's room: a scrolling panel under the tabs, or for a canvas section the whole body. A section's screen mounts afresh, so no chrome outlives it.
 * Every tab has its panel, so its trigger's `aria-controls` resolves. The shown tab's panel keeps one key whichever tab it is, so switching tabs never remounts
 * the screen; the others are hidden and empty.
 */
function Body({ section, tabs, tab, children }: BodyProps) {
  const screen = <Suspense key={section} fallback={null}>{children}</Suspense>;
  if (tab === undefined) return <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{screen}</div>;
  return (
    <>
      <TabsContent key="shown" value={tab} aria-label={TAB_LABEL[tab] ?? tab} className="chat-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3 md:p-5">
        {screen}
      </TabsContent>
      {tabs.filter((each) => each !== tab).map((each) => <TabsContent key={each} value={each} forceMount className="hidden" />)}
    </>
  );
}
