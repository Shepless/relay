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
export function formatTrayTitle(totalNeeds: number, totalWorking: number): string {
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

/** Pure builder for the macOS Menu Bar Companion menu in thin remote mode. */
export function buildTrayCompanionMenu(input: {
  profile: DesktopServerProfile;
  projects: TrayProjectSummary[];
  hasUpdater: boolean;
  readyUpdateVersion?: string | null;
  onOpenRelay(): void;
  onNewWindow(): void;
  onSelectProject(row: TrayProjectSummary): void;
  onOpenRemoteSsh?(row: TrayProjectSummary): void;
  onChangeServer(): void;
  onCheckUpdates(): void;
  onInstallUpdate?: () => void;
  onQuit(): void;
}): TrayMenuSpecItem[] {
  const host = input.profile.url.replace(/^https?:\/\//, '');
  const items: TrayMenuSpecItem[] = [
    { label: `Remote: ${host}`, enabled: false },
    { label: 'Open Relay', click: input.onOpenRelay },
    { label: 'New Window', click: input.onNewWindow },
  ];

  if (input.projects.length > 0) {
    items.push({ type: 'separator' });
    for (const row of input.projects.slice(0, 12)) {
      items.push({
        label: formatTrayProjectLabel(row),
        click: () => input.onSelectProject(row),
      });
    }
    if (input.profile.sshHost && input.onOpenRemoteSsh) {
      const target = input.projects[0];
      items.push({
        label: `Open ${target.name} in VS Code (Remote-SSH)`,
        click: () => input.onOpenRemoteSsh?.(target),
      });
    }
  }

  items.push({ type: 'separator' });
  items.push({ label: 'Change Remote Server…', click: input.onChangeServer });

  if (input.readyUpdateVersion && input.onInstallUpdate) {
    const cleanVer = input.readyUpdateVersion.replace(/^v/, '');
    items.push({ label: `Update to v${cleanVer}…`, click: input.onInstallUpdate });
  }
  if (input.hasUpdater) {
    items.push({ label: 'Check for updates', click: input.onCheckUpdates });
  }

  items.push({ type: 'separator' });
  items.push({ label: 'Quit Relay', click: input.onQuit });

  return items;
}
