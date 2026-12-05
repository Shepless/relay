/**
 * Pure bidirectional URL <-> route-state codec for Relay's React Router shell.
 *
 * Kept free of React, Node built-ins, and VS Code imports so both the browser
 * shell and plain-Node unit tests can share one source of truth.
 */

import type { DrawerRoute } from './routeDrawers';
import { drawerFromSearch, withDrawerSearch, sameDrawerTarget } from './routeDrawers';
import type { ProjectRoute } from './routeProject';
import { decodeProject, isValidSegment, safeDecode } from './routeProject';
import { titleForRoute } from './routeTitles';

export {
  SLICE_DRAWER_TABS,
  drawerFromSearch,
  isSliceDrawerTab,
  searchParamsForDrawer,
  withDrawerSearch,
  withoutDrawerSearch,
} from './routeDrawers';
export type { DrawerRoute, FileDrawerTab, SliceDrawerTab } from './routeDrawers';
export { PROJECT_SETTINGS_TABS, isProjectSettingsTab } from './routeProject';
export type { KnowledgeRoute, PreviewRoute, ProjectRoute, ProjectSettingsTab } from './routeProject';
export { titleForRoute };

export const GLOBAL_SETTINGS_TABS = ['general', 'notifications', 'server', 'logs', 'health'] as const;
export type GlobalSettingsTab = (typeof GLOBAL_SETTINGS_TABS)[number];

export type AgentsRoute =
  | { view: 'index' }
  | { view: 'new' }
  | { view: 'map'; name?: string }
  | { view: 'agent'; name: string }
  | { view: 'edit'; name: string };

export type SubscriptionsRoute =
  | { view: 'index' }
  | { view: 'sub'; name: string };

export const EFFICIENCY_TABS = ['trends', 'reports'] as const;
export type EfficiencyTab = (typeof EFFICIENCY_TABS)[number];

export interface EfficiencyRoute {
  kind: 'efficiency';
  tab: EfficiencyTab;
  /** 'all' or a project id. */
  scope: string;
  report?: { projectId: string; milestoneId: string; /** its plan's file name */ slice?: string };
}

export type BaseRoute =
  | { kind: 'root' }
  | { kind: 'all' }
  | { kind: 'agents'; agents: AgentsRoute }
  | { kind: 'subscriptions'; subscriptions: SubscriptionsRoute }
  | { kind: 'globalSettings'; tab: GlobalSettingsTab }
  | EfficiencyRoute
  | ProjectRoute;

export type RelayRoute = BaseRoute & { drawer?: DrawerRoute };

export type HistoryMode = 'push' | 'replace';

export interface LocationLike {
  pathname: string;
  search?: string;
}

export function isGlobalSettingsTab(value: string | undefined | null): value is GlobalSettingsTab {
  return !!value && (GLOBAL_SETTINGS_TABS as readonly string[]).includes(value);
}

export function isProjectRoute(route: RelayRoute): route is ProjectRoute & { drawer?: DrawerRoute } {
  return route.kind === 'project';
}

function parseLocation(input: string | LocationLike): { pathname: string; search: string } {
  if (typeof input !== 'string') {
    const pathname = input.pathname || '/';
    if (pathname.startsWith('//')) {
      return { pathname: '/', search: '' };
    }
    return { pathname, search: input.search ?? '' };
  }
  const trimmed = input.trim();
  if (!trimmed || trimmed.startsWith('//')) {
    return { pathname: '/', search: '' };
  }
  try {
    const schemeMatch = /^([a-zA-Z][a-zA-Z\d+\-.]*):/.exec(trimmed);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme !== 'http' && scheme !== 'https') {
        return { pathname: '/', search: '' };
      }
      const parsed = new URL(trimmed);
      return { pathname: parsed.pathname, search: parsed.search };
    }
    const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    const parsed = new URL(normalized, 'http://relay.invalid');
    return { pathname: parsed.pathname, search: parsed.search };
  } catch {
    return { pathname: '/', search: '' };
  }
}

/** Returns a copy of `route` with `drawer` set (or cleared if nullish). */
export function withDrawer(route: RelayRoute, drawer: DrawerRoute | undefined | null): RelayRoute {
  if (!drawer) {
    return withoutDrawer(route);
  }
  return { ...route, drawer };
}

/** Returns a copy of `route` without any open drawer. */
export function withoutDrawer(route: RelayRoute): RelayRoute {
  if (!('drawer' in route) || route.drawer === undefined) {
    return route;
  }
  const { drawer: _dropped, ...rest } = route;
  return rest;
}

