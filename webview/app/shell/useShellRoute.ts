import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useFeedback } from '../feedback';
import { projectsApi, useProjects } from '../projects';
import { baseUrlForRoute, isProjectRoute, navigateOptionsFor, routeFromLocation, urlForRoute, withDrawer, withDrawerSearch, withoutDrawer, type DrawerRoute, type RelayRoute } from './routes';
import { HOME_ACROSS, routeForSection, routeFromOpen, sectionOfRoute, type Section } from './shellSections';
import { RAIL_WIDE_KEY, readBoolStorage, readLastScope, saidOnce, writeBoolStorage, writeLastScope } from './shellStorage';
import { sentKeyOf } from './Home';
import { switchKey } from './ProjectSwitch';

/** The shell's route: where it is, the scope it remembers, and every way of moving (A, B). */
export function useShellRoute(every: boolean, projectId: string | undefined) {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const route = useMemo(
    () => routeFromLocation({ pathname: location.pathname, search: location.search || searchParams.toString() }),
    [location.pathname, location.search, searchParams],
  );

  // Preserve the last active scope ('all' or <projectId>) so refreshing/browsing global routes restores it
  const [lastScope, setLastScope] = useState<string | undefined>(() => {
    if (route.kind === 'project') {
      return route.projectId;
    }
    if (route.kind === 'all') {
      return 'all';
    }
    const stored = readLastScope();
    if (stored) {
      return stored;
    }
    return every || !projectId ? 'all' : projectId;
  });
  useEffect(() => {
    if (route.kind === 'project') {
      setLastScope(route.projectId);
      writeLastScope(route.projectId);
    } else if (route.kind === 'all') {
      setLastScope('all');
      writeLastScope('all');
    }
  }, [route.kind, route.kind === 'project' ? route.projectId : undefined]);

  const projects = useProjects();
  useEffect(() => {
    if (!projects || !lastScope || lastScope === 'all') {
      return;
    }
    if (!projects.projects.some((row) => row.id === lastScope)) {
      const next = projects.projects[0]?.id ?? 'all';
      setLastScope(next);
      writeLastScope(next);
    }
  }, [projects, lastScope]);

  const validLastScope = lastScope && lastScope !== 'all' && projects && !projects.projects.some((row) => row.id === lastScope) ? (projects.projects[0]?.id ?? 'all') : lastScope;
  const activeProjectId = route.kind === 'project' ? route.projectId : validLastScope && validLastScope !== 'all' ? validLastScope : undefined;
  const inAllMode = route.kind === 'all' || !activeProjectId;
  const activeSection = sectionOfRoute(route);
  const isProject = isProjectRoute(route);

  const [railWide, setRailWide] = useState(() => readBoolStorage(RAIL_WIDE_KEY, false));
  const [stripOpen, setStripOpen] = useState(() => readBoolStorage('relay.leadStrip', true));
  const [mobileSheet, setMobileSheet] = useState<'more' | 'switch' | null>(null);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  // Removing a project (B): the drawer, for this project or one picked from the project menu's "…"
  const [removing, setRemoving] = useState<string | null>(null);
  // "Earlier chats", at the head of the Lead conversation: the old chats, in the panel over the page's right
  const [earlier, setEarlier] = useState(false);
  useEffect(() => {
    setStripOpen(readBoolStorage(activeProjectId ? `relay.leadStrip:${activeProjectId}` : 'relay.leadStrip', true));
  }, [activeProjectId]);
  const toggleRailWide = () => {
    setRailWide((was) => {
      const next = !was;
      writeBoolStorage(RAIL_WIDE_KEY, next);
      return next;
    });
  };
  const toggleStrip = () => {
    setStripOpen((was) => {
      const next = !was;
      writeBoolStorage(activeProjectId ? `relay.leadStrip:${activeProjectId}` : 'relay.leadStrip', next);
      return next;
    });
  };
  // Context metadata (cwd, sessionId, timestamp) for ?file=... drawer openings in this session
  const [fileContext, setFileContext] = useState<Record<string, { cwd?: string; sessionId?: string; at?: number }>>({});
  const feedback = useFeedback();
  const lastRemoved = projects?.said;
  useEffect(() => {
    if (lastRemoved && saidOnce(lastRemoved.at)) {
      feedback.done(lastRemoved.text);
    }
  }, [lastRemoved?.at]);

  // Ref-stabilized navigation inputs so callbacks (`navigateToRoute`, `openDrawer`, `showChat`, `inside`)
  // do not churn across route or query-param changes.
  const navNow = { navigate, route, pathname: location.pathname, search: location.search, searchParams, activeProjectId, inAllMode, shown: projects?.shown };
  const navRef = useRef(navNow);
  navRef.current = navNow;

  const navigateToRoute = useCallback((next: RelayRoute, opts?: { fallback?: boolean }) => {
    const cur = navRef.current;
    setEarlier(false);
    setRemoving(null);
    setMobileSheet(null);
    const nextSearch = withDrawerSearch(cur.searchParams, next.drawer);
    const target = `${baseUrlForRoute(next)}${nextSearch}`;
    const current = `${cur.pathname}${cur.search}`;
    if (current === target) {
      return;
    }
    cur.navigate(target, navigateOptionsFor(cur.route, next, opts));
  }, []);

  const navigateToSection = useCallback(
    (section: Section) => {
      const cur = navRef.current;
      const next = routeForSection(section, cur.activeProjectId, cur.inAllMode && section === 'slices');
      if (next.kind === 'project' && cur.shown && next.projectId !== cur.shown) {
        projectsApi()?.switchTo?.(next.projectId, undefined, { history: false });
      } else if (next.kind === 'all' && cur.shown && cur.shown !== 'all') {
        projectsApi()?.switchTo?.('all', undefined, { history: false });
      }
      navigateToRoute(next);
    },
    [navigateToRoute],
  );

  const openDrawer = useCallback(
    (drawer: DrawerRoute, extra?: { cwd?: string; sessionId?: string }) => {
      if (drawer.kind === 'file') {
        setFileContext((prev) => {
          const existing = prev[drawer.path];
          if (!extra && existing) {
            return prev;
          }
          return { ...prev, [drawer.path]: { cwd: extra?.cwd, sessionId: extra?.sessionId, at: Date.now() } };
        });
      }
      navigateToRoute(withDrawer(navRef.current.route, drawer));
    },
    [navigateToRoute],
  );

  const openMilestone = useCallback((id: string) => navigateToRoute({ kind: 'project', projectId: navRef.current.activeProjectId ?? 'default', section: 'roadmap', milestone: id }), [navigateToRoute]);
  const closeDrawer = useCallback(() => {
    navigateToRoute(withoutDrawer(navRef.current.route));
  }, [navigateToRoute]);

  const switchTo = useCallback(
    (to: string, at?: string, opts?: { replace?: boolean }) => {
      const targetRoute: RelayRoute = to === 'all' ? { kind: 'all' } : routeFromOpen(at, to, false);
      navigateToRoute(targetRoute, opts?.replace ? { fallback: true } : undefined);
      projectsApi()?.switchTo?.(to, at, { history: false });
    },
    [navigateToRoute],
  );

  return {
    location, navigate, searchParams, route, projects, activeProjectId, inAllMode, activeSection, isProject,
    railWide, toggleRailWide, stripOpen, toggleStrip, mobileSheet, setMobileSheet, keyboardOpen, setKeyboardOpen,
    removing, setRemoving, earlier, setEarlier, fileContext, feedback, navRef,
    navigateToRoute, navigateToSection, openDrawer, openMilestone, closeDrawer, switchTo,
  };
}
export type ShellRoute = ReturnType<typeof useShellRoute>;

