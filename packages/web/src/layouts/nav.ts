import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useMemo, useSyncExternalStore, type MouseEvent } from 'react';

/**
 * The location hash is the one source of truth for where the owner is: `#/home` or `#/p/<projectId>/<screen>[?…]`, with
 * System settings an overlay on either: `?settings=<section>[.<tab>]`. Nothing else (no state, no storage) remembers the
 * project, the page or the open settings. The old `#/settings…` pages are only ever read, then replaced by the overlay.
 */

interface NavItem<Id extends string> {
  readonly id: Id;
  readonly label: string;
}

/** The chosen project's workspace, in the sidebar's order. */
export const PROJECT_NAV = [
  { id: 'lead', label: 'Lead' },
  { id: 'work', label: 'Work' },
  { id: 'releases', label: 'Releases' },
  { id: 'preview', label: 'Preview' },
  { id: 'triggers', label: 'Triggers' },
  { id: 'documents', label: 'Documents' },
  { id: 'efficiency', label: 'Efficiency' },
  { id: 'settings', label: 'Project settings' },
] as const satisfies readonly NavItem<string>[];

/** Relay's host-wide settings, in the Settings dock's order. */
export const SETTINGS_NAV = [
  { id: 'general', label: 'General' },
  { id: 'subscriptions', label: 'Subscriptions' },
  { id: 'connections', label: 'Connections' },
  { id: 'workflows', label: 'Workflows' },
  { id: 'server', label: 'Server & Updates' },
] as const satisfies readonly NavItem<string>[];

export type ProjectScreen = (typeof PROJECT_NAV)[number]['id'];
export type SettingsSection = (typeof SETTINGS_NAV)[number]['id'];

/** Each section's tabs in display order: the first is the default, and none means one panel with no tab bar. */
export const SETTINGS_TABS: Readonly<Record<SettingsSection, readonly string[]>> = {
  general: ['appearance', 'lead', 'notifications', 'rules'],
  subscriptions: ['accounts', 'usage'],
  connections: ['registries', 'tools'],
  workflows: [],
  server: ['host', 'access', 'updates', 'resources', 'upkeep'],
};

/** The open System settings: a section and, unless it is the section's default, its tab. */
export interface SettingsOverlay {
  readonly section: SettingsSection;
  readonly tab: string | null;
}

/**
 * Where a hash points. `params` are the underlying page's alone (never `settings`); `settings` is the overlay open on it.
 * `canonical` is set when the hash named the place by an alias, so the app can replace it with the one true spelling.
 * `legacyProject` is an old project-less link (`#/work`) the app resolves once it knows the projects.
 */
export type AppLocation =
  | { readonly kind: 'home'; readonly params: URLSearchParams; readonly settings: SettingsOverlay | null; readonly canonical?: string }
  | { readonly kind: 'project'; readonly projectId: string; readonly screen: ProjectScreen; readonly params: URLSearchParams; readonly settings: SettingsOverlay | null; readonly canonical?: string }
  | { readonly kind: 'legacyProject'; readonly screen: ProjectScreen; readonly params: URLSearchParams; readonly settings: SettingsOverlay | null };

const SCREENS = new Set<string>(PROJECT_NAV.map((item) => item.id));
const SECTIONS = new Set<string>(SETTINGS_NAV.map((item) => item.id));
/** Old screen names, still in bookmarks and delivered notifications. */
const SCREEN_ALIASES: Readonly<Record<string, ProjectScreen>> = { knowledge: 'documents', 'project-settings': 'settings' };
/** The old flat project-less pages. */
const LEGACY_SCREENS = new Set<string>(['lead', 'work', 'releases', 'preview', 'triggers', 'documents', 'efficiency', 'knowledge', 'project-settings']);
/** The old flat host-wide pages (and the retired Agents page, now part of Workflows) and the Settings section each became. */
const LEGACY_SECTIONS: ReadonlyMap<string, SettingsSection> = new Map<string, SettingsSection>([
  ['system-settings', 'general'], ['subscriptions', 'subscriptions'], ['integrations', 'connections'], ['connections', 'connections'], ['workflows', 'workflows'], ['agents', 'workflows'],
]);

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
function projectPlace(projectId: string, name: string | undefined, params: URLSearchParams, settings: SettingsOverlay | null): Place {
  const resolved = (name === undefined ? null : screenOf(name, params)) ?? { screen: 'lead' as const, params };
  return { kind: 'project', projectId, ...resolved, settings };
}