function decodeAgents(rest: string[]): AgentsRoute {
  if (rest.length === 0) {
    return { view: 'index' };
  }
  if (rest.length === 1) {
    const first = safeDecode(rest[0]);
    if (first === 'new') {
      return { view: 'new' };
    }
    if (first === 'map') {
      return { view: 'map' };
    }
    if (isValidSegment(first)) {
      return { view: 'agent', name: first };
    }
    return { view: 'index' };
  }
  if (rest.length === 2) {
    const name = safeDecode(rest[0]);
    const action = safeDecode(rest[1]);
    if (isValidSegment(name) && action === 'edit') {
      return { view: 'edit', name };
    }
    if (isValidSegment(name) && action === 'map') {
      return { view: 'map', name };
    }
  }
  return { view: 'index' };
}

function decodeSubscriptions(rest: string[]): SubscriptionsRoute {
  if (rest.length === 1) {
    const name = safeDecode(rest[0]);
    if (isValidSegment(name)) {
      return { view: 'sub', name };
    }
  }
  return { view: 'index' };
}

function decodeEfficiency(rest: string[]): EfficiencyRoute {
  const parts = rest.map(safeDecode);
  const tab: EfficiencyTab = parts[0] === 'reports' ? 'reports' : 'trends';
  const scope = parts[1] && isValidSegment(parts[1]) ? parts[1] : 'all';
  const route: EfficiencyRoute = { kind: 'efficiency', tab, scope };
  const [, , projectId, milestoneId, slice] = parts;
  if (tab === 'reports' && parts.length <= 5 && projectId && milestoneId && isValidSegment(projectId) && isValidSegment(milestoneId)) {
    route.report = { projectId, milestoneId, ...(slice && isValidSegment(slice) ? { slice } : {}) };
  }
  return route;
}

/** Decodes a URL string or location object into a normalized `RelayRoute`. */
export function routeFromLocation(input: string | LocationLike): RelayRoute {
  const { pathname, search } = parseLocation(input);
  const rawSegments = pathname.split('/').filter(Boolean);
  const drawer = drawerFromSearch(search);

  let base: BaseRoute = { kind: 'root' };
  if (rawSegments.length > 0) {
    const head = safeDecode(rawSegments[0]);
    if (head === 'all') {
      base = { kind: 'all' };
    } else if (head === 'agents') {
      base = { kind: 'agents', agents: decodeAgents(rawSegments.slice(1)) };
    } else if (head === 'subscriptions') {
      base = { kind: 'subscriptions', subscriptions: decodeSubscriptions(rawSegments.slice(1)) };
    } else if (head === 'efficiency') {
      base = decodeEfficiency(rawSegments.slice(1));
    } else if (head === 'settings') {
      const rawTab = rawSegments.length === 2 ? safeDecode(rawSegments[1]) : undefined;
      const tab: GlobalSettingsTab = isGlobalSettingsTab(rawTab) ? rawTab : 'general';
      base = { kind: 'globalSettings', tab };
    } else if (head === 'p' && rawSegments.length >= 2) {
      const projectId = safeDecode(rawSegments[1]);
      if (isValidSegment(projectId)) {
        // (an old `?milestone=<id>` link, from when a milestone opened in a drawer, is the Roadmap at that milestone)
        const milestone = new URLSearchParams(search).get('milestone');
        base = milestone && isValidSegment(milestone) ? { kind: 'project', projectId, section: 'roadmap', milestone } : decodeProject(projectId, rawSegments.slice(2));
      } else {
        return { kind: 'root' };
      }
    } else {
      // Unrecognized top-level path falls back to root without stray drawer state
      return { kind: 'root' };
    }
  }

  return drawer ? { ...base, drawer } : base;
}

