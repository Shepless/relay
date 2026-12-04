/**
 * Pure bidirectional URL <-> route-state codec for Relay's React Router shell.
 *
 * Kept free of React, Node built-ins, and VS Code imports so both the browser
 * shell and plain-Node unit tests can share one source of truth.
 */

export const PROJECT_SETTINGS_TABS = ['general', 'approvals', 'tests', 'logs'] as const;
export type ProjectSettingsTab = (typeof PROJECT_SETTINGS_TABS)[number];

export const GLOBAL_SETTINGS_TABS = ['general', 'notifications', 'server', 'logs', 'health'] as const;
export type GlobalSettingsTab = (typeof GLOBAL_SETTINGS_TABS)[number];

export const SLICE_DRAWER_TABS = ['overview', 'steps', 'evidence', 'changes', 'git', 'knowledge'] as const;
export type SliceDrawerTab = (typeof SLICE_DRAWER_TABS)[number];

export type FileDrawerTab = 'file' | 'history';

export type DrawerRoute =
  | { kind: 'slice'; specPath: string; tab: SliceDrawerTab }
  | { kind: 'milestone'; id: string }
  | { kind: 'need'; key: string }
  | { kind: 'commit'; hash: string }
  | { kind: 'file'; path: string; line?: number; tab: FileDrawerTab }
  | { kind: 'earlier' }
  | { kind: 'remove'; projectId?: string }
  | { kind: 'add' };

export type PreviewRoute =
  | { page: 'overview' }
  | { page: 'how' }
  | { page: 'backups' }
  | { page: 'log' }
  | { page: 'service'; name: string };

export type KnowledgeRoute =
  | { view: 'index' }
  | { view: 'suggestions' }
  | { view: 'topic'; name: string }
  | { view: 'topicEdit'; name: string };

export type AgentsRoute =
  | { view: 'index' }
  | { view: 'new' }
  | { view: 'map'; name?: string }
  | { view: 'agent'; name: string }
  | { view: 'edit'; name: string };

export type SubscriptionsRoute =
  | { view: 'index' }
  | { view: 'sub'; name: string };

export type ProjectRoute =
  | { kind: 'project'; projectId: string; section: 'lead' }
  | { kind: 'project'; projectId: string; section: 'needs' }
  | { kind: 'project'; projectId: string; section: 'preview'; preview: PreviewRoute }
  | { kind: 'project'; projectId: string; section: 'roadmap' }
  | { kind: 'project'; projectId: string; section: 'board' }
  | { kind: 'project'; projectId: string; section: 'knowledge'; knowledge: KnowledgeRoute }
  | { kind: 'project'; projectId: string; section: 'git'; sha?: string }
  | { kind: 'project'; projectId: string; section: 'chat'; sessionId: string }
  | { kind: 'project'; projectId: string; section: 'job'; runId: string }
  | { kind: 'project'; projectId: string; section: 'settings'; tab: ProjectSettingsTab }
  | { kind: 'project'; projectId: string; section: 'terminal' };

export type BaseRoute =
  | { kind: 'root' }
  | { kind: 'all' }
  | { kind: 'agents'; agents: AgentsRoute }
  | { kind: 'subscriptions'; subscriptions: SubscriptionsRoute }
  | { kind: 'globalSettings'; tab: GlobalSettingsTab }
  | ProjectRoute;

export type RelayRoute = BaseRoute & { drawer?: DrawerRoute };

export type HistoryMode = 'push' | 'replace';

export interface LocationLike {
  pathname: string;
  search?: string;
}

const DRAWER_QUERY_KEYS = ['slice', 'tab', 'milestone', 'need', 'q', 'commit', 'file', 'line', 'earlier', 'remove', 'add'] as const;

export function isProjectSettingsTab(value: string | undefined | null): value is ProjectSettingsTab {
  return !!value && (PROJECT_SETTINGS_TABS as readonly string[]).includes(value);
}

export function isGlobalSettingsTab(value: string | undefined | null): value is GlobalSettingsTab {
  return !!value && (GLOBAL_SETTINGS_TABS as readonly string[]).includes(value);
}

export function isSliceDrawerTab(value: string | undefined | null): value is SliceDrawerTab {
  return !!value && (SLICE_DRAWER_TABS as readonly string[]).includes(value);
}