/** A section by its name or its old page's (`agents` is now Workflows); an unknown one is General. */
const sectionOf = (name: string): SettingsSection => (isSection(name) ? name : (LEGACY_SECTIONS.get(name) ?? 'general'));

/** A tab only when it is one of the section's own and not its default, which is the section alone. */
const tabOf = (section: SettingsSection, tab: string | null): string | null => (tab !== null && SETTINGS_TABS[section].indexOf(tab) > 0 ? tab : null);

/** `server.updates`, `general`, an old section's name: whatever `?settings=` holds, as the overlay it means. */
function overlayOf(raw: string): SettingsOverlay {
  const dot = raw.indexOf('.');
  const section = sectionOf(dot === -1 ? raw : raw.slice(0, dot));
  return { section, tab: tabOf(section, dot === -1 ? null : raw.slice(dot + 1)) };
}

const overlayParam = ({ section, tab }: SettingsOverlay): string => (tab === null ? section : `${section}.${tab}`);

/** An old `#/settings[/<section>][?from=<project>]` page (or flat page), as its overlay on that project's Lead, else on Home. */
function legacySettingsPlace(named: string | undefined, params: URLSearchParams): Place {
  const section = named === undefined ? 'general' : sectionOf(named);
  const settings = { section, tab: tabOf(section, params.get('tab')) };
  const from = params.get('from') ?? '';
  return from === '' ? { kind: 'home', params: new URLSearchParams(), settings } : projectPlace(from, undefined, new URLSearchParams(), settings);
}

function placeOf(segments: readonly string[], params: URLSearchParams, settings: SettingsOverlay | null): AppLocation {
  const [first = 'home', second, third] = segments;
  if (first === 'p' && second !== undefined) return projectPlace(safeDecode(second), third, params, settings);
  if (first === 'settings') return legacySettingsPlace(second, params);
  const legacySection = LEGACY_SECTIONS.get(first);
  if (legacySection !== undefined) return legacySettingsPlace(legacySection, params);
  const legacy = LEGACY_SCREENS.has(first) && segments.length === 1 ? screenOf(first, params) : null;
  if (legacy !== null) return { kind: 'legacyProject', ...legacy, settings };
  return { kind: 'home', params: first === 'home' && segments.length <= 1 ? params : new URLSearchParams(), settings };
}

/** A place's hash with `settings` as the overlay on it: the page's own parameters first, so the page never sees the overlay's. */
function placeHref(place: Place, settings: SettingsOverlay | null): string {
  const params = new URLSearchParams(place.params);
  if (settings !== null) params.set('settings', overlayParam(settings));
  return withQuery(place.kind === 'project' ? projectPath(place.projectId, place.screen) : '#/home', params);
}

/** The page under the overlay; an old project-less link has none yet, so Home. */
const underlying = (location: AppLocation): Place => (location.kind === 'legacyProject' ? { kind: 'home', params: new URLSearchParams(), settings: null } : location);

/** `location`'s page with `section` (opened on `tab`, unless that is not one of its tabs or is its default) over it. */
export const settingsOverlayHref = (location: AppLocation, section: SettingsSection, tab: string | null = null): string =>
  placeHref(underlying(location), { section, tab: tabOf(section, tab) });

/**
 * Opens `section` (on `tab`) over the page the owner is on now, so nothing beneath unmounts. From a closed Settings it is a
 * new Back entry; while Settings is already open it replaces, so Back still closes in one step.
 */
export function openSettings(section: SettingsSection, tab: string | null = null, options?: { readonly replace?: boolean }): void {
  const location = parseHash(currentHash());
  navigate(settingsOverlayHref(location, section, tab), options ?? { replace: location.settings !== null });
}

/** `location`'s page with no settings over it. */
export const settingsCloseHref = (location: AppLocation): string => placeHref(underlying(location), null);