/** What the canonicalising effect reads besides the route: the data each fallback waits for. */
export interface CanonData {
  every: boolean;
  opensAt?: string;
  ownChat: { current: string | undefined };
  plan: { milestones: { id: string }[] } | undefined;
  dashboard: unknown;
  others: { key: string }[];
  sessions: { id: string }[] | undefined;
  knowledge: unknown;
  topics: { name: string }[];
  rawProposals: unknown[] | undefined;
  runningView: { recipe?: unknown } | undefined;
  team: unknown;
  agents: { name: string }[];
  subs: { name: string }[] | undefined;
  entryOf(specPath: string): unknown;
  projectActions: Parameters<typeof sentKeyOf>[0][];
  keptSentNeeds: string[];
}

/** Canonicalize & fall back gracefully (with `replace`) on root, invalid paths, or deleted entities. */
export function useRouteCanon(r: ShellRoute, c: CanonData) {
  const { route, location, searchParams, navigate, activeProjectId, projects, switchTo } = r;
  const { every, opensAt, ownChat, plan, dashboard, others, sessions, knowledge, topics, rawProposals, runningView, team, agents, subs, entryOf, projectActions, keptSentNeeds } = c;
  useEffect(() => {
    const replaceWith = (target: RelayRoute) => {
      const nextUrl = urlForRoute(target);
      if (`${location.pathname}${location.search}` !== nextUrl) {
        navigate(nextUrl, { replace: true });
      }
    };

    // Resolve legacy `?open=...` search param from boot/webClient
    const openParam = searchParams.get('open');
    if (openParam) {
      replaceWith(routeFromOpen(openParam, activeProjectId, every));
      return;
    }

    // Root `/` redirects to the active project or `/all`
    if (route.kind === 'root') {
      if (opensAt) {
        replaceWith(routeFromOpen(opensAt, activeProjectId, every));
      } else if (activeProjectId && !every) {
        replaceWith({ kind: 'project', projectId: activeProjectId, section: 'lead', drawer: route.drawer });
      } else {
        replaceWith({ kind: 'all', drawer: route.drawer });
      }
      return;
    }

    // Canonicalize non-canonical pathnames (e.g. `/settings` -> `/settings/general`, `/p/p1/bogus` -> `/p/p1`)
    const canonicalBase = baseUrlForRoute(route);
    if (location.pathname !== canonicalBase || searchParams.has('milestone')) {
      const preservedSearch = route.drawer ? withDrawerSearch(searchParams, route.drawer) : withDrawerSearch(searchParams, null);
      navigate(`${canonicalBase}${preservedSearch}`, { replace: true });
      return;
    }

    // Invalid/deleted project ID fallback once project list is loaded
    if (route.kind === 'project' && projects) {
      if (!projects.projects.some((p) => p.id === route.projectId)) {
        if (projects.projects.length > 0) {
          switchTo(projects.projects[0].id, undefined, { replace: true });
        } else {
          switchTo('all', undefined, { replace: true });
        }
        return;
      }
    }

    // Invalid/deleted drawer target fallback once backing data is loaded
    const drawer = route.drawer;
    if (drawer) {
      if (drawer.kind === 'slice' && plan && !entryOf(drawer.specPath)) {
        replaceWith(withoutDrawer(route));
        return;
      }
      if (drawer.kind === 'need' && route.kind !== 'all' && plan && dashboard) {
        const needKey = drawer.key;
        const exists = others.some((row) => row.key === needKey) || projectActions.some((a) => a.key === needKey && !keptSentNeeds.includes(sentKeyOf(a)));
        if (!exists) {
          replaceWith(withoutDrawer(route));
          return;
        }
      }
    }

    // Invalid/deleted sub-route fallbacks
    if (route.kind === 'project') {
      if (route.section === 'roadmap' && route.milestone && plan && !plan.milestones.some((m) => m.id === route.milestone)) {
        replaceWith({ kind: 'project', projectId: route.projectId, section: 'roadmap', drawer: route.drawer });
        return;
      }
      if (route.section === 'chat') {
        if (ownChat.current && route.sessionId === ownChat.current) {
          replaceWith({ kind: 'project', projectId: route.projectId, section: 'lead', drawer: route.drawer });
          return;
        }
        if (sessions && route.sessionId !== 'new' && !sessions.some((s) => s.id === route.sessionId)) {
          replaceWith({ kind: 'project', projectId: route.projectId, section: 'lead', drawer: route.drawer });
          return;
        }
      }
      if (route.section === 'knowledge') {
        if ((route.knowledge.view === 'topic' || route.knowledge.view === 'topicEdit') && knowledge && !topics.some((t) => t.name === (route.knowledge as { name: string }).name)) {
          replaceWith({ kind: 'project', projectId: route.projectId, section: 'knowledge', knowledge: { view: 'index' }, drawer: route.drawer });
          return;
        }
        if (route.knowledge.view === 'suggestions' && rawProposals !== undefined && rawProposals.length === 0) {
          replaceWith({ kind: 'project', projectId: route.projectId, section: 'knowledge', knowledge: { view: 'index' }, drawer: route.drawer });
          return;
        }
      }
      if (route.section === 'preview' && route.preview.page !== 'overview' && runningView && !runningView.recipe) {
        replaceWith({ kind: 'project', projectId: route.projectId, section: 'preview', preview: { page: 'overview' }, drawer: route.drawer });
        return;
      }
    }
    if (route.kind === 'agents' && (route.agents.view === 'agent' || route.agents.view === 'edit') && team && !agents.some((a) => a.name === (route.agents as { name: string }).name)) {
      replaceWith({ kind: 'agents', agents: { view: 'index' }, drawer: route.drawer });
      return;
    }
    if (route.kind === 'subscriptions' && route.subscriptions.view === 'sub' && subs && !subs.some((s) => s.name === (route.subscriptions as { name: string }).name)) {
      replaceWith({ kind: 'subscriptions', subscriptions: { view: 'index' }, drawer: route.drawer });
      return;
    }
  }, [route, location.pathname, location.search, searchParams, navigate, activeProjectId, every, opensAt, projects, plan, dashboard, others, sessions, knowledge, topics, rawProposals, switchTo, runningView, team, agents, subs, entryOf, projectActions, keptSentNeeds]);
}

