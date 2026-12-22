import { NAV_ICON, shownVersion } from '../layouts/nav-labels';
import { homeHref, PROJECT_NAV, projectHref, SETTINGS_NAV, settingsOverlayHref, type AppLocation } from '../layouts/nav';
import type { IconName } from './relay/Icon';

export interface QuickSwitcherItem {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly icon: IconName;
  readonly href: string;
  /** Shown as the "Needs you" badge. */
  readonly needsYou?: boolean;
}

export interface QuickSwitcherSource {
  readonly projects: readonly {
    readonly projectId: string;
    readonly summary: { readonly title: string; readonly needs: number; readonly architectureEnabled?: boolean };
  }[];
  /** The project the owner is in, if any; only then are its screens offered. */
  readonly projectId: string | null;
  /** Where the owner is: Settings links open over this page. */
  readonly location: AppLocation;
  readonly updateTo: string | null;
}

/** Every place the switcher can jump to, grouped in display order. Navigation only: no item acts. */
export function buildQuickSwitcherItems({ projects, projectId, location, updateTo }: QuickSwitcherSource): QuickSwitcherItem[] {
  const items: QuickSwitcherItem[] = [{ id: 'home', group: 'Go to', label: 'Home', icon: 'house', href: homeHref() }];
  for (const project of projects) {
    items.push({ id: `project:${project.projectId}`, group: 'Go to', label: project.summary.title || project.projectId, icon: 'layers', href: projectHref(project.projectId, 'lead'), needsYou: project.summary.needs > 0 });
  }
  items.push({ id: 'add-project', group: 'Go to', label: 'Add project', icon: 'plus', href: homeHref({ add: '1' }) });
  if (projectId !== null) {
    const architectureEnabled = projects.find((project) => project.projectId === projectId)?.summary.architectureEnabled === true;
    for (const screen of PROJECT_NAV) {
      if (screen.id === 'architecture' && !architectureEnabled) continue;
      items.push({ id: `screen:${screen.id}`, group: 'This project', label: screen.label, icon: NAV_ICON[screen.id], href: projectHref(projectId, screen.id) });
    }
  }
  for (const section of SETTINGS_NAV) items.push({ id: `settings:${section.id}`, group: 'System settings', label: section.label, icon: NAV_ICON[section.id], href: settingsOverlayHref(location, section.id) });
  if (updateTo !== null) items.push({ id: 'update', group: 'Update', label: `Update to ${shownVersion(updateTo)}`, icon: 'arrow-up', href: settingsOverlayHref(location, 'server', 'updates') });
  return items;
}

/** Items whose label contains every whitespace-separated token of `query`, case-insensitively. */
export function filterQuickSwitcherItems(items: readonly QuickSwitcherItem[], query: string): QuickSwitcherItem[] {
  const tokens = query.toLowerCase().split(/\s+/).filter((token) => token !== '');
  return items.filter((item) => {
    const label = item.label.toLowerCase();
    return tokens.every((token) => label.includes(token));
  });
}