/** Where a location hash points; anything it cannot read is Home. */
export function parseHash(hash: string): AppLocation {
  const shown = hash.replace(/^#/, '');
  const at = shown.indexOf('?');
  const path = at === -1 ? shown : shown.slice(0, at);
  const query = new URLSearchParams(at === -1 ? '' : shown.slice(at + 1));
  const raw = query.get('settings') ?? '';
  query.delete('settings');
  const place = placeOf(path.split('/').filter((segment) => segment !== ''), query, raw === '' ? null : overlayOf(raw));
  if (place.kind === 'legacyProject') return place;
  // Set only when the hash differs from the place's one true spelling, so replacing it never loops.
  const canonical = placeHref(place, place.settings);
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

type DrillDirection = 'push' | 'pop' | null;

const hasParam = (params: URLSearchParams, key: string): boolean => {
  const value = params.get(key);
  return value !== null && value !== '';
};

/** How deep the owner has drilled within the current screen (0 on home or a top-level list). */
export function navDepthOf(location: AppLocation): number {
  if (location.kind !== 'project') return 0;
  let depth = 0;
  if (hasParam(location.params, 'milestone') || hasParam(location.params, 'release') || hasParam(location.params, 'trigger')) depth += 1;
  if (hasParam(location.params, 'slice') || hasParam(location.params, 'run')) depth += 1;
  return depth;
}

const screenKeyOf = (location: AppLocation): string =>
  location.kind === 'project' ? `${location.kind}:${location.projectId}:${location.screen}` : location.kind;

const DRILL_KEYS = ['milestone', 'slice', 'release', 'trigger', 'run'] as const;

const drillTargetOf = (location: AppLocation): string =>
  location.kind === 'project'
    ? DRILL_KEYS.map((key) => encodeURIComponent(location.params.get(key) ?? '')).join('|')
    : '';

let lastNav: { readonly hash: string; readonly key: string; readonly depth: number; readonly target: string; readonly dir: DrillDirection } | null = null;

function syncDrillState(hash: string): DrillDirection {
  if (lastNav !== null && lastNav.hash === hash) return lastNav.dir;
  const location = parseHash(hash);
  const key = screenKeyOf(location);
  const depth = navDepthOf(location);
  const target = drillTargetOf(location);
  const dir: DrillDirection = lastNav === null || lastNav.key !== key
    ? null
    : depth > lastNav.depth ? 'push'
      : depth < lastNav.depth ? 'pop'
        : depth > 0 && target !== lastNav.target ? 'push'
          : null;
  lastNav = { hash, key, depth, target, dir };
  return dir;
}

const SETTINGS_PUSHED = 'relaySettingsPushed';
const TRAIL_INDEX = 'relayTrail';

interface PendingHistoryOp {
  readonly kind: 'push' | 'replace';
  readonly href: string;
  readonly idx: number;
  readonly opensSettings: boolean;
}

interface PendingUnwind {
  targetIdx: number;
  ops: PendingHistoryOp[];
}

let trail: string[] = [];
let trailCursor = -1;
let pendingHref: string | null = null;
let pendingUnwind: PendingUnwind | null = null;
let windowListenersAttached = false;

const stateObj = (state: unknown): Record<string, unknown> | null =>
  state !== null && typeof state === 'object' ? (state as Record<string, unknown>) : null;

const trailIndexOf = (state: unknown): number | null => {
  const value = stateObj(state)?.[TRAIL_INDEX];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
};

const canonicalHref = (href: string): string => {
  const location = parseHash(href);
  return 'canonical' in location && location.canonical !== undefined ? location.canonical : href;
};

const notify = (): void => {
  for (const listener of listeners) listener();
};

const applyHistoryOp = (op: PendingHistoryOp): void => {
  if (op.kind === 'replace') {
    window.history.replaceState({ ...stateObj(window.history.state), [TRAIL_INDEX]: op.idx }, '', op.href);
    return;
  }
  const nextState: Record<string, unknown> = { [TRAIL_INDEX]: op.idx };
  if (op.opensSettings) nextState[SETTINGS_PUSHED] = true;
  window.history.pushState(nextState, '', op.href);
};

const syncTrailFromBrowser = (): void => {
  const idx = trailIndexOf(window.history.state);
  const currentCanon = canonicalHref(window.location.hash);
  if (idx !== null && idx < trail.length && trail[idx] === currentCanon) {
    trailCursor = idx;
  } else {
    trail = [];
    trailCursor = -1;
  }
};

function handlePopState(): void {
  const idx = trailIndexOf(window.history.state);
  if (pendingUnwind !== null) {
    if (idx !== null && idx > pendingUnwind.targetIdx) {
      window.history.go(pendingUnwind.targetIdx - idx);
      return;
    }
    if (idx !== null && idx !== pendingUnwind.targetIdx) return;
    const ops = idx === pendingUnwind.targetIdx ? pendingUnwind.ops : [];
    pendingUnwind = null;
    pendingHref = null;
    if (ops.length > 0) {
      for (const op of ops) applyHistoryOp(op);
    } else {
      syncTrailFromBrowser();
    }
    notify();
    return;
  }
  pendingHref = null;
  syncTrailFromBrowser();
  notify();
}

function handleHashChange(): void {
  if (pendingUnwind !== null) return;
  pendingHref = null;
  syncTrailFromBrowser();
  notify();
}

function attachWindowListeners(): void {
  if (windowListenersAttached || typeof window === 'undefined') return;
  windowListenersAttached = true;
  window.addEventListener('popstate', handlePopState);
  window.addEventListener('hashchange', handleHashChange);
}

function ensureTrail(currentCanon: string): void {
  if (pendingUnwind !== null) return;
  const idx = trailIndexOf(window.history.state);
  if (idx !== null && idx < trail.length && trail[idx] === currentCanon) {
    trailCursor = idx;
    return;
  }
  trail = [currentCanon];
  trailCursor = 0;
  window.history.replaceState({ ...stateObj(window.history.state), [TRAIL_INDEX]: 0 }, '', window.location.href);
}

const isClimbingUp = (current: AppLocation, next: AppLocation): boolean =>
  current.kind === 'project' && next.kind === 'project'
  && screenKeyOf(current) === screenKeyOf(next)
  && navDepthOf(next) < navDepthOf(current);

function recordHistoryOp(op: PendingHistoryOp): void {
  if (pendingUnwind !== null) {
    pendingUnwind.ops.push(op);
    pendingHref = op.href;
    return;
  }
  applyHistoryOp(op);
}

function unwindTo(rewindIdx: number, nextCanon: string): void {
  trail = trail.slice(0, rewindIdx + 1);
  trailCursor = rewindIdx;
  pendingHref = nextCanon;
  if (pendingUnwind !== null) {
    if (rewindIdx >= pendingUnwind.targetIdx) {
      const keepCount = pendingUnwind.ops.findLastIndex((op) => op.idx <= rewindIdx);
      pendingUnwind.ops = pendingUnwind.ops.slice(0, keepCount + 1);
    } else {
      // Wait for the in-flight popstate to report its actual index before issuing the next relative go(delta).
      pendingUnwind.targetIdx = rewindIdx;
      pendingUnwind.ops = [];
    }
    notify();
    return;
  }
  const delta = rewindIdx - (trailIndexOf(window.history.state) ?? trailCursor);
  pendingUnwind = { targetIdx: rewindIdx, ops: [] };
  notify();
  window.history.go(delta);
}

function subscribe(listener: () => void): () => void {
  attachWindowListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) lastNav = null;
  };
}

