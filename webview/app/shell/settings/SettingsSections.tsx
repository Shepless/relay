import { useClock } from '../../ui';
import { useEffect, useRef, useState } from 'react';
import type { CoreView } from '../../../../src/shared/contracts/core';
import type { HealthReport } from '../../../../src/shared/contracts/health';
import type { ProjectSetup } from '../../../../src/shared/contracts/projectSetup';
import type { Bridge, HostResult } from '../../bridge';
import { Empty, Tabs } from '../../kit';
import { hostCapabilities } from '../../hostCapabilities';
import { ServerOpsPanel } from '../ServerOpsPanel';
import { FieldRows } from '../FieldRow';
import { Feedback } from '../../feedback';
import { PageTitle } from '../../inside';
import { HealthFindings, ServerLogsTab, useServerStatus } from './ServerTab';
import { ModelTiersEditor } from './ModelTiers';
import { NotificationsTab } from './Notifications';
import { GlobalGeneralRows, ProjectGeneralRows, SetupBanner, useAppPrefs, useThemePref } from './GeneralRows';
import { ApprovalsTab } from './Approvals';
import { TestsTab } from './TestsTab';

/**
 * Project Settings: per-project core & readiness, staged uploads, removal, release/merge approvals,
 * test run budget & command, and the project engine log when available.
 */
export function ProjectSettingsSection({
  bridge,
  setup,
  core,
  now: given,
  projectId,
  activeTab,
  tab: givenTab,
  initialTab,
  onTabChange,
  initialApprovals,
  onSetupFix,
  onSetupHide,
  onRemove,
}: {
  bridge: Bridge;
  setup: ProjectSetup | undefined;
  core?: CoreView;
  now?: number;
  projectId?: string;
  /** Controlled active tab (for URL routing). */
  activeTab?: ProjectSettingsTab;
  /** Alias for `activeTab`. */
  tab?: ProjectSettingsTab;
  /** Initial uncontrolled tab fallback. */
  initialTab?: ProjectSettingsTab;
  onTabChange?(tab: ProjectSettingsTab): void;
  initialApprovals?: { leaving?: HostResult<'host.release.settings'>; editingRegistry?: boolean };
  onSetupFix(id: string): void;
  onSetupHide(): void;
  onRemove?(): void;
}) {
  const now = useClock(given);
  const caps = hostCapabilities();
  const { appPrefs, feedback } = useAppPrefs(bridge, projectId);
  const activeProjectRef = useRef(projectId);
  activeProjectRef.current = projectId;
  const baseline = (what: 'run' | 'fix') => {
    const forProject = projectId;
    void bridge.host('host.plan.baseline', { do: what }).then((answer) => {
      if (activeProjectRef.current === forProject) {
        feedback.tell(answer, what === 'fix' ? 'Added to Side Requests, and built first.' : undefined);
      }
    });
  };

  const controlledTab = activeTab ?? givenTab;
  const [internalTab, setInternalTab] = useState<ProjectSettingsTab>(initialTab ?? 'general');
  useEffect(() => {
    if (initialTab) {
      setInternalTab(initialTab);
    }
  }, [initialTab]);
  const visibleTabs = PROJECT_SETTINGS_TABS.filter(([id]) => id !== 'logs' || (caps.hasServerLogs && Boolean(projectId)));
  const requestedTab = controlledTab ?? internalTab;
  const currentTab: ProjectSettingsTab = visibleTabs.some(([id]) => id === requestedTab) ? requestedTab : 'general';
  const selectTab = (next: ProjectSettingsTab) => {
    if (controlledTab === undefined) {
      setInternalTab(next);
    }
    onTabChange?.(next);
  };

  const hasSetupTodo = Boolean(setup?.root && setup.items.some((item) => item.state === 'todo'));
  const showReady = Boolean(core?.on);
  const showUploads = Boolean(caps.usesBrowserFileUpload && projectId);
  const showRemove = Boolean(appPrefs && onRemove);
  const hasGeneralRows = showReady || showUploads || showRemove;

  return (
    // (Approach B: hairline field rows; `ps-page` lays out nothing itself, it scopes the rows' and the tab bar's look)
    <div className="ps-page">
      <PageTitle>Project Settings</PageTitle>
      {hasSetupTodo ? (
        <div className="k-stack rl-narrowcol">
          <SetupBanner setup={setup} onSetupFix={onSetupFix} onSetupHide={onSetupHide} />
        </div>
      ) : null}
      <Tabs<ProjectSettingsTab> label="Project Settings" tabs={visibleTabs.map(([id, label]) => ({ id, label }))} value={currentTab} onChange={selectTab} />
      {currentTab === 'general' ? (
        <div className="rl-narrowcol ps-tab">
          {appPrefs === undefined && !hasGeneralRows ? (
            <Empty>Reading…</Empty>
          ) : !hasGeneralRows ? (
            <Empty>No project-specific general settings here.</Empty>
          ) : (
            <FieldRows>
              <ProjectGeneralRows
                core={core}
                now={now}
                projectId={projectId}
                usesBrowserFileUpload={caps.usesBrowserFileUpload}
                appPrefs={appPrefs}
                onBaseline={baseline}
                onRemove={onRemove}
              />
            </FieldRows>
          )}
          <Feedback said={feedback.said} />
        </div>
      ) : currentTab === 'approvals' ? (
        <ApprovalsTab key={projectId ?? ''} bridge={bridge} initialApprovals={initialApprovals} />
      ) : currentTab === 'tests' ? (
        <TestsTab key={projectId ?? ''} bridge={bridge} now={now} />
      ) : currentTab === 'logs' && caps.hasServerLogs && projectId ? (
        <ServerLogsTab key={projectId} projectId={projectId} fixedSource="project" />
      ) : null}
    </div>
  );
}

