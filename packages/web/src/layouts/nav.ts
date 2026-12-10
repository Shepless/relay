import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { Bot, FileText, Gauge, KeyRound, MessagesSquare, MonitorPlay, Plug, Rocket, Server, Settings, SlidersHorizontal, SquareKanban, Workflow, Zap, type LucideIcon } from 'lucide-react';
import { useMemo, useSyncExternalStore } from 'react';

/**
 * The location hash is the one source of truth for where the owner is: `#/home`, `#/p/<projectId>/<screen>[?…]` and
 * `#/settings/<section>[?from=<projectId>]`. Nothing else (no state, no storage) remembers the project or the page.
 */

interface NavItem<Id extends string> {
  readonly id: Id;
  readonly label: string;
  readonly icon: LucideIcon;
}

/** The chosen project's workspace, in the sidebar's order. */
export const PROJECT_NAV = [
  { id: 'lead', label: 'Lead', icon: MessagesSquare },
  { id: 'work', label: 'Work', icon: SquareKanban },
  { id: 'releases', label: 'Releases', icon: Rocket },
  { id: 'preview', label: 'Preview', icon: MonitorPlay },
  { id: 'triggers', label: 'Triggers', icon: Zap },
  { id: 'documents', label: 'Documents', icon: FileText },
  { id: 'efficiency', label: 'Efficiency', icon: Gauge },
  { id: 'settings', label: 'Project settings', icon: Settings },
] as const satisfies readonly NavItem<string>[];

/** Relay's host-wide settings, in the Settings rail's order. */
export const SETTINGS_NAV = [
  { id: 'general', label: 'General', icon: SlidersHorizontal },
  { id: 'subscriptions', label: 'Subscriptions', icon: KeyRound },
  { id: 'integrations', label: 'Integrations', icon: Plug },
  { id: 'workflows', label: 'Workflows', icon: Workflow },
  { id: 'agents', label: 'Agents', icon: Bot },
  { id: 'server', label: 'Server & Updates', icon: Server },
] as const satisfies readonly NavItem<string>[];

export type ProjectScreen = (typeof PROJECT_NAV)[number]['id'];
export type SettingsSection = (typeof SETTINGS_NAV)[number]['id'];

/**
 * Where a hash points. `canonical` is set when the hash named the place by an alias, so the app can replace it with
 * the one true spelling. `legacyProject` is an old project-less link (`#/work`) the app resolves once it knows the
 * projects.
 */
export type AppLocation =
  | { readonly kind: 'home'; readonly params: URLSearchParams; readonly canonical?: string }
  | { readonly kind: 'project'; readonly projectId: string; readonly screen: ProjectScreen; readonly params: URLSearchParams; readonly canonical?: string }
  | { readonly kind: 'settings'; readonly section: SettingsSection; readonly fromProjectId: string | null; readonly params: URLSearchParams; readonly canonical?: string }
  | { readonly kind: 'legacyProject'; readonly screen: ProjectScreen; readonly params: URLSearchParams };

const SCREENS = new Set<string>(PROJECT_NAV.map((item) => item.id));
const SECTIONS = new Set<string>(SETTINGS_NAV.map((item) => item.id));
/** Old screen names, still in bookmarks and delivered notifications. */
const SCREEN_ALIASES: Readonly<Record<string, ProjectScreen>> = { knowledge: 'documents', 'project-settings': 'settings' };
/** The old flat project-less pages; `#/settings` is not one of them (it is the Settings root). */
const LEGACY_SCREENS = new Set<string>(['lead', 'work', 'releases', 'preview', 'triggers', 'documents', 'efficiency', 'knowledge', 'project-settings']);
/** The old flat host-wide pages and the Settings section each became. */
const LEGACY_SECTIONS: Readonly<Record<string, SettingsSection>> = {
  'system-settings': 'general', subscriptions: 'subscriptions', integrations: 'integrations', workflows: 'workflows', agents: 'agents',
};

const isScreen = (value: string): value is ProjectScreen => SCREENS.has(value);
const isSection = (value: string): value is SettingsSection => SECTIONS.has(value);

const withQuery = (path: string, params: URLSearchParams): string => {
  const query = params.toString();
  return query === '' ? path : `${path}?${query}`;
};

const paramsOf = (params: Readonly<Record<string, string | undefined>> = {}): URLSearchParams =>
  new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined));

const projectPath = (projectId: string, screen: ProjectScreen): string => `#/p/${encodeURIComponent(projectId)}/${screen}`;

export const homeHref = (params?: Readonly<Record<string, string | undefined>>): string => withQuery('#/home', paramsOf(params));

export const projectHref = (projectId: string, screen: ProjectScreen, params?: Readonly<Record<string, string | undefined>>): string =>
  withQuery(projectPath(projectId, screen), paramsOf(params));

export const settingsHref = (section: SettingsSection, fromProjectId?: string | null): string =>
  withQuery(`#/settings/${section}`, paramsOf({ from: fromProjectId ?? undefined }));

/** A screen name as written, its alias resolved; `#/…/work?tab=releases` is the old spelling of Releases. */
function screenOf(name: string, params: URLSearchParams): { readonly screen: ProjectScreen; readonly params: URLSearchParams } | null {
  if (name === 'work' && params.get('tab') === 'releases') {
    const rest = new URLSearchParams(params);
    rest.delete('tab');
    return { screen: 'releases', params: rest };
  }
  const screen = SCREEN_ALIASES[name] ?? name;
  return isScreen(screen) ? { screen, params } : null;
}