/** Encodes the pathname portion (without query params) of a `BaseRoute`. */
export function baseUrlForRoute(route: BaseRoute): string {
  switch (route.kind) {
    case 'root':
      return '/';
    case 'all':
      return '/all';
    case 'agents': {
      const sub = route.agents;
      switch (sub.view) {
        case 'index':
          return '/agents';
        case 'new':
          return '/agents/new';
        case 'map':
          return sub.name ? `/agents/${encodeURIComponent(sub.name)}/map` : '/agents/map';
        case 'agent':
          return `/agents/${encodeURIComponent(sub.name)}`;
        case 'edit':
          return `/agents/${encodeURIComponent(sub.name)}/edit`;
      }
    }
    case 'subscriptions':
      return route.subscriptions.view === 'sub'
        ? `/subscriptions/${encodeURIComponent(route.subscriptions.name)}`
        : '/subscriptions';
    case 'efficiency': {
      const { tab, scope, report } = route;
      if (tab === 'trends' && scope === 'all') {
        return '/efficiency';
      }
      const base = `/efficiency/${tab}/${encodeURIComponent(scope)}`;
      if (tab !== 'reports' || !report) {
        return base;
      }
      const tail = [report.projectId, report.milestoneId, ...(report.slice ? [report.slice] : [])];
      return `${base}/${tail.map(encodeURIComponent).join('/')}`;
    }
    case 'globalSettings':
      return `/settings/${encodeURIComponent(route.tab)}`;
    case 'project': {
      const prefix = `/p/${encodeURIComponent(route.projectId)}`;
      switch (route.section) {
        case 'lead':
          return prefix;
        case 'needs':
          return `${prefix}/needs`;
        case 'preview': {
          const p = route.preview;
          switch (p.page) {
            case 'overview':
              return `${prefix}/preview`;
            case 'how':
              return `${prefix}/preview/how`;
            case 'backups':
              return `${prefix}/preview/backups`;
            case 'log':
              return `${prefix}/preview/log`;
            case 'service':
              return `${prefix}/preview/services/${encodeURIComponent(p.name)}`;
          }
        }
        case 'roadmap':
          if (!route.milestone) {
            return `${prefix}/roadmap`;
          }
          return `${prefix}/roadmap/${encodeURIComponent(route.milestone)}${
            route.item ? `/${route.item.kind === 'investigation' ? 'i' : 'd'}${route.item.n}` : ''
          }`;
        case 'board':
          return `${prefix}/board`;
        case 'knowledge': {
          const k = route.knowledge;
          switch (k.view) {
            case 'index':
              return `${prefix}/knowledge`;
            case 'suggestions':
              return `${prefix}/knowledge/suggestions`;
            case 'topic':
              return `${prefix}/knowledge/${encodeURIComponent(k.name)}`;
            case 'topicEdit':
              return `${prefix}/knowledge/${encodeURIComponent(k.name)}/edit`;
          }
        }
        case 'git':
          return route.sha ? `${prefix}/git/${encodeURIComponent(route.sha)}` : `${prefix}/git`;
        case 'chat':
          return `${prefix}/chats/${encodeURIComponent(route.sessionId)}`;
        case 'job':
          return `${prefix}/jobs/${encodeURIComponent(route.runId)}`;
        case 'settings':
          return `${prefix}/settings/${encodeURIComponent(route.tab)}`;
        case 'terminal':
          return `${prefix}/terminal`;
      }
    }
  }
}

/** Encodes a `RelayRoute` (base pathname + optional drawer query parameters) into a relative URL. */
export function urlForRoute(route: RelayRoute): string {
  const pathname = baseUrlForRoute(route);
  const search = route.drawer ? withDrawerSearch(undefined, route.drawer) : '';
  return `${pathname}${search}`;
}

/**
 * Decides whether navigating from `from` to `to` should `push` a new history
 * entry or `replace` the current one:
 * - Fallbacks/redirects (`opts.fallback`) replace.
 * - Identical URLs replace (avoiding duplicate history entries).
 * - Switching in-drawer sub-tabs (`?slice=...&tab=...` or `?file=...&tab=...`)
 *   within the same base route and drawer entity replaces.
 * - Section navigation, item selection, Settings tabs, and opening/switching drawers push.
 */
export function historyModeFor(from: RelayRoute, to: RelayRoute, opts?: { fallback?: boolean }): HistoryMode {
  if (opts?.fallback) {
    return 'replace';
  }
  if (urlForRoute(from) === urlForRoute(to)) {
    return 'replace';
  }
  if (
    baseUrlForRoute(from) === baseUrlForRoute(to) &&
    from.drawer &&
    to.drawer &&
    sameDrawerTarget(from.drawer, to.drawer)
  ) {
    return 'replace';
  }
  return 'push';
}

/** Convenience wrapper returning React Router `NavigateOptions` (`{ replace }`). */
export function navigateOptionsFor(
  from: RelayRoute,
  to: RelayRoute,
  opts?: { fallback?: boolean },
): { replace: boolean } {
  return { replace: historyModeFor(from, to, opts) === 'replace' };
}