/** The pages that sit over another (Back) and an item open in a list section (Back to the list, when narrow). */
export function pageDepth(route: RelayRoute) {
  const inListDetail =
    (route.kind === 'agents' && route.agents.view !== 'index') ||
    (route.kind === 'subscriptions' && route.subscriptions.view !== 'index') ||
    (route.kind === 'project' && route.section === 'knowledge' && route.knowledge.view !== 'index');
  const isOver =
    (route.kind === 'project' && (route.section === 'chat' || route.section === 'job')) ||
    (route.kind === 'project' && route.section === 'preview' && route.preview.page === 'service') ||
    (route.kind === 'project' && route.section === 'knowledge' && route.knowledge.view === 'topicEdit') ||
    (route.kind === 'agents' && (route.agents.view === 'new' || route.agents.view === 'edit' || route.agents.view === 'map'));
  return { inListDetail, isOver };
}

/** Where a page's Back goes. */
export function backFrom(route: RelayRoute): RelayRoute | undefined {
  if (route.kind === 'agents') {
    return route.agents.view === 'edit' ? { kind: 'agents', agents: { view: 'agent', name: route.agents.name } } : { kind: 'agents', agents: { view: 'index' } };
  }
  if (route.kind === 'subscriptions') {
    return { kind: 'subscriptions', subscriptions: { view: 'index' } };
  }
  if (route.kind === 'project') {
    if (route.section === 'preview' && route.preview.page === 'service') {
      return { kind: 'project', projectId: route.projectId, section: 'preview', preview: { page: 'overview' } };
    } else if (route.section === 'knowledge' && route.knowledge.view === 'topicEdit') {
      return { kind: 'project', projectId: route.projectId, section: 'knowledge', knowledge: { view: 'topic', name: route.knowledge.name } };
    } else if (route.section === 'knowledge') {
      return { kind: 'project', projectId: route.projectId, section: 'knowledge', knowledge: { view: 'index' } };
    }
    return { kind: 'project', projectId: route.projectId, section: 'lead' };
  }
  return undefined;
}

