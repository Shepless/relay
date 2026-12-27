import { projectDisplayName } from '@relay-v3/contract';
import { NAV_ICON, shownVersion } from '../layouts/nav-labels';
import { homeHref, projectHref, SETTINGS_NAV, settingsOverlayHref, type AppLocation } from '../layouts/nav';
import type { Attention } from './relay/Badge';
import type { IconName } from './relay/Icon';

export interface QuickSwitcherItem {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly icon: IconName;
  /** Set on a project's place: its tile (custom icon, else initial) stands in for `icon`. */
  readonly project?: { readonly iconUrl: string | null | undefined };
  readonly href: string;
  /** A project's High count. */
  readonly attention?: Attention | undefined;
}

export interface QuickSwitcherSource {
  readonly projects: readonly {
    readonly projectId: string;
    readonly iconUrl?: string | null | undefined;
    readonly path?: string | undefined;
    readonly summary: { readonly title: string };
  }[];
  readonly attention?: ReadonlyMap<string, Attention> | undefined;
  /** Where the owner is: Settings links open over this page. */
  readonly location: AppLocation;
  readonly updateTo: string | null;
}

/** Every place the switcher can jump to, grouped in display order. Navigation only: no item acts. */
export function buildQuickSwitcherItems({ projects, attention, location, updateTo }: QuickSwitcherSource): QuickSwitcherItem[] {
  const items: QuickSwitcherItem[] = [{ id: 'home', group: 'Go to', label: 'Home', icon: 'house', href: homeHref() }];
  for (const project of projects) {
    items.push({ id: `project:${project.projectId}`, group: 'Go to', label: projectDisplayName(project.summary.title, project.path), icon: 'layers', project: { iconUrl: project.iconUrl }, href: projectHref(project.projectId, 'lead'), attention: attention?.get(project.projectId) });
  }
  items.push({ id: 'add-project', group: 'Go to', label: 'Add project', icon: 'plus', href: homeHref({ add: '1' }) });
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
