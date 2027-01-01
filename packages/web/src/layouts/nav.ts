import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';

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
  { id: 'prototypes', label: 'Prototypes' },
  { id: 'work', label: 'Work' },
  { id: 'architecture', label: 'Code' },
  { id: 'releases', label: 'Releases' },
  { id: 'preview', label: 'Preview' },
  { id: 'documents', label: 'Documents' },
  { id: 'triggers', label: 'Triggers' },
  { id: 'efficiency', label: 'Efficiency' },
  { id: 'settings', label: 'Project settings' },
] as const satisfies readonly NavItem<string>[];

/** Relay's host-wide settings, in the Settings dock's order. */
export const SETTINGS_NAV = [
  { id: 'general', label: 'General' },
  { id: 'subscriptions', label: 'Accounts & Connections' },
  { id: 'workers', label: 'Workers' },
  { id: 'workflows', label: 'Workflows' },
  { id: 'server', label: 'Server & Updates' },
] as const satisfies readonly NavItem<string>[];

export type ProjectScreen = (typeof PROJECT_NAV)[number]['id'];
export type SettingsSection = (typeof SETTINGS_NAV)[number]['id'];

/** Each section's tabs in display order: the first is the default, and none means one panel with no tab bar. */
export const SETTINGS_TABS: Readonly<Record<SettingsSection, readonly string[]>> = {
  general: ['appearance', 'lead', 'notifications', 'rules'],
  subscriptions: ['accounts', 'usage', 'registries', 'tools', 'work'],
  workers: [],
  workflows: [],
  server: ['access', 'updates', 'resources', 'upkeep'],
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
  /** `root`: the hash names no page at all (`''`, `#/`), which the preview host shows as the launcher. */
  | { readonly kind: 'home'; readonly params: URLSearchParams; readonly settings: SettingsOverlay | null; readonly canonical?: string; readonly root?: true }
  /** The standalone Preview Launcher, which has no settings overlay. */
  | { readonly kind: 'previews'; readonly params: URLSearchParams; readonly settings: null; readonly canonical?: string }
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
  ['system-settings', 'general'], ['subscriptions', 'subscriptions'], ['integrations', 'subscriptions'], ['connections', 'subscriptions'], ['workflows', 'workflows'], ['agents', 'workflows'],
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

const previewsHref = (): string => '#/previews';

export const projectHref = (projectId: string, screen: ProjectScreen, params?: Readonly<Record<string, string | undefined>>): string =>
  withQuery(projectPath(projectId, screen), paramsOf(params));

/** The Prototypes page, opened on one prototype when `sessionId` names it. */
export const prototypeHref = (projectId: string, sessionId?: string, extra?: Readonly<Record<string, string | undefined>>): string =>
  projectHref(projectId, 'prototypes', { prototype: sessionId, ...extra });

/** A screen name as written, its alias resolved; `#/…/work?tab=releases` is the old spelling of Releases. */
function screenOf(name: string, params: URLSearchParams): { readonly screen: ProjectScreen; readonly params: URLSearchParams } | null {
  if (name === 'work' && params.get('tab') === 'releases') {
    const rest = new URLSearchParams(params);
    rest.delete('tab');
    return { screen: 'releases', params: rest };
  }
  // Prototypes used to live inside Work; old bookmarks and delivered notifications still say so.
  if (name === 'work' && (params.get('view') === 'worktrees' || params.has('worktree'))) {
    const rest = new URLSearchParams(params);
    const opened = rest.get('worktree');
    rest.delete('view');
    rest.delete('worktree');
    if (opened !== null) rest.set('prototype', opened);
    return { screen: 'prototypes', params: rest };
  }
  // The retired Inbox page, still in bookmarks, is Lead's Inbox panel.
  if (name === 'inbox') {
    const rest = new URLSearchParams(params);
    rest.delete('tab');
    rest.set('panel', 'inbox');
    return { screen: 'lead', params: rest };
  }
  const screen = SCREEN_ALIASES[name] ?? name;
  return isScreen(screen) ? { screen, params } : null;
}

type Place = Exclude<AppLocation, { readonly kind: 'legacyProject' }>;

/** `?role=<id>` is the old spelling of `?part=<id>`. */
function withPartParam(params: URLSearchParams): URLSearchParams {
  const role = params.get('role');
  if (role === null) return params;
  const next = new URLSearchParams(params);
  next.delete('role');
  if (!next.get('part') && role !== '') next.set('part', role);
  return next;
}

/** A project's page; an unknown or missing page is its Lead chat. */
function projectPlace(projectId: string, name: string | undefined, params: URLSearchParams, settings: SettingsOverlay | null): Place {
  const resolved = (name === undefined ? null : screenOf(name, params)) ?? { screen: 'lead' as const, params };
  if (resolved.screen === 'architecture') return { kind: 'project', projectId, screen: 'architecture', params: withPartParam(resolved.params), settings };
  return { kind: 'project', projectId, ...resolved, settings };
}

/** A section by its name or its old page's (`agents` is now Workflows); an unknown one is General. */
const sectionOf = (name: string): SettingsSection => (isSection(name) ? name : (LEGACY_SECTIONS.get(name) ?? 'general'));

/** A tab only when it is one of the section's own and not its default, which is the section alone. */
const tabOf = (section: SettingsSection, tab: string | null): string | null => (tab !== null && SETTINGS_TABS[section].indexOf(tab) > 0 ? tab : null);

/** The overlay a section name and tab mean, the retired `connections` section and `server` Workers and Host tabs included. */
function settingsOf(name: string, tab: string | null): SettingsOverlay {
  if (name === 'connections' || name === 'integrations') return { section: 'subscriptions', tab: tab === 'tools' || tab === 'work' ? tab : 'registries' };
  if (name === 'server' && (tab === 'workers' || tab === 'host')) return { section: 'workers', tab: null };
  const section = sectionOf(name);
  return { section, tab: tabOf(section, tab) };
}

/** `server.updates`, `general`, an old section's name: whatever `?settings=` holds, as the overlay it means. */
function overlayOf(raw: string): SettingsOverlay {
  const dot = raw.indexOf('.');
  return dot === -1 ? settingsOf(raw, null) : settingsOf(raw.slice(0, dot), raw.slice(dot + 1));
}

const overlayParam = ({ section, tab }: SettingsOverlay): string => (tab === null ? section : `${section}.${tab}`);

/** An old `#/settings[/<section>][?from=<project>]` page (or flat page), as its overlay on that project's Lead, else on Home. */
function legacySettingsPlace(named: string | undefined, params: URLSearchParams): Place {
  const settings = settingsOf(named ?? 'general', params.get('tab'));
  const from = params.get('from') ?? '';
  return from === '' ? { kind: 'home', params: new URLSearchParams(), settings } : projectPlace(from, undefined, new URLSearchParams(), settings);
}

function placeOf(segments: readonly string[], params: URLSearchParams, settings: SettingsOverlay | null): AppLocation {
  const [first = 'home', second, third] = segments;
  if (first === 'p' && second !== undefined) return projectPlace(safeDecode(second), third, params, settings);
  if (first === 'settings') return legacySettingsPlace(second, params);
  if (first === 'previews') return { kind: 'previews', params: new URLSearchParams(), settings: null };
  if (LEGACY_SECTIONS.has(first)) return legacySettingsPlace(first, params);
  const legacy = LEGACY_SCREENS.has(first) && segments.length === 1 ? screenOf(first, params) : null;
  if (legacy !== null) return { kind: 'legacyProject', ...legacy, settings };
  return homePlace(segments, params, settings);
}

/** Home, which anything unreadable is too; marked when the hash names no page at all. */
function homePlace(segments: readonly string[], params: URLSearchParams, settings: SettingsOverlay | null): Place {
  const [first = 'home'] = segments;
  const home = { kind: 'home', params: first === 'home' && segments.length <= 1 ? params : new URLSearchParams(), settings } as const;
  return segments.length === 0 && settings === null ? { ...home, root: true } : home;
}

/** A place's hash with `settings` as the overlay on it: the page's own parameters first, so the page never sees the overlay's. */
function placeHref(place: Place, settings: SettingsOverlay | null): string {
  if (place.kind === 'previews') return previewsHref();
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
  const location = currentLocation();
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

/** What opens one level below a screen's list. */
const DETAIL_KEYS = ['milestone', 'release', 'trigger', 'part', 'item', 'edge', 'concern'] as const;
/** What opens inside one of those: a milestone's slice, a trigger's run, an architecture part's issue. */
const NESTED_KEYS = ['slice', 'run', 'issue'] as const;

/** How deep the owner has drilled within the current screen (0 on home or a top-level list). */
export function navDepthOf(location: AppLocation): number {
  if (location.kind !== 'project') return 0;
  const has = (key: string) => hasParam(location.params, key);
  return Number(DETAIL_KEYS.some(has)) + Number(NESTED_KEYS.some(has));
}

const screenKeyOf = (location: AppLocation): string =>
  location.kind === 'project' ? `${location.kind}:${location.projectId}:${location.screen}` : location.kind;

const DRILL_KEYS = ['milestone', 'slice', 'release', 'trigger', 'run', 'part', 'item', 'edge', 'concern', 'issue'] as const;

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
const TRAIL_STACK = 'relayStack';

type NavRank = 0 | 1 | 2 | 3 | 4;

interface PendingHistoryOp {
  readonly kind: 'push' | 'replace';
  readonly href: string;
  readonly idx: number;
  readonly stack: readonly string[];
  readonly opensSettings: boolean;
}

interface PendingUnwind {
  targetIdx: number;
  ops: PendingHistoryOp[];
}

type SpineChange =
  | { readonly kind: 'noop' }
  | { readonly kind: 'unwind'; readonly idx: number; readonly href: string }
  | { readonly kind: 'replace'; readonly cutIdx: number; readonly entries: readonly string[]; readonly startKind: 'replace' | 'push'; readonly opensSettings?: boolean };

let trail: string[] = [];
let trailCursor = -1;
let pendingHref: string | null = null;
let pendingUnwind: PendingUnwind | null = null;
let windowListenersAttached = false;

const navRankOf = (location: AppLocation): NavRank => {
  if (location.kind !== 'project') return 0;
  if (location.screen === 'lead') return 1;
  return Math.min(4, 2 + navDepthOf(location)) as NavRank;
};

const isLeadOf = (location: AppLocation, projectId: string): boolean =>
  location.kind === 'project' && location.projectId === projectId && location.screen === 'lead';

const isBareLead = (location: AppLocation): location is Extract<AppLocation, { readonly kind: 'project' }> =>
  location.kind === 'project' && location.screen === 'lead' && !hasParam(location.params, 'chat')
  && !hasParam(location.params, 'run') && location.settings === null;

const stateObj = (state: unknown): Record<string, unknown> | null =>
  state !== null && typeof state === 'object' ? (state as Record<string, unknown>) : null;

const trailIndexOf = (state: unknown): number | null => {
  const value = stateObj(state)?.[TRAIL_INDEX];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
};

const stackOf = (state: unknown, idx: number, currentCanon: string): string[] | null => {
  const raw = stateObj(state)?.[TRAIL_STACK];
  if (!Array.isArray(raw) || raw.length !== idx + 1 || raw[idx] !== currentCanon) return null;
  return raw.every((entry): entry is string => typeof entry === 'string') ? [...raw] : null;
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
    const nextState: Record<string, unknown> = {
      ...stateObj(window.history.state),
      [TRAIL_INDEX]: op.idx,
      [TRAIL_STACK]: op.stack,
    };
    if (parseHash(op.href).settings === null) delete nextState[SETTINGS_PUSHED];
    window.history.replaceState(nextState, '', op.href);
    return;
  }
  const nextState: Record<string, unknown> = { [TRAIL_INDEX]: op.idx, [TRAIL_STACK]: op.stack };
  if (op.opensSettings) nextState[SETTINGS_PUSHED] = true;
  window.history.pushState(nextState, '', op.href);
};

const restoreTrail = (idx: number | null, currentCanon: string): boolean => {
  if (idx !== null && idx < trail.length && trail[idx] === currentCanon) {
    trailCursor = idx;
    return true;
  }
  const restored = idx === null ? null : stackOf(window.history.state, idx, currentCanon);
  if (restored !== null && idx !== null) {
    trail = restored;
    trailCursor = idx;
    return true;
  }
  return false;
};

const syncTrailFromBrowser = (): void => {
  if (restoreTrail(trailIndexOf(window.history.state), canonicalHref(window.location.hash))) return;
  trail = [];
  trailCursor = -1;
};

/**
 * Back-dismissable overlays. While any is open, one same-URL sentinel entry per overlay sits on top of the page's entry, its
 * `BACK_DISMISS_ID` state counting how deep it is, so Back pops a sentinel and dismisses only the topmost overlay. The
 * history is reconciled with the open overlays in a microtask, so one swapped for another in a commit touches nothing.
 */
const BACK_DISMISS_ID = 'relayBackDismiss';
/** The open overlays' dismissers, the topmost last. */
const overlays: (() => void)[] = [];
/** Sentinel entries at and beneath the current history entry. */
let sentinelDepth = 0;
/** Our own step back over sentinels, until it lands at `target` or gives up. */
interface SentinelUnwind {
  readonly target: number;
  stepsLeft: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}
let sentinelUnwind: SentinelUnwind | null = null;
/** Long enough for a slow phone's popstate: stepping again too soon would leave the page. */
const SENTINEL_STEP_MS = 250;
const MAX_SENTINEL_STEPS = 10;
/** Navigation held until the sentinels above the page's entry are gone. */
const deferred: (() => void)[] = [];
let syncQueued = false;

const sentinelDepthOf = (state: unknown): number => {
  const value = stateObj(state)?.[BACK_DISMISS_ID];
  return typeof value === 'number' ? value : 0;
};

function unwindSentinels(target: number): void {
  sentinelUnwind = { target, stepsLeft: MAX_SENTINEL_STEPS, timer: undefined };
  stepOverSentinels(sentinelUnwind);
}

/**
 * An iframe's own navigation (an in-page link in an HTML viewer) adds a history entry above our sentinel. Stepping back over
 * one fires no popstate here and leaves `history.state` on the sentinel, so a step that stays silent is taken again.
 */
function stepOverSentinels(unwind: SentinelUnwind): void {
  unwind.stepsLeft -= 1;
  unwind.timer = setTimeout(() => {
    sentinelDepth = sentinelDepthOf(window.history.state);
    if (sentinelDepth > unwind.target && unwind.stepsLeft > 0) {
      stepOverSentinels(unwind);
      return;
    }
    if (sentinelDepth > unwind.target) adoptSentinelAsPage();
    endSentinelUnwind();
    pendingHref = null;
    runDeferred();
    scheduleSentinelSync();
    notify();
  }, SENTINEL_STEP_MS);
  window.history.go(unwind.target - sentinelDepth);
}

/** Giving up: one spare Back step is better than navigation held for good. */
function adoptSentinelAsPage(): void {
  const state = { ...stateObj(window.history.state) };
  delete state[BACK_DISMISS_ID];
  window.history.replaceState(state, '', window.location.href);
  sentinelDepth = 0;
}

/** Whether an unwind of ours was in flight. */
function endSentinelUnwind(): boolean {
  if (sentinelUnwind === null) return false;
  clearTimeout(sentinelUnwind.timer);
  sentinelUnwind = null;
  return true;
}

/** Callers clear `pendingHref` first, once: each held navigation then plans from the one before it, even if that is still landing. */
function runDeferred(): void {
  for (const run of deferred.splice(0)) run();
}

/** Holds `run` until the current entry is the page's own again; false (nothing held) when it already is. */
function afterSentinels(run: () => void): boolean {
  if (sentinelUnwind === null && sentinelDepth === 0) return false;
  deferred.push(run);
  if (sentinelUnwind === null) unwindSentinels(0);
  return true;
}

function syncSentinels(): void {
  // Each of these schedules another sync when it lands.
  if (sentinelUnwind !== null || pendingUnwind !== null || steppingBack) return;
  if (sentinelDepth > overlays.length) {
    unwindSentinels(overlays.length);
    return;
  }
  if (sentinelDepth === overlays.length) return;
  ensureTrail(canonicalHref(window.location.hash));
  while (sentinelDepth < overlays.length) {
    sentinelDepth += 1;
    window.history.pushState({ ...stateObj(window.history.state), [BACK_DISMISS_ID]: sentinelDepth }, '', window.location.href);
  }
}

function scheduleSentinelSync(): void {
  if (syncQueued) return;
  syncQueued = true;
  queueMicrotask(() => {
    syncQueued = false;
    syncSentinels();
  });
}

/**
 * While `active`, Back (browser, hardware or gesture) calls `onDismiss` for the topmost such overlay instead of leaving the
 * page. Closing it any other way drops its history entry silently. An `onDismiss` that leaves it open (unsaved edits, busy)
 * keeps it dismissable.
 */
export function useBackDismiss(active: boolean, onDismiss: () => void): void {
  const latest = useRef(onDismiss);
  useLayoutEffect(() => {
    latest.current = onDismiss;
  });
  const [dismissals, setDismissals] = useState(0);
  useEffect(() => {
    if (!active) return;
    attachWindowListeners();
    const dismiss = () => {
      setDismissals((count) => count + 1);
      latest.current();
    };
    overlays.push(dismiss);
    scheduleSentinelSync();
    return () => {
      const at = overlays.indexOf(dismiss);
      if (at !== -1) overlays.splice(at, 1);
      scheduleSentinelSync();
    };
  }, [active, dismissals]);
}

function handlePopState(): void {
  const leftDepth = sentinelDepth;
  sentinelDepth = sentinelDepthOf(window.history.state);
  const ownUnwind = endSentinelUnwind();
  scheduleSentinelSync();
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
  if (ownUnwind) {
    runDeferred();
  } else {
    // Back stepped off these sentinels: dismiss their overlays, topmost first.
    for (const dismiss of overlays.splice(sentinelDepth, Math.max(0, leftDepth - sentinelDepth)).reverse()) dismiss();
  }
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
  // A reload can land on a sentinel whose overlay is gone.
  sentinelDepth = sentinelDepthOf(window.history.state);
  scheduleSentinelSync();
}

function ensureTrail(currentCanon: string): void {
  if (pendingUnwind !== null) return;
  if (restoreTrail(trailIndexOf(window.history.state), currentCanon)) return;
  trail = [currentCanon];
  trailCursor = 0;
  window.history.replaceState(
    { ...stateObj(window.history.state), [TRAIL_INDEX]: 0, [TRAIL_STACK]: [currentCanon] },
    '',
    window.location.href,
  );
}

const findLastBareMatch = (projectId: string): number => {
  for (let i = trailCursor; i >= 0; i -= 1) {
    const entry = parseHash(trail[i] ?? '');
    if (isLeadOf(entry, projectId) && entry.settings === null) return i;
  }
  return -1;
};

const activeTrailProjectId = (): string | null => {
  for (let i = trailCursor; i >= 0; i -= 1) {
    const entry = parseHash(trail[i] ?? '');
    if (entry.settings === null) return entry.kind === 'project' ? entry.projectId : null;
  }
  return null;
};

const firstMatchingIndex = (predicate: (entry: AppLocation) => boolean): number => {
  for (let i = 0; i <= trailCursor; i += 1) {
    if (predicate(parseHash(trail[i] ?? ''))) return i;
  }
  return -1;
};

const isSameProjectCut = (entry: AppLocation, nextLoc: Extract<AppLocation, { readonly kind: 'project' }>, nextRank: NavRank): boolean => {
  if (entry.settings !== null) return true;
  if (entry.kind !== 'project' || entry.projectId !== nextLoc.projectId) return false;
  if (navRankOf(entry) >= nextRank) return true;
  return nextRank >= 2 && entry.screen !== 'lead' && entry.screen !== nextLoc.screen;
};

function planProjectChange(nextLoc: Extract<AppLocation, { readonly kind: 'project' }>, nextCanon: string): SpineChange {
  const nextRank = navRankOf(nextLoc);
  if (activeTrailProjectId() === nextLoc.projectId) {
    const cutIdx = firstMatchingIndex((entry) => isSameProjectCut(entry, nextLoc, nextRank));
    return cutIdx >= 0
      ? { kind: 'replace', cutIdx, entries: [nextCanon], startKind: 'replace' }
      : { kind: 'replace', cutIdx: trailCursor + 1, entries: [nextCanon], startKind: 'push' };
  }
  const entries = nextRank === 1 ? [nextCanon] : [projectHref(nextLoc.projectId, 'lead'), nextCanon];
  const anchorIdx = firstMatchingIndex((entry) => entry.settings !== null || entry.kind === 'project');
  return anchorIdx >= 0
    ? { kind: 'replace', cutIdx: anchorIdx, entries, startKind: 'replace' }
    : { kind: 'replace', cutIdx: trailCursor + 1, entries, startKind: 'push' };
}

function planSettingsChange(currentLoc: AppLocation, nextLoc: AppLocation, nextCanon: string): SpineChange | null {
  if (currentLoc.settings === null && nextLoc.settings !== null) {
    return { kind: 'replace', cutIdx: trailCursor + 1, entries: [nextCanon], startKind: 'push', opensSettings: true };
  }
  if (currentLoc.settings !== null && nextLoc.settings !== null) {
    return { kind: 'replace', cutIdx: trailCursor, entries: [nextCanon], startKind: 'replace' };
  }
  return null;
}

/** Closing a drill on the same screen (slice → its milestone), as opposed to moving to another screen or deeper. */
const isClimbingUp = (current: AppLocation, next: AppLocation): boolean =>
  current.kind === 'project' && next.kind === 'project'
  && screenKeyOf(current) === screenKeyOf(next)
  && navDepthOf(next) < navDepthOf(current);

function planSpineChange(currentLoc: AppLocation, nextLoc: AppLocation, nextCanon: string): SpineChange {
  const settingsChange = planSettingsChange(currentLoc, nextLoc, nextCanon);
  if (settingsChange !== null) return settingsChange;
  const rewindIdx = trailCursor > 0 ? trail.lastIndexOf(nextCanon, trailCursor - 1) : -1;
  if (rewindIdx >= 0) return { kind: 'unwind', idx: rewindIdx, href: nextCanon };
  // An in-screen climb to a parent not already in the trail replaces in place: cutting back to an older peer drill
  // (another milestone) would need an async `history.go` and leave the hash on the closed child meanwhile.
  if (isClimbingUp(currentLoc, nextLoc)) return { kind: 'replace', cutIdx: trailCursor, entries: [nextCanon], startKind: 'replace' };
  if (isBareLead(nextLoc)) {
    const leadIdx = findLastBareMatch(nextLoc.projectId);
    if (leadIdx === trailCursor) return { kind: 'noop' };
    if (leadIdx >= 0) return { kind: 'unwind', idx: leadIdx, href: trail[leadIdx] ?? nextCanon };
  }
  if (nextLoc.kind !== 'project') {
    return { kind: 'replace', cutIdx: 0, entries: [nextCanon], startKind: 'replace' };
  }
  return planProjectChange(nextLoc, nextCanon);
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

function commitHistoryOps(cutIdx: number, entries: readonly string[], startKind: 'replace' | 'push', opensSettings = false): void {
  trail = [...trail.slice(0, cutIdx), ...entries];
  trailCursor = trail.length - 1;
  // Replacing a queued push must still create its browser entry when the unwind lands.
  const firstKind = pendingUnwind?.ops.find((op) => op.idx === cutIdx)?.kind ?? startKind;
  const ops: PendingHistoryOp[] = entries.map((href, offset) => ({
    kind: offset === 0 ? firstKind : 'push',
    href,
    idx: cutIdx + offset,
    stack: trail.slice(0, cutIdx + offset + 1),
    opensSettings: opensSettings && offset === 0,
  }));
  const currentIdx = trailIndexOf(window.history.state) ?? cutIdx;
  if (pendingUnwind === null && cutIdx >= currentIdx) {
    for (const op of ops) applyHistoryOp(op);
    pendingHref = null;
    notify();
    return;
  }
  pendingHref = entries[entries.length - 1] ?? null;
  if (pendingUnwind !== null) {
    if (cutIdx >= pendingUnwind.targetIdx) {
      const keepCount = pendingUnwind.ops.findLastIndex((op) => op.idx < cutIdx);
      pendingUnwind.ops = [...pendingUnwind.ops.slice(0, keepCount + 1), ...ops];
    } else {
      pendingUnwind.targetIdx = cutIdx;
      pendingUnwind.ops = ops;
    }
    notify();
    return;
  }
  pendingUnwind = { targetIdx: cutIdx, ops };
  notify();
  window.history.go(cutIdx - currentIdx);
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
 * Seeds missing `#/home` (and `#/p/<id>/lead` for non-Lead screens) beneath a directly loaded project entry so Browser
 * Back follows `Screen → Lead → Home` without changing the active hash or firing navigation listeners.
 */
export function seedProjectHierarchy(location: AppLocation): void {
  if (typeof window === 'undefined' || pendingUnwind !== null || location.kind !== 'project') return;
  attachWindowListeners();
  // Seeding rewrites the page's own entry, so it waits out any overlay's sentinel above it.
  if (afterSentinels(() => seedProjectHierarchy(location))) return;
  const currentCanon = canonicalHref(window.location.hash);
  ensureTrail(currentCanon);
  const idx = trailIndexOf(window.history.state);
  if (idx !== null && idx > 0) return;
  const parents = location.screen === 'lead'
    ? [homeHref()]
    : [homeHref(), projectHref(location.projectId, 'lead')];
  const nextStack = [...parents, currentCanon];
  const currentState = stateObj(window.history.state);
  // Workspace waits for target === null, so the hash is already canonical and only the restored top entry needs the original state.
  window.history.replaceState({ [TRAIL_INDEX]: 0, [TRAIL_STACK]: [parents[0]] }, '', parents[0]);
  for (let i = 1; i < parents.length; i += 1) {
    window.history.pushState({ [TRAIL_INDEX]: i, [TRAIL_STACK]: nextStack.slice(0, i + 1) }, '', parents[i]);
  }
  const top = nextStack.length - 1;
  window.history.pushState({ ...currentState, [TRAIL_INDEX]: top, [TRAIL_STACK]: nextStack }, '', currentCanon);
  trail = nextStack;
  trailCursor = top;
}

/**
 * Goes to `href` while enforcing the rank-based spine (`0: home`, `1: lead`, `2: sibling screen`, `3: drill-1`,
 * `4: drill-2`, plus a 1-step `?settings=` overlay). `replace` swaps the current entry in place. Revisiting an earlier
 * entry or bare `#/p/<id>/lead` unwinds back to it; sibling screens replace at rank 2 above Lead Chat; switching
 * projects resets directly above Home.
 */
export function navigate(href: string, options: { readonly replace?: boolean } = {}): void {
  const current = currentHash();
  if (href === current) return;
  attachWindowListeners();
  const held = afterSentinels(() => navigate(href, options));
  if (held) {
    // Screens move on at once; the history follows when the sentinels are gone.
    pendingHref = href;
    notify();
    return;
  }
  const currentCanon = canonicalHref(current);
  const nextCanon = canonicalHref(href);
  ensureTrail(currentCanon);

  if (options.replace === true) {
    commitHistoryOps(trailCursor, [nextCanon], 'replace');
    return;
  }
  const plan = planSpineChange(parseHash(current), parseHash(href), nextCanon);
  if (plan.kind === 'noop') return;
  if (plan.kind === 'unwind') {
    unwindTo(plan.idx, plan.href);
    return;
  }
  commitHistoryOps(plan.cutIdx, plan.entries, plan.startKind, plan.opensSettings);
}

/**
 * Closes the open settings: Back when the owner's own navigation pushed them over the page (so Back never lands on a duplicate
 * of it), else replaced away (a link that arrived with settings open has no page entry beneath to return to).
 */
export function closeSettings(location: AppLocation): void {
  // Back lands asynchronously: a second close before it does would step Back past the page beneath.
  if (steppingBack) return;
  if (afterSentinels(() => closeSettings(location))) return;
  const state = window.history.state as Record<string, unknown> | null;
  if (state?.[SETTINGS_PUSHED] === true) {
    steppingBack = true;
    window.addEventListener('popstate', () => {
      steppingBack = false;
      scheduleSentinelSync();
    }, { once: true });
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

/** Includes queued navigation while browser history catches up after closing a sheet. */
export const currentLocation = (): AppLocation => parseHash(currentHash());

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

/** Active drill target key (one value per `DRILL_KEYS`) for restarting directional drill animations on target changes. */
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