const CRUMBS: Partial<Record<string, string>> = { agents: 'Agents · every project', subscriptions: 'Subscriptions · every project', efficiency: 'Efficiency · every project', globalSettings: 'Settings · every project' };
const SECTION_CRUMBS: Partial<Record<string, string>> = { needs: 'Needs you', preview: 'App Preview', roadmap: 'Roadmap', board: 'Roadmap', knowledge: 'Knowledge', git: 'Git', settings: 'Project Settings', terminal: 'Terminal' };

/** The header's crumb after the project's name. */
export function crumbOf(route: RelayRoute): string {
  if (route.kind === 'all' || route.kind === 'root') {
    return HOME_ACROSS;
  }
  return route.kind === 'project' ? (SECTION_CRUMBS[route.section] ?? 'Lead') : (CRUMBS[route.kind] ?? 'Lead');
}

/** ⌘0 shows every project and ⌘1 to ⌘9 one of them; ⌘K opens the command bar; a file dropped by mistake does not leave Relay. */
export function useShellKeys(projects: ShellRoute['projects'], switchTo: ShellRoute['switchTo'], setCommanding: (open: boolean) => void, usesBrowserFileUpload: boolean | undefined) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      const to = event.metaKey && projects ? switchKey(event.key, projects) : undefined;
      if (to) {
        event.preventDefault();
        if (to !== projects?.shown) {
          switchTo(to);
        }
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [projects, switchTo]);
  // Esc layer guard is mounted via <ShellEscGuard /> before {overlays} so capture-phase Esc runs ahead of FileModal/SlideOver.
  // ⌘K or Ctrl+K anywhere in Relay opens the command bar
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommanding(true);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  // Prevent a mis-aimed file drop in the browser from navigating away from Relay
  useEffect(() => {
    if (!usesBrowserFileUpload) {
      return;
    }
    const stop = (event: DragEvent) => {
      if (event.dataTransfer?.types?.includes('Files')) {
        event.preventDefault();
      }
    };
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', stop);
    return () => {
      window.removeEventListener('dragover', stop);
      window.removeEventListener('drop', stop);
    };
  }, [usesBrowserFileUpload]);
}