/**
 * Global Settings: app-wide theme, notifications, start-at-login / server status, server operations,
 * server logs, and Relay self-health findings.
 */
export function GlobalSettingsSection({
  bridge,
  health,
  activeTab,
  tab: givenTab,
  initialTab,
  onTabChange,
  onCopyHealth,
  onClearHealth,
}: {
  bridge: Bridge;
  health: HealthReport | undefined;
  /** Controlled active tab (for URL routing). */
  activeTab?: GlobalSettingsTab;
  /** Alias for `activeTab`. */
  tab?: GlobalSettingsTab;
  /** Initial uncontrolled tab fallback. */
  initialTab?: GlobalSettingsTab;
  onTabChange?(tab: GlobalSettingsTab): void;
  onCopyHealth(): void;
  onClearHealth(): void;
}) {
  const caps = hostCapabilities();
  const { theme, chooseTheme } = useThemePref(bridge);
  const { appPrefs, choosePref, chooseNotifyEvent, feedback } = useAppPrefs(bridge);

  const controlledTab = activeTab ?? givenTab;
  const [internalTab, setInternalTab] = useState<GlobalSettingsTab | undefined>(initialTab);
  useEffect(() => {
    if (initialTab) {
      setInternalTab(initialTab);
    }
  }, [initialTab]);
  const visibleTabs = GLOBAL_SETTINGS_TABS.filter(
    ([id]) =>
      (id !== 'general' || theme !== null || controlledTab === 'general') &&
      (id !== 'notifications' || appPrefs !== null || controlledTab === 'notifications') &&
      (id !== 'server' || caps.hasServerStatus) &&
      (id !== 'logs' || caps.hasServerLogs),
  );
  const defaultTab: GlobalSettingsTab = theme === null ? 'health' : 'general';
  const requestedTab = controlledTab ?? internalTab ?? defaultTab;
  const currentTab: GlobalSettingsTab = visibleTabs.some(([id]) => id === requestedTab) ? requestedTab : defaultTab;
  const selectTab = (next: GlobalSettingsTab) => {
    if (controlledTab === undefined) {
      setInternalTab(next);
    }
    onTabChange?.(next);
  };
  useEffect(() => {
    feedback.clear();
  }, [currentTab]);

  const serverStatus = useServerStatus(caps.hasServerStatus && currentTab === 'general');
  const hasServerRows = caps.hasServerStatus && Boolean(serverStatus.snap.status);
  const hasGeneralRows = hasServerRows || Boolean(theme) || (!caps.hasServerStatus && Boolean(appPrefs));
  const pendingGeneralRead =
    theme === undefined ||
    (!caps.hasServerStatus && appPrefs === undefined) ||
    (caps.hasServerStatus && !hasServerRows && serverStatus.snap.checking);

  return (
    // (Approach B: hairline field rows, as Project Settings; `ps-page` lays out nothing itself, `gs-page` scopes Global's own look)
    <div className="ps-page gs-page">
      <PageTitle>Settings</PageTitle>
      <Tabs<GlobalSettingsTab> label="Settings" tabs={visibleTabs.map(([id, label]) => ({ id, label }))} value={currentTab} onChange={selectTab} />
      {currentTab === 'general' ? (
        <div className="rl-narrowcol">
          {!hasGeneralRows && pendingGeneralRead ? (
            <Empty>Reading…</Empty>
          ) : !hasGeneralRows ? (
            <Empty>Theme and notifications follow your editor’s settings.</Empty>
          ) : (
            <FieldRows>
              <GlobalGeneralRows
                hasServerStatus={caps.hasServerStatus}
                serverStatus={serverStatus}
                theme={theme}
                appPrefs={appPrefs}
                onChooseTheme={(value) => void chooseTheme(value)}
                onTogglePref={(key, on) => void choosePref(key, on)}
              />
            </FieldRows>
          )}
          <Feedback said={feedback.said} />
          <ModelTiersEditor bridge={bridge} />
        </div>
      ) : currentTab === 'notifications' ? (
        appPrefs === undefined ? (
          <div className="rl-narrowcol">
            <Empty>Reading…</Empty>
          </div>
        ) : appPrefs === null ? (
          <div className="rl-narrowcol">
            <Empty>Notifications follow your editor’s settings.</Empty>
          </div>
        ) : (
          <NotificationsTab
            appPrefs={appPrefs}
            feedback={feedback}
            onToggleNotify={(on) => void choosePref('notify', on)}
            onToggleEvent={(event, on) => void chooseNotifyEvent(event, on)}
          />
        )
      ) : currentTab === 'server' && caps.hasServerStatus ? (
        <div className="rl-narrowcol">
          <ServerOpsPanel />
        </div>
      ) : currentTab === 'logs' && caps.hasServerLogs ? (
        <ServerLogsTab fixedSource="server" />
      ) : currentTab === 'health' ? (
        <div className="k-stack rl-narrowcol">
          <HealthFindings health={health} onCopyHealth={onCopyHealth} onClearHealth={onClearHealth} emptyWhenNone />
        </div>
      ) : null}
    </div>
  );
}