/**
 * Goes to `href`: a new Back entry by default, or with `replace` in place of the current one (redirects, aliases,
 * clearing transient parameters). Revisiting an earlier trail entry unwinds browser history back to it so Back never
 * loops; climbing up a drill hierarchy from a direct deep link replaces in place so Back never returns to the closed child.
 */
export function navigate(href: string, options: { readonly replace?: boolean } = {}): void {
  const current = currentHash();
  if (href === current) return;
  attachWindowListeners();
  const currentCanon = canonicalHref(current);
  const nextCanon = canonicalHref(href);
  ensureTrail(currentCanon);

  const currentLoc = parseHash(current);
  const nextLoc = parseHash(href);
  if (options.replace === true) {
    trail[trailCursor] = nextCanon;
    recordHistoryOp({ kind: 'replace', href, idx: trailCursor, opensSettings: false });
    notify();
    return;
  }
  const rewindIdx = trailCursor > 0 ? trail.lastIndexOf(nextCanon, trailCursor - 1) : -1;
  if (rewindIdx >= 0) {
    unwindTo(rewindIdx, nextCanon);
    return;
  }
  if (isClimbingUp(currentLoc, nextLoc)) {
    trail[trailCursor] = nextCanon;
    recordHistoryOp({ kind: 'replace', href, idx: trailCursor, opensSettings: false });
    notify();
    return;
  }
  const opensSettings = currentLoc.settings === null && nextLoc.settings !== null;
  trail = trail.slice(0, trailCursor + 1);
  trail.push(nextCanon);
  trailCursor = trail.length - 1;
  // Remembered on the entry itself, so closing can step Back over it instead of stacking a copy of the page beneath.
  recordHistoryOp({ kind: 'push', href, idx: trailCursor, opensSettings });
  notify();
}

