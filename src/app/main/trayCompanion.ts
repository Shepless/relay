import type { DesktopServerProfile } from './remoteMode';

export interface TrayProjectSummary {
  id: string;
  name: string;
  root: string;
  up: boolean;
  needs: number | null;
  working: number;
  problem: string | null;
}

export interface TrayMenuSpecItem {
  type?: 'normal' | 'separator';
  label?: string;
  enabled?: boolean;
  click?: () => void;
}

/** Formats the concise live macOS menu-bar title right beside Relay's icon. */
export function formatTrayTitle(totalNeeds: number, totalWorking: number, waitingToQuit = false): string {
  if (waitingToQuit) {
    return ' waiting to quit';
  }
  if (totalNeeds > 0 && totalWorking > 0) {
    return ` ${totalNeeds} · ${totalWorking} active`;
  }
  if (totalNeeds > 0) {
    return ` ${totalNeeds}`;
  }
  if (totalWorking > 0) {
    return ` ${totalWorking} active`;
  }
  return '';
}

/** Formats one project's live status line inside the macOS Menu Bar Companion. */
export function formatTrayProjectLabel(row: TrayProjectSummary): string {
  if (row.problem) {
    return `⚠ ${row.name} — problem`;
  }
  if (!row.up) {
    return `○ ${row.name} — starting…`;
  }
  if (row.needs && row.needs > 0) {
    return `● ${row.name} — ${row.needs} need${row.needs === 1 ? '' : 's'} you`;
  }
  if (row.working > 0) {
    return `◐ ${row.name} — ${row.working} working`;
  }
  return `○ ${row.name} — idle`;
}

/**
 * Pure builder for the macOS Menu Bar Companion menu (works identically in Local and Remote modes).
 */
export function buildTrayCompanionMenu(input: {
  profile: DesktopServerProfile;
  projects: TrayProjectSummary[];
  hasUpdater: boolean;
  waitingToQuit: boolean;
  onOpenRelay(): void;
  onNewRemoteWindow?(): void;
  onSelectProject(row: TrayProjectSummary): void;
  onOpenRemoteSsh?(row: TrayProjectSummary): void;
  onSwitchToRemote(): void;
  onSwitchToLocal(): void;
  onCheckUpdates(): void;
  onCancelQuit(): void;
  onQuit(): void;
}): TrayMenuSpecItem[] {
  const modeHost = input.profile.mode === 'remote' && input.profile.url ? input.profile.url.replace(/^https?:\/\//, '') : null;
  const items: TrayMenuSpecItem[] = [
    { label: modeHost ? `Remote: ${modeHost}` : 'Mode: Local Mac', enabled: false },
    { label: 'Open Relay', click: input.onOpenRelay },
  ];

  if (input.profile.mode === 'remote' && input.onNewRemoteWindow) {
    items.push({ label: 'New Remote Window', click: input.onNewRemoteWindow });
  }

  if (input.projects.length > 0) {
    items.push({ type: 'separator' });
    for (const row of input.projects.slice(0, 12)) {
      items.push({
        label: formatTrayProjectLabel(row),
        click: () => input.onSelectProject(row),
      });
    }
    if (input.profile.mode === 'remote' && input.profile.sshHost && input.onOpenRemoteSsh) {
      const target = input.projects[0];
      items.push({
        label: `Open ${target.name} in VS Code (Remote-SSH)`,
        click: () => input.onOpenRemoteSsh?.(target),
      });
    }
  }

  items.push({ type: 'separator' });
  if (input.profile.mode === 'remote') {
    items.push({ label: 'Switch to Local Mac Mode', click: input.onSwitchToLocal });
    items.push({ label: 'Change Remote Server…', click: input.onSwitchToRemote });
  } else {
    items.push({ label: 'Connect to Remote Server…', click: input.onSwitchToRemote });
  }

  if (input.hasUpdater) {
    items.push({ label: 'Check for updates', click: input.onCheckUpdates });
  }

  items.push({ type: 'separator' });
  items.push(
    input.waitingToQuit
      ? { label: "Don't quit: keep Relay running", click: input.onCancelQuit }
      : { label: 'Quit Relay', click: input.onQuit },
  );

  return items;
}