export function isProjectRoute(route: RelayRoute): route is ProjectRoute & { drawer?: DrawerRoute } {
  return route.kind === 'project';
}

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function isValidSegment(segment: string | null | undefined): segment is string {
  return !!segment && segment !== '.' && segment !== '..';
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

function toSearchParams(search: string | URLSearchParams | undefined): URLSearchParams {
  if (search instanceof URLSearchParams) {
    return new URLSearchParams(search);
  }
  if (!search) {
    return new URLSearchParams();
  }
  return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
}

function isTruthyParam(value: string | null): value is string {
  return Boolean(value && value !== '0' && value !== 'false');
}

/** Extracts the active drawer/overlay state from query parameters (`slice`, `tab`, `milestone`, `need`/`q`, `commit`, `file`, `line`, `earlier`, `remove`, `add`). */
export function drawerFromSearch(search: string | URLSearchParams): DrawerRoute | undefined {
  const params = toSearchParams(search);
  const slice = params.get('slice');
  if (slice) {
    const rawTab = params.get('tab');
    const tab: SliceDrawerTab = isSliceDrawerTab(rawTab) ? rawTab : 'overview';
    return { kind: 'slice', specPath: slice, tab };
  }
  const milestone = params.get('milestone');
  if (milestone) {
    return { kind: 'milestone', id: milestone };
  }
  const need = params.get('need') ?? params.get('q');
  if (need) {
    return { kind: 'need', key: need };
  }
  const commit = params.get('commit');
  if (commit) {
    return { kind: 'commit', hash: commit };
  }
  const file = params.get('file');
  if (file) {
    const rawLine = params.get('line');
    const parsedLine = rawLine ? Number(rawLine) : NaN;
    const line = Number.isInteger(parsedLine) && parsedLine > 0 ? parsedLine : undefined;
    const rawTab = params.get('tab');
    const tab: FileDrawerTab = rawTab === 'history' ? 'history' : 'file';
    return {
      kind: 'file',
      path: file,
      ...(line !== undefined ? { line } : {}),
      tab,
    };
  }
  if (isTruthyParam(params.get('earlier'))) {
    return { kind: 'earlier' };
  }
  const remove = params.get('remove');
  if (isTruthyParam(remove)) {
    return remove === '1' || remove === 'true' ? { kind: 'remove' } : { kind: 'remove', projectId: remove };
  }
  if (isTruthyParam(params.get('add'))) {
    return { kind: 'add' };
  }
  return undefined;
}

/** Returns a cloned `URLSearchParams` with drawer params updated (or cleared when `drawer` is nullish). */
export function searchParamsForDrawer(
  drawer: DrawerRoute | undefined | null,
  existing?: string | URLSearchParams,
): URLSearchParams {
  const params = toSearchParams(existing);
  for (const key of DRAWER_QUERY_KEYS) {
    params.delete(key);
  }
  if (!drawer) {
    return params;
  }
  switch (drawer.kind) {
    case 'slice':
      params.set('slice', drawer.specPath);
      if (drawer.tab && drawer.tab !== 'overview') {
        params.set('tab', drawer.tab);
      }
      break;
    case 'milestone':
      params.set('milestone', drawer.id);
      break;
    case 'need':
      params.set('need', drawer.key);
      break;
    case 'commit':
      params.set('commit', drawer.hash);
      break;
    case 'file':
      params.set('file', drawer.path);
      if (drawer.line !== undefined && Number.isInteger(drawer.line) && drawer.line > 0) {
        params.set('line', String(drawer.line));
      }
      if (drawer.tab === 'history') {
        params.set('tab', 'history');
      }
      break;
    case 'earlier':
      params.set('earlier', '1');
      break;
    case 'remove':
      params.set('remove', drawer.projectId || '1');
      break;
    case 'add':
      params.set('add', '1');
      break;
  }
  return params;
}

/** Formats a query string (`?key=value` or `''`) with the given drawer params applied. */
export function withDrawerSearch(existing: string | URLSearchParams | undefined, drawer: DrawerRoute | undefined | null): string {
  const text = searchParamsForDrawer(drawer, existing).toString();
  return text ? `?${text}` : '';
}

/** Formats a query string (`?key=value` or `''`) with all drawer params stripped. */
export function withoutDrawerSearch(existing: string | URLSearchParams | undefined): string {
  return withDrawerSearch(existing, null);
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

function decodePreview(rest: string[]): PreviewRoute {
  if (rest.length === 0) {
    return { page: 'overview' };
  }
  if (rest.length === 1) {
    const one = safeDecode(rest[0]);
    if (one === 'how' || one === 'backups' || one === 'log') {
      return { page: one };
    }
    return { page: 'overview' };
  }
  if (rest.length === 2 && safeDecode(rest[0]) === 'services') {
    const name = safeDecode(rest[1]);
    if (isValidSegment(name)) {
      return { page: 'service', name };
    }
  }
  return { page: 'overview' };
}

function decodeKnowledge(rest: string[]): KnowledgeRoute {
  if (rest.length === 0) {
    return { view: 'index' };
  }
  if (rest.length === 1) {
    const first = safeDecode(rest[0]);
    if (first === 'suggestions') {
      return { view: 'suggestions' };
    }
    if (isValidSegment(first)) {
      return { view: 'topic', name: first };
    }
    return { view: 'index' };
  }
  if (rest.length === 2 && safeDecode(rest[1]) === 'edit') {
    const topic = safeDecode(rest[0]);
    if (isValidSegment(topic)) {
      return { view: 'topicEdit', name: topic };
    }
  }
  return { view: 'index' };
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

function decodeProject(projectId: string, rest: string[]): ProjectRoute {
  if (rest.length === 0) {
    return { kind: 'project', projectId, section: 'lead' };
  }
  const section = safeDecode(rest[0]);
  const sub = rest.slice(1);
  switch (section) {
    case 'needs':
      return sub.length === 0
        ? { kind: 'project', projectId, section: 'needs' }
        : { kind: 'project', projectId, section: 'lead' };
    case 'preview':
      return { kind: 'project', projectId, section: 'preview', preview: decodePreview(sub) };
    case 'roadmap':
      return sub.length === 0
        ? { kind: 'project', projectId, section: 'roadmap' }
        : { kind: 'project', projectId, section: 'lead' };
    case 'board':
      return sub.length === 0
        ? { kind: 'project', projectId, section: 'board' }
        : { kind: 'project', projectId, section: 'lead' };
    case 'knowledge':
      return { kind: 'project', projectId, section: 'knowledge', knowledge: decodeKnowledge(sub) };
    case 'git': {
      if (sub.length === 0) {
        return { kind: 'project', projectId, section: 'git' };
      }
      if (sub.length === 1) {
        const sha = safeDecode(sub[0]);
        if (isValidSegment(sha)) {
          return { kind: 'project', projectId, section: 'git', sha };
        }
      }
      return { kind: 'project', projectId, section: 'git' };
    }
    case 'chats': {
      if (sub.length === 1) {
        const sessionId = safeDecode(sub[0]);
        if (isValidSegment(sessionId)) {
          return { kind: 'project', projectId, section: 'chat', sessionId };
        }
      }
      return { kind: 'project', projectId, section: 'lead' };
    }
    case 'jobs': {
      if (sub.length === 1) {
        const runId = safeDecode(sub[0]);
        if (isValidSegment(runId)) {
          return { kind: 'project', projectId, section: 'job', runId };
        }
      }
      return { kind: 'project', projectId, section: 'lead' };
    }
    case 'settings': {
      const rawTab = sub.length === 1 ? safeDecode(sub[0]) : undefined;
      const tab: ProjectSettingsTab = isProjectSettingsTab(rawTab) ? rawTab : 'general';
      return { kind: 'project', projectId, section: 'settings', tab };
    }
    case 'terminal':
      return sub.length === 0
        ? { kind: 'project', projectId, section: 'terminal' }
        : { kind: 'project', projectId, section: 'lead' };
    default:
      return { kind: 'project', projectId, section: 'lead' };
  }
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
    } else if (head === 'settings') {
      const rawTab = rawSegments.length === 2 ? safeDecode(rawSegments[1]) : undefined;
      const tab: GlobalSettingsTab = isGlobalSettingsTab(rawTab) ? rawTab : 'general';
      base = { kind: 'globalSettings', tab };
    } else if (head === 'p' && rawSegments.length >= 2) {
      const projectId = safeDecode(rawSegments[1]);
      if (isValidSegment(projectId)) {
        base = decodeProject(projectId, rawSegments.slice(2));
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
          return `${prefix}/roadmap`;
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

function sameDrawerTarget(a: DrawerRoute, b: DrawerRoute): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case 'slice':
      return b.kind === 'slice' && a.specPath === b.specPath;
    case 'milestone':
      return b.kind === 'milestone' && a.id === b.id;
    case 'need':
      return b.kind === 'need' && a.key === b.key;
    case 'commit':
      return b.kind === 'commit' && a.hash === b.hash;
    case 'file':
      return b.kind === 'file' && a.path === b.path && a.line === b.line;
    case 'earlier':
      return b.kind === 'earlier';
    case 'remove':
      return b.kind === 'remove' && a.projectId === b.projectId;
    case 'add':
      return b.kind === 'add';
  }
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

function baseLabelForTitle(route: BaseRoute, projectName?: string): string[] {
  switch (route.kind) {
    case 'root':
      return [];
    case 'all':
      return ['All Projects'];
    case 'agents': {
      const sub = route.agents;
      switch (sub.view) {
        case 'index':
          return ['Agents'];
        case 'new':
          return ['New Agent', 'Agents'];
        case 'map':
          return sub.name ? [sub.name, 'Team Map', 'Agents'] : ['Team Map', 'Agents'];
        case 'agent':
          return [sub.name, 'Agents'];
        case 'edit':
          return [`Edit ${sub.name}`, 'Agents'];
      }
    }
    case 'subscriptions':
      return route.subscriptions.view === 'sub'
        ? [route.subscriptions.name, 'Subscriptions']
        : ['Subscriptions'];
    case 'globalSettings': {
      const labels: Record<GlobalSettingsTab, string> = {
        general: 'Settings',
        notifications: 'Notifications · Settings',
        server: 'Server · Settings',
        logs: 'Logs · Settings',
        health: 'Health · Settings',
      };
      return [labels[route.tab]];
    }
    case 'project': {
      const pLabel = projectName || route.projectId;
      switch (route.section) {
        case 'lead':
          return ['Lead', pLabel];
        case 'needs':
          return ['Needs You', pLabel];
        case 'preview': {
          const p = route.preview;
          switch (p.page) {
            case 'overview':
              return ['App Preview', pLabel];
            case 'how':
              return ['How It Runs', 'App Preview', pLabel];
            case 'backups':
              return ['Backups', 'App Preview', pLabel];
            case 'log':
              return ['Run Log', 'App Preview', pLabel];
            case 'service':
              return [p.name, 'App Preview', pLabel];
          }
        }
        case 'roadmap':
          return ['Roadmap', pLabel];
        case 'board':
          return ['Board', pLabel];
        case 'knowledge': {
          const k = route.knowledge;
          switch (k.view) {
            case 'index':
              return ['Knowledge', pLabel];
            case 'suggestions':
              return ['Suggestions', 'Knowledge', pLabel];
            case 'topic':
              return [k.name, 'Knowledge', pLabel];
            case 'topicEdit':
              return [`Edit ${k.name}`, 'Knowledge', pLabel];
          }
        }
        case 'git':
          return route.sha ? [route.sha.slice(0, 7), 'Git', pLabel] : ['Git', pLabel];
        case 'chat':
          return [route.sessionId === 'new' ? 'New Chat' : 'Chat', pLabel];
        case 'job':
          return ['Job', pLabel];
        case 'settings': {
          const labels: Record<ProjectSettingsTab, string> = {
            general: 'Project Settings',
            approvals: 'Approvals · Project Settings',
            tests: 'Tests · Project Settings',
            logs: 'Logs · Project Settings',
          };
          return [labels[route.tab], pLabel];
        }
        case 'terminal':
          return ['Terminal', pLabel];
      }
    }
  }
}

function drawerLabelForTitle(drawer: DrawerRoute): string {
  switch (drawer.kind) {
    case 'slice':
      return drawer.specPath.split('/').pop() || 'Slice';
    case 'milestone':
      return `Milestone ${drawer.id}`;
    case 'need':
      return 'Needs You';
    case 'commit':
      return `Commit ${drawer.hash.slice(0, 7)}`;
    case 'file':
      return drawer.path.split(/[\\/]/).pop() || 'File';
    case 'earlier':
      return 'Earlier Chats';
    case 'remove':
      return 'Remove Project';
    case 'add':
      return 'Add Project';
  }
}

/** Computes a human-readable `document.title` for the given `RelayRoute`. */
export function titleForRoute(route: RelayRoute, opts?: { projectName?: string }): string {
  const parts = baseLabelForTitle(route, opts?.projectName);
  if (route.drawer) {
    parts.unshift(drawerLabelForTitle(route.drawer));
  }
  return parts.length > 0 ? `${parts.join(' · ')} · Relay` : 'Relay';
}