type Place = Exclude<AppLocation, { readonly kind: 'legacyProject' }>;

/** A project's page; an unknown or missing page is its Lead chat. */
function projectPlace(id: string, name: string | undefined, params: URLSearchParams): Place {
  const resolved = (name === undefined ? null : screenOf(name, params)) ?? { screen: 'lead' as const, params };
  return { kind: 'project', projectId: safeDecode(id), ...resolved };
}

/** A Settings section, by its name or its old flat page's; an unknown or missing one is General. */
function settingsPlace(named: string, params: URLSearchParams): Place {
  return { kind: 'settings', section: isSection(named) ? named : 'general', fromProjectId: params.get('from'), params };
}

function placeOf(segments: readonly string[], params: URLSearchParams): AppLocation {
  const [first = 'home', second, third] = segments;
  if (first === 'p' && second !== undefined) return projectPlace(second, third, params);
  if (first === 'settings') return settingsPlace(second ?? 'general', params);
  const legacySection = LEGACY_SECTIONS[first];
  if (legacySection !== undefined) return settingsPlace(legacySection, params);
  const legacy = LEGACY_SCREENS.has(first) && segments.length === 1 ? screenOf(first, params) : null;
  if (legacy !== null) return { kind: 'legacyProject', ...legacy };
  return { kind: 'home', params: first === 'home' && segments.length <= 1 ? params : new URLSearchParams() };
}

/** The one true spelling of a place. */
function canonicalHref(place: Place): string {
  if (place.kind === 'project') return withQuery(projectPath(place.projectId, place.screen), place.params);
  if (place.kind === 'settings') return withQuery(`#/settings/${place.section}`, place.params);
  return withQuery('#/home', place.params);
}

/** Where a location hash points; anything it cannot read is Home. */
export function parseHash(hash: string): AppLocation {
  const shown = hash.replace(/^#/, '');
  const at = shown.indexOf('?');
  const path = at === -1 ? shown : shown.slice(0, at);
  const place = placeOf(path.split('/').filter((segment) => segment !== ''), new URLSearchParams(at === -1 ? '' : shown.slice(at + 1)));
  if (place.kind === 'legacyProject') return place;
  // Set only when the hash differs from the place's one true spelling, so replacing it never loops.
  const canonical = canonicalHref(place);
  return canonical === `#${shown}` ? place : { ...place, canonical };
}

const safeDecode = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/** Told by `navigate` itself: a replace fires no browser event, and a push's `hashchange` comes a task later. */
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('hashchange', listener);
  window.addEventListener('popstate', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('hashchange', listener);
    window.removeEventListener('popstate', listener);
  };
}

/**
 * Goes to `href`: a new Back entry by default, or with `replace` in place of the current one (redirects, aliases,
 * clearing transient parameters). Going where the owner already is does nothing.
 */
export function navigate(href: string, options: { readonly replace?: boolean } = {}): void {
  if (href === window.location.hash) return;
  if (options.replace === true) window.history.replaceState(window.history.state, '', href);
  else window.location.hash = href;
  for (const listener of listeners) listener();
}

const currentHash = () => window.location.hash;

/** Where the location hash points now, following Back, Forward, links and `navigate`. */
export function useLocation(): AppLocation {
  const hash = useSyncExternalStore(subscribe, currentHash, () => '');
  return useMemo(() => parseHash(hash), [hash]);
}

/** The project the location is in now, read when a link is made; null outside a project. */
const currentProjectId = (): string | null => {
  const location = parseHash(window.location.hash);
  return location.kind === 'project' ? location.projectId : null;
};

/**
 * Transitional, for screens not yet handed their project's links (removed once they are): an old flat page name made
 * into a link in the project the location is in now.
 */
export function hrefOf(route: 'work' | 'releases' | 'preview' | 'knowledge' | 'integrations'): string {
  const projectId = currentProjectId();
  if (route === 'integrations') return settingsHref('integrations', projectId);
  return projectId === null ? `#/${route}` : projectHref(projectId, route === 'knowledge' ? 'documents' : route);
}

/** The roadmap items a link opens the Work screen on. */
export interface WorkTarget {
  readonly sliceIds: readonly SliceId[];
  readonly milestoneIds: readonly MilestoneId[];
}

/**
 * The Work screen's Roadmap opened on exactly `target`: its first milestone selected, its slices (`hl`) and milestones
 * (`hlm`) highlighted; in `projectId`, else the project the location is in now.
 */
export function workHref({ sliceIds, milestoneIds }: WorkTarget, projectId: string | null = currentProjectId()): string {
  const params = new URLSearchParams({ tab: 'roadmap' });
  if (milestoneIds[0] !== undefined) params.set('milestone', milestoneIds[0]);
  if (sliceIds.length > 0) params.set('hl', sliceIds.join(','));
  if (milestoneIds.length > 0) params.set('hlm', milestoneIds.join(','));
  return withQuery(projectId === null ? '#/work' : projectPath(projectId, 'work'), params);
}

const currentQuery = () => {
  const hash = window.location.hash;
  const at = hash.indexOf('?');
  return at === -1 ? '' : hash.slice(at + 1);
};

/** The parameters the location hash carries after its `?`, following back and forward. */
export function useHashParams(): URLSearchParams {
  const query = useSyncExternalStore(subscribe, currentQuery, () => '');
  return useMemo(() => new URLSearchParams(query), [query]);
}