/** Legacy combined Settings view kept until Shell switches to `ProjectSettingsSection` and `GlobalSettingsSection`. */
export function SettingsSection({ bridge, setup, health, core, now: given, projectId, initialTab, initialApprovals, onSetupFix, onSetupHide, onCopyHealth, onClearHealth, onRemove }: { bridge: Bridge; setup: ProjectSetup | undefined; health: HealthReport | undefined; /** The new core as the plan tells it, when it is on for this project: whether it can be built. */ core?: CoreView; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; /** Active project id (used by the web Server Logs viewer). */ projectId?: string; /** Optional tab to open initially (e.g. 'logs'). */ initialTab?: SettingsTab; /** Optional initial Approvals snapshot (for deterministic rendering/tests). */ initialApprovals?: { leaving?: HostResult<'host.release.settings'>; editingRegistry?: boolean }; onSetupFix(id: string): void; onSetupHide(): void; onCopyHealth(): void; onClearHealth(): void; /** Opens the drawer that removes this project from Relay. */ onRemove?(): void }) {
  const now = useClock(given);
  const todo = setup?.root ? setup.items.filter((item) => item.state === 'todo') : [];
  const { theme, chooseTheme } = useThemePref(bridge);
  const { appPrefs, choosePref, feedback } = useAppPrefs(bridge);
  const baseline = (what: 'run' | 'fix') => void bridge.host('host.plan.baseline', { do: what }).then((answer) => feedback.tell(answer, what === 'fix' ? 'Added to Side Requests, and built first.' : undefined));
  const caps = hostCapabilities();
  const [chosenTab, setTab] = useState<SettingsTab | undefined>(initialTab);
  useEffect(() => {
    if (initialTab) {
      setTab(initialTab);
    }
  }, [initialTab]);
  const tab: SettingsTab = chosenTab ?? (theme === null ? 'approvals' : 'general');
  const noted = todo.length + (health?.now.length ?? 0);
  const visibleTabs = SETTINGS_TABS.filter(([id]) => (id !== 'general' || theme !== null) && (id !== 'logs' || caps.hasServerLogs) && (id !== 'server' || caps.hasServerStatus));
  return (
    <>
      <PageTitle>Settings</PageTitle>
      {/* (what is left to set up, and what Relay noticed about itself: said at the top when there is any, whichever tab is open; they are what the count on Settings counts) */}
      {noted ? (
        <div className="k-stack rl-narrowcol">
          <SetupBanner setup={setup} onSetupFix={onSetupFix} onSetupHide={onSetupHide} />
          <HealthFindings health={health} onCopyHealth={onCopyHealth} onClearHealth={onClearHealth} />
        </div>
      ) : null}
      <Tabs<SettingsTab> label="Settings" tabs={visibleTabs.map(([id, label]) => ({ id, label }))} value={tab} onChange={setTab} />
      {tab === 'general' && theme !== null ? (
        // (the approved design: each setting one row, its name and help on the left and its control on the right)
        <div className="rl-narrowcol">
          {!caps.hasServerStatus && theme === undefined && !appPrefs ? (
            <Empty>Reading…</Empty>
          ) : (
            // (the app's and the project's rows alike are hairline field rows, Approach B)
            <div className="ps-page">
              <FieldRows>
                <GlobalGeneralRows
                  hasServerStatus={caps.hasServerStatus}
                  theme={theme}
                  appPrefs={appPrefs}
                  onChooseTheme={(value) => void chooseTheme(value)}
                  onTogglePref={(key, on) => void choosePref(key, on)}
                />
                <ProjectGeneralRows
                  core={core}
                  now={now}
                  projectId={projectId}
                  usesBrowserFileUpload={caps.usesBrowserFileUpload}
                  appPrefs={appPrefs}
                  onBaseline={baseline}
                  onRemove={onRemove}
                />
              </FieldRows>
            </div>
          )}
          <Feedback said={feedback.said} />
        </div>
      ) : tab === 'server' && caps.hasServerStatus ? (
        <div className="rl-narrowcol">
          <ServerOpsPanel />
        </div>
      ) : tab === 'logs' && caps.hasServerLogs ? (
        <ServerLogsTab projectId={projectId} />
      ) : tab === 'tests' ? (
        <TestsTab bridge={bridge} now={now} />
      ) : tab === 'approvals' ? (
        <ApprovalsTab bridge={bridge} initialApprovals={initialApprovals} />
      ) : null}
    </>
  );
}

export type ProjectSettingsTab = 'general' | 'approvals' | 'tests' | 'logs';
export const PROJECT_SETTINGS_TABS: [ProjectSettingsTab, string][] = [
  ['general', 'General'],
  ['approvals', 'Approvals'],
  ['tests', 'Tests'],
  ['logs', 'Logs'],
];

export type GlobalSettingsTab = 'general' | 'notifications' | 'server' | 'logs' | 'health';
export const GLOBAL_SETTINGS_TABS: [GlobalSettingsTab, string][] = [
  ['general', 'General'],
  ['notifications', 'Notifications'],
  ['server', 'Server'],
  ['logs', 'Logs'],
  ['health', 'Health'],
];

export type SettingsTab = 'general' | 'approvals' | 'tests' | 'server' | 'logs';
export const SETTINGS_TABS: [SettingsTab, string][] = [['general', 'General'], ['approvals', 'Approvals'], ['tests', 'Tests'], ['server', 'Server'], ['logs', 'Logs']];