/**
 * Closes the open settings: Back when the owner's own navigation pushed them over the page (so Back never lands on a duplicate
 * of it), else replaced away (a link that arrived with settings open has no page entry beneath to return to).
 */
export function closeSettings(location: AppLocation): void {
  // Back lands asynchronously: a second close before it does would step Back past the page beneath.
  if (steppingBack) return;
  const state = window.history.state as Record<string, unknown> | null;
  if (state?.[SETTINGS_PUSHED] === true) {
    steppingBack = true;
    window.addEventListener('popstate', () => (steppingBack = false), { once: true });
    window.history.back();
  } else {
    navigate(settingsCloseHref(location), { replace: true });
  }
}

let steppingBack = false;

/**
 * Follows an in-app link's unmodified primary click through `navigate`, so it records what `navigate` remembers (such as
 * settings pushed over the page); a modified click keeps the browser's own handling (new tab, window).
 */
export function followLink(event: MouseEvent<HTMLAnchorElement>): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(event.currentTarget.getAttribute('href') ?? '');
}

const currentHash = (): string => pendingHref ?? window.location.hash;

/** Where the location hash points now, following Back, Forward, links and `navigate`. */
export function useLocation(): AppLocation {
  const hash = useSyncExternalStore(subscribe, currentHash, () => '');
  return useMemo(() => parseHash(hash), [hash]);
}

/**
 * Whether the latest navigation drilled deeper (`'push'`), switched drill targets at the same depth (`'push'`),
 * or stepped back (`'pop'`) on the same screen.
 * Shared across the active hash store so newly mounted drill panes and returning lists read the transition on frame 1.
 */
export function useDrillDirection(): DrillDirection {
  const hash = useSyncExternalStore(subscribe, currentHash, () => '');
  return syncDrillState(hash);
}

/** Active drill target key (`milestone|slice|release|trigger|run`) for restarting directional drill animations on target changes. */
export function useDrillTargetKey(): string {
  const hash = useSyncExternalStore(subscribe, currentHash, () => '');
  return useMemo(() => drillTargetOf(parseHash(hash)), [hash]);
}

/** The roadmap items a link opens the Work screen on. */
export interface WorkTarget {
  readonly sliceIds: readonly SliceId[];
  readonly milestoneIds: readonly MilestoneId[];
}

/**
 * The Work screen's Roadmap opened on exactly `target`: its first milestone selected, its slices (`hl`) and milestones
 * (`hlm`) highlighted; in `projectId`.
 */
export function workHref({ sliceIds, milestoneIds }: WorkTarget, projectId: string): string {
  const params = new URLSearchParams({ tab: 'roadmap' });
  if (milestoneIds[0] !== undefined) params.set('milestone', milestoneIds[0]);
  if (sliceIds.length > 0) params.set('hl', sliceIds.join(','));
  if (milestoneIds.length > 0) params.set('hlm', milestoneIds.join(','));
  return withQuery(projectPath(projectId, 'work'), params);
}
