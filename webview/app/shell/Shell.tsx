import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useInRouterContext, useLocation, useNavigate, useSearchParams } from 'react-router';
import type { Bridge, HostResult } from '../bridge';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import { useView, useWantModels } from '../views';
import { Button, IconButton } from '../Button';
import { ChatView } from '../chat/ChatView';
import { useHealth } from '../cockpit/Health';
import { usePlan } from '../cockpit/Plan';
import { useSetup } from '../cockpit/Setup';
import { subActions } from '../cockpit/Subscriptions';
import { useFeedback } from '../feedback';
import { InsideRelay, PageTitle } from '../inside';
import { CommandBar, type Command } from '../next/CommandBar';
import { ownersOf } from '../next/GitGraph';
import { gitActions, needsDeciding, useGit } from '../next/GitPanel';
import type { GitCommit } from '../../../src/shared/contracts/git';
import type { InboxActions } from '../next/Needs';
import type { RoadmapActions } from '../next/Roadmap';
import { useRunning } from '../next/RunControl';
import { ProductPage, type ProductActions } from './Product';
import type { ProductService } from '../../../src/shared/contracts/product';
import { SubPage, SubsList, subStatus } from '../next/SubsDrawer';
import { useTeam } from '../team/TeamTab';
import { ClockProvider, useClock } from '../ui';
import { AgentList, AgentSide, CommitSide, EarlierChats, FileModal, GlobalSettingsSection, GitSection, MilestonePage, ProjectSettingsSection, Suggestions, TopicList, topicStanding } from './Sections';
import { NeedPage, Num, SliceCard, SlicePage, useSlice, type SliceActions } from './Slices';
import { About, Hint, PaneBar, SegControl, SlideOver, Spinner, openDetail, type DetailTarget } from '../kit';
import type { BoardOutcome } from './Board';
import { ActionCards, homeActions, ProjectMark, questionOf, sentKeyOf } from './Home';
import { ProjectPage } from './Project';
import { QuestionDrawer } from './Questions';
import { HelpersPillFor } from '../chat/HelpersPill';
import { AddingPage } from './Adding';
import { addingShown } from '../../../src/shared/adding';
import type { AddingAction } from '../../../src/shared/contracts/adding';
import { feedOf, inboxActs, roadmapActs, sliceActs } from './acts';
import { AllHome } from './AllHome';
import { ProjectSwitch, switchKey } from './ProjectSwitch';
import { bridgeTo, initialsOf, projectsApi, useProjects } from '../projects';
import { RemoveDrawer } from './Remove';
import { PreviewSwitcher } from './PreviewSwitcher';
import { hostCapabilities } from '../hostCapabilities';
import {
  baseUrlForRoute,
  isGlobalSettingsTab,
  isProjectRoute,
  isSliceDrawerTab,
  navigateOptionsFor,
  routeFromLocation,
  titleForRoute,
  urlForRoute,
  withDrawer,
  withDrawerSearch,
  withoutDrawer,
  type DrawerRoute,
  type PreviewRoute,
  type RelayRoute,
} from './routes';

const RunView = lazy(() => import(/* webpackChunkName: "run-view" */ '../board/RunView').then((m) => ({ default: m.RunView })));
const TopicEditor = lazy(() => import(/* webpackChunkName: "topic-editor" */ '../cockpit/TopicEditor').then((m) => ({ default: m.TopicEditor })));
const AgentEditor = lazy(() => import(/* webpackChunkName: "agent-editor" */ '../team/AgentEditor').then((m) => ({ default: m.AgentEditor })));
const TeamMap = lazy(() => import(/* webpackChunkName: "team-map" */ '../team/TeamMap').then((m) => ({ default: m.TeamMap })));
const RoadmapMap = lazy(() => import(/* webpackChunkName: "roadmap" */ './Roadmap').then((m) => ({ default: m.RoadmapMap })));
const Board = lazy(() => import(/* webpackChunkName: "board" */ './Board').then((m) => ({ default: m.Board })));
const AddProjectModal = lazy(() => import(/* webpackChunkName: "add-project-modal" */ './AddProjectModal').then((m) => ({ default: m.AddProjectModal })));
const HostTerminalPage = lazy(() => import(/* webpackChunkName: "host-terminal" */ './HostTerminal').then((m) => ({ default: m.HostTerminalPage })));
import { agentsAsking, chatsAtWork, needsCount, needsOf } from '../../../src/shared/needs';
import { chatRows, deletedSaid, entriesOf, listedKeys, milestoneByRef, oldChats, replyLinkSaid, tagOf, worksOn, type SliceEntry } from './model';
import type { ReplyLink } from '../../../src/shared/touched';
import type { LinkShown } from '../chat/Exchange';

export type Section = 'slices' | 'needs' | 'product' | 'roadmap' | 'board' | 'knowledge' | 'git' | 'projectSettings' | 'agents' | 'usage' | 'terminal' | 'settings';
/**
 * Top rail sections (scoped to the active project): Lead first (the conversation with the agent in charge and where
 * the project is), then App Preview, Roadmap, Board, Knowledge, Git, and Project Settings.
 */
export const PROJECT_SECTIONS: [Section, string][] = [
  ['slices', 'Lead'],
  ['product', 'App Preview'],
  ['roadmap', 'Roadmap'],
  ['board', 'Board'],
  ['knowledge', 'Knowledge'],
  ['git', 'Git'],
  ['projectSettings', 'Project Settings'],
];
/** Bottom rail sections (global across projects): Agents, Subscriptions, and Settings. */
export const GLOBAL_SECTIONS: [Section, string][] = [
  ['agents', 'Agents'],
  ['usage', 'Subscriptions'],
  ['settings', 'Settings'],
];
/** Every section on the rail in display order. */
export const SECTIONS: [Section, string][] = [...PROJECT_SECTIONS, ...GLOBAL_SECTIONS];
/** What the first section is called with every project shown together: Home across them. */
export const HOME_ACROSS = 'Home';
/** The sections with a list beside what is selected; the rest take the width. */
export const LISTED: Section[] = ['agents', 'usage', 'knowledge'];
/**
 * The sections that show the AI tools' models: opening one asks the engine to read them if its reading is old
 * (`useWantModels`). Not the Lead page, which watches Subscriptions and the team all the time for its counts.
 */
export const SHOWS_MODELS: Section[] = ['agents', 'usage'];
/** The sections drawn on the whole middle, what is opened on them sliding over their right. */
export const CANVASED: Section[] = ['slices', 'roadmap', 'board'];
/** The sections shown with every project together: Home across them, and the global sections. */
export const EVERY_PROJECT: Section[] = ['slices', 'agents', 'usage', 'settings'];
/** The drawer's name, by what it shows. */
const DETAIL_LABEL: Record<Exclude<DrawerRoute, { kind: 'file' | 'earlier' | 'remove' | 'add' }>['kind'], string> = { slice: 'Slice', milestone: 'Milestone', need: 'Needs you', commit: 'Commit' };

const LAST_PROJECT_KEY = 'relay.lastProjectId';
const RAIL_WIDE_KEY = 'relay.railWide';

function readBoolStorage(key: string, fallback: boolean): boolean {
  try {
    const val = localStorage.getItem(key);
    return val === null ? fallback : val === '1';
  } catch {
    return fallback;
  }
}

function writeBoolStorage(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // localStorage unavailable
  }
}

function readLastScope(): string | undefined {
  try {
    const val = sessionStorage.getItem(LAST_PROJECT_KEY);
    return val || undefined;
  } catch {
    return undefined;
  }
}

function writeLastScope(scope: string | undefined): void {
  try {
    if (scope) {
      sessionStorage.setItem(LAST_PROJECT_KEY, scope);
    } else {
      sessionStorage.removeItem(LAST_PROJECT_KEY);
    }
  } catch {
    // sessionStorage unavailable
  }
}

/** Whether a line the main process says once has not been said in this window yet (kept for the window's session). */
function saidOnce(at: number): boolean {
  try {
    if (sessionStorage.getItem('relay.said') === String(at)) {
      return false;
    }
    sessionStorage.setItem('relay.said', String(at));
  } catch {
    // (nowhere to remember it: said, perhaps again after a reload)
  }
  return true;
}

/** Below this (< 900px), Relay renders the Spatial Focus mobile layout (52px header, single scroll area, 64px 4-tab dock, bottom sheets). */
export const NARROW_PX = 900;
/** Below this, the context of what is in the middle (a slice's chat's link, an agent, a topic, a commit) goes under it and not beside it. */
export const SIDE_PX = 1180;

const ICONS: Record<Section | 'home' | 'collapse' | 'search' | 'dots' | 'chev' | 'plus', ReactNode> = {
  home: (
    <>
      <path d="M4 11l8-7 8 7" />
      <path d="M6 10v10h12V10" />
      <path d="M10 20v-6h4v6" />
    </>
  ),
  needs: (
    <>
      <path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z" />
      <path d="M10 21h4" />
    </>
  ),
  slices: (
    <>
      <path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-4 3.5V17H6a2 2 0 0 1-2-2z" />
      <path d="M8 9h8" />
      <path d="M8 12.5h5" />
    </>
  ),
  product: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 8.5h18" />
      <path d="M10 11.5l5 2.75-5 2.75z" />
    </>
  ),
  roadmap: (
    <>
      <path d="M5 4v16" />
      <path d="M5 5h11l-2 3.5 2 3.5H5" />
    </>
  ),
  board: (
    <>
      <rect x="3.5" y="4.5" width="4.5" height="15" rx="1.2" />
      <rect x="9.75" y="4.5" width="4.5" height="10" rx="1.2" />
      <rect x="16" y="4.5" width="4.5" height="13" rx="1.2" />
    </>
  ),
  knowledge: (
    <>
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H12v16H6.5A2.5 2.5 0 0 0 4 21.5z" />
      <path d="M20 5.5A2.5 2.5 0 0 0 17.5 3H12v16h5.5A2.5 2.5 0 0 1 20 21.5z" />
    </>
  ),
  git: (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="8" r="2" />
      <path d="M6 7v10" />
      <path d="M18 10c0 4-6 3-11.5 7.5" />
    </>
  ),
  projectSettings: (
    <>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>
  ),
  agents: (
    <>
      <circle cx="9.5" cy="8.5" r="3" />
      <path d="M3.5 19.5c.8-3 3.2-4.5 6-4.5s5.2 1.5 6 4.5" />
      <circle cx="17" cy="9.5" r="2.2" />
      <path d="M16.5 14.8c2 .4 3.5 1.7 4 3.7" />
    </>
  ),
  usage: (
    <>
      <path d="M4 16a8 8 0 0 1 16 0" />
      <path d="M12 16l4-5" />
      <circle cx="12" cy="16" r="1.2" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 9l3 3-3 3M12 15h5" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5v2M12 18.5v2M4.9 6l1.7 1M17.4 17l1.7 1M3.5 12h2M18.5 12h2M4.9 18l1.7-1M17.4 7l1.7-1" />
    </>
  ),
  collapse: (
    <>
      <path d="M3 4h18v16H3z" />
      <path d="M9 4v16" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20.5 20.5L16 16" />
    </>
  ),
  dots: (
    <>
      <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </>
  ),
  chev: <path d="M9 6l6 6-6 6" />,
  plus: <path d="M12 5v14M5 12h14" />,
};

function RailButton({
  icon,
  label,
  current,
  count: given,
  counted,
  onClick,
  extra,
  sectionId,
}: {
  icon: keyof typeof ICONS;
  label: string;
  current?: boolean;
  count?: number;
  /** Subscriptions: its count is how many are at or near a limit, which changes with time alone (a limit starts again). Counted here, against the shared clock, so this button is drawn again when it ticks and the window is not. */
  counted?: HostResult<'host.subs.get'>;
  onClick(): void;
  extra?: string;
  sectionId?: string;
}) {
  const now = useClock();
  const count = counted ? counted.filter((sub) => subStatus(sub, now) === 'needs' || subStatus(sub, now) === 'prob').length : given;
  return (
    <button
      type="button"
      className={`rl-rb${extra ? ` ${extra}` : ''}`}
      data-rail-section={sectionId}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      title={count ? `${label}: ${count} action${count === 1 ? '' : 's'} required` : label}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {ICONS[icon]}
      </svg>
      <span className="rl-rb-l">{label}</span>
      {count ? <span className="rl-n">{count}</span> : null}
    </button>
  );
}

/** How wide Relay's own page is, kept current: it decides between the full layout and the narrow one. */
function useWidth(): number {
  const [width, setWidth] = useState(() => (typeof window === 'undefined' ? 1400 : window.innerWidth));
  useEffect(() => {
    // (a drag of the window's edge says so many times a frame: read once a frame, and only a new width draws)
    let frame = 0;
    const changed = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setWidth(window.innerWidth);
      });
    };
    window.addEventListener('resize', changed);
    return () => (cancelAnimationFrame(frame), window.removeEventListener('resize', changed));
  }, []);
  return width;
}

/** Resolves a legacy `open` boot string (e.g. `"product/how"`, `"slice/changes/a.md"`, `"chat/s1"`) into a `RelayRoute`. */
export function routeFromOpen(open: string | undefined, projectId: string | undefined, every?: boolean): RelayRoute {
  const clean = open?.trim();
  if (!clean) {
    if (every || !projectId) {
      return { kind: 'all' };
    }
    return { kind: 'project', projectId, section: 'lead' };
  }
  const parts = clean.split('/');
  const [head, page, ...rest] = parts;
  if (head === 'all') {
    return { kind: 'all' };
  }
  if (head === 'agents') {
    return { kind: 'agents', agents: { view: 'index' } };
  }
  if (head === 'usage' || head === 'subscriptions') {
    return { kind: 'subscriptions', subscriptions: { view: 'index' } };
  }
  if (head === 'settings' && (page === 'notifications' || page === 'server' || page === 'health')) {
    return { kind: 'globalSettings', tab: page };
  }
  if (!projectId) {
    return head === 'settings' ? { kind: 'globalSettings', tab: isGlobalSettingsTab(page) ? page : 'general' } : { kind: 'all' };
  }
  if (head === 'product' || head === 'preview') {
    const preview: PreviewRoute =
      page === 'how' || page === 'backups' || page === 'log'
        ? { page }
        : (page === 'service' || page === 'services') && rest[0]
          ? { page: 'service', name: rest.join('/') }
          : { page: 'overview' };
    return { kind: 'project', projectId, section: 'preview', preview };
  }
  if ((head === 'roadmap' || head === 'board') && page) {
    return {
      kind: 'project',
      projectId,
      section: head,
      drawer: { kind: 'slice', specPath: parts.slice(1).join('/'), tab: 'overview' },
    };
  }
  if (head === 'chat' && page) {
    return { kind: 'project', projectId, section: 'chat', sessionId: page };
  }
  if (head === 'milestone' && page) {
    return { kind: 'project', projectId, section: 'roadmap', drawer: { kind: 'milestone', id: page } };
  }
  if (head === 'slice' && page && rest.length > 0) {
    const tab = isSliceDrawerTab(page) ? page : 'overview';
    return {
      kind: 'project',
      projectId,
      section: 'lead',
      drawer: { kind: 'slice', specPath: rest.join('/'), tab },
    };
  }
  if (head === 'needs') {
    return { kind: 'project', projectId, section: 'needs' };
  }
  if (head === 'roadmap') {
    return { kind: 'project', projectId, section: 'roadmap' };
  }
  if (head === 'board') {
    return { kind: 'project', projectId, section: 'board' };
  }
  if (head === 'knowledge') {
    return { kind: 'project', projectId, section: 'knowledge', knowledge: { view: 'index' } };
  }
  if (head === 'git') {
    return { kind: 'project', projectId, section: 'git' };
  }
  if (head === 'settings') {
    return { kind: 'project', projectId, section: 'settings', tab: 'general' };
  }
  if (head === 'terminal') {
    return { kind: 'project', projectId, section: 'terminal' };
  }
  return every ? { kind: 'all' } : { kind: 'project', projectId, section: 'lead' };
}

function sectionOfRoute(route: RelayRoute): Section {
  switch (route.kind) {
    case 'root':
    case 'all':
      return 'slices';
    case 'agents':
      return 'agents';
    case 'subscriptions':
      return 'usage';
    case 'globalSettings':
      return 'settings';
    case 'project':
      switch (route.section) {
        case 'lead':
        case 'chat':
        case 'job':
          return 'slices';
        case 'needs':
          return 'needs';
        case 'preview':
          return 'product';
        case 'roadmap':
          return 'roadmap';
        case 'board':
          return 'board';
        case 'knowledge':
          return 'knowledge';
        case 'git':
          return 'git';
        case 'settings':
          return 'projectSettings';
        case 'terminal':
          return 'terminal';
      }
  }
}

function routeForSection(section: Section, projectId: string | undefined, inAllMode: boolean): RelayRoute {
  switch (section) {
    case 'agents':
      return { kind: 'agents', agents: { view: 'index' } };
    case 'usage':
      return { kind: 'subscriptions', subscriptions: { view: 'index' } };
    case 'settings':
      return { kind: 'globalSettings', tab: 'general' };
    case 'slices':
      return inAllMode || !projectId ? { kind: 'all' } : { kind: 'project', projectId, section: 'lead' };
    case 'needs':
      return projectId ? { kind: 'project', projectId, section: 'needs' } : { kind: 'all' };
    case 'product':
      return projectId ? { kind: 'project', projectId, section: 'preview', preview: { page: 'overview' } } : { kind: 'all' };
    case 'roadmap':
      return projectId ? { kind: 'project', projectId, section: 'roadmap' } : { kind: 'all' };
    case 'board':
      return projectId ? { kind: 'project', projectId, section: 'board' } : { kind: 'all' };
    case 'knowledge':
      return projectId ? { kind: 'project', projectId, section: 'knowledge', knowledge: { view: 'index' } } : { kind: 'all' };
    case 'git':
      return projectId ? { kind: 'project', projectId, section: 'git' } : { kind: 'all' };
    case 'projectSettings':
      return projectId ? { kind: 'project', projectId, section: 'settings', tab: 'general' } : { kind: 'globalSettings', tab: 'general' };
    case 'terminal':
      return projectId ? { kind: 'project', projectId, section: 'terminal' } : { kind: 'all' };
  }
}

/** Relay: the rail and the list of a section, the one thing being looked at, and its context. It fills the window, or sits beside the code. */
export { initialsOf };

/** An update to Relay, ready to install (the app's own, src/app/main/updater.ts; none outside the app). */
/** While Relay waits to quit for it, `waiting` says who for (src/app/main/quitWait.ts, `waitingSaid`): "Update now" sits beside it. */
type UpdateShown = { version: string; waiting?: string };
const updateApi = () => (typeof window === 'undefined' ? undefined : (window as unknown as { relayApp?: { update?: { get(): UpdateShown | null; on(handler: (value: unknown) => void): () => void; install(): void; now?(): void } } }).relayApp?.update);

function useUpdate(): UpdateShown | null {
  const [update, setUpdate] = useState(() => updateApi()?.get() ?? null);
  useEffect(() => updateApi()?.on((value) => setUpdate((value as UpdateShown | null) ?? null)), []);
  return update;
}

/** Running in the Relay app (Electron or web), not inside VS Code (`relayApp` may be installed after module load). */
const inApp = () => typeof window !== 'undefined' && 'relayApp' in window;

interface RootProps {
  bridge: Bridge;
  popped?: boolean;
  /** Relay's own version, shown small at the foot of the rail. */
  version?: string;
  /** Where it opens ("product/how"), in development. */
  open?: string;
  /** The Relay app: the project shown (its id), and whether every project is shown together (A.12). */
  projectId?: string;
  everyProject?: boolean;
}

/** Relay's window, under the one clock its pages read the time from (so a tick draws those pages, not the window). */
export function RelayRoot(props: RootProps) {
  const inRouter = useInRouterContext();
  const content = (
    <ClockProvider>
      <Root {...props} />
    </ClockProvider>
  );
  if (inRouter) {
    return content;
  }
  const initial = urlForRoute(routeFromOpen(props.open, props.projectId, props.everyProject));
  return <MemoryRouter initialEntries={[initial]}>{content}</MemoryRouter>;
}

/**
 * Which finished milestones are unfolded on the Roadmap, by project, for as long as the window is open: the window's
 * own memory for the session (it outlives going to another project and back), never the store.
 */
const UNFOLDED = {
  key: (project: string) => `relay.roadmap.unfolded:${project}`,
  get(project: string): ReadonlySet<string> {
    try {
      const kept = JSON.parse(sessionStorage.getItem(this.key(project)) ?? '[]') as unknown;
      return new Set(Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : []);
    } catch {
      return new Set();
    }
  },
  set(project: string, ids: ReadonlySet<string>): void {
    try {
      sessionStorage.setItem(this.key(project), JSON.stringify([...ids]));
    } catch {
      // (a window with no storage of its own: it is remembered while this page is shown)
    }
  },
};

function Root({ bridge, version, open: opensAt, projectId, everyProject }: RootProps) {
  const every = everyProject === true;
  const isInApp = inApp();
  const update = useUpdate();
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

  const validLastScope =
    lastScope && lastScope !== 'all' && projects && !projects.projects.some((row) => row.id === lastScope)
      ? (projects.projects[0]?.id ?? 'all')
      : lastScope;
  const activeProjectId =
    route.kind === 'project'
      ? route.projectId
      : validLastScope && validLastScope !== 'all'
        ? validLastScope
        : undefined;
  const inAllMode = route.kind === 'all' || !activeProjectId;
  const activeSection = sectionOfRoute(route);
  const isProject = isProjectRoute(route);

  const [railWide, setRailWide] = useState(() => readBoolStorage(RAIL_WIDE_KEY, false));
  const [stripOpen, setStripOpen] = useState(() => readBoolStorage('relay.leadStrip', true));
  const [mobileSheet, setMobileSheet] = useState<'more' | 'switch' | null>(null);
  const [lastPlanSection, setLastPlanSection] = useState<'board' | 'roadmap'>('board');
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  // Removing a project (B): the drawer, for this project or one picked from the project menu's "…"
  const [removing, setRemoving] = useState<string | null>(null);
  // "Earlier chats", at the head of the Lead conversation: the old chats, in the panel over the page's right
  const [earlier, setEarlier] = useState(false);
  useEffect(() => {
    if (isProject && (route.section === 'board' || route.section === 'roadmap')) {
      setLastPlanSection(route.section);
    }
  }, [isProject, route.kind === 'project' ? route.section : undefined]);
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
  const navRef = useRef({
    navigate,
    route,
    pathname: location.pathname,
    search: location.search,
    searchParams,
    activeProjectId,
    inAllMode,
    shown: projects?.shown,
  });
  navRef.current = {
    navigate,
    route,
    pathname: location.pathname,
    search: location.search,
    searchParams,
    activeProjectId,
    inAllMode,
    shown: projects?.shown,
  };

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
          return {
            ...prev,
            [drawer.path]: { cwd: extra?.cwd, sessionId: extra?.sessionId, at: Date.now() },
          };
        });
      }
      navigateToRoute(withDrawer(navRef.current.route, drawer));
    },
    [navigateToRoute],
  );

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

  const [commanding, setCommanding] = useState(false);
  const [reading, setReading] = useState(false);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null);
  const [graph, setGraph] = useState<GitCommit[]>([]);
  const width = useWidth();
  const narrow = width < NARROW_PX;

  // Views watched for the active route/project
  const hasProjectStream = Boolean(activeProjectId) && !inAllMode;
  const dashboard = useView<RuntimeResult<'dashboard.get'>>(bridge, 'dashboard');
  const rawProposals = useView<RuntimeResult<'proposals.list'>>(bridge, 'proposals');
  const proposals = rawProposals ?? [];
  const sessions = useView<RuntimeResult<'sessions.list'>>(bridge, 'sessions');
  const projectChat = useView<HostResult<'host.project.chat'>>(bridge, hasProjectStream ? 'projectChat' : 'none');
  const ownChat = useRef<string | undefined>(undefined);
  ownChat.current = projectChat?.sessionId ?? undefined;
  const subs = useView<HostResult<'host.subs.get'>>(bridge, route.kind === 'subscriptions' ? 'subs' : 'none');
  useWantModels(bridge, SHOWS_MODELS.includes(activeSection));
  const knowledge = useView<HostResult<'host.knowledge.get'>>(bridge, isProject && route.section === 'knowledge' ? 'knowledge' : 'none');
  const plan = usePlan(bridge);
  const adding = useView<HostResult<'host.adding.get'>>(bridge, hasProjectStream ? 'adding' : 'none');
  const [leftAdding, setLeftAdding] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const caps = hostCapabilities();
  useEffect(() => projectsApi()?.onAddRequested?.(() => setAddModalOpen(true)), []);
  useEffect(() => {
    if (removing && projects && !projects.projects.some((row) => row.id === removing)) {
      setRemoving(null);
    }
  }, [removing, projects]);

  // Update Home Screen / Dock PWA app badge with live total Needs-you count across projects
  const totalNeedsAcross = projects?.projects.reduce((sum, p) => sum + (p.needs ?? 0), 0) ?? 0;
  useEffect(() => {
    if (!caps.isWeb || typeof navigator === 'undefined') {
      return;
    }
    const nav = navigator as Navigator & { setAppBadge?(count?: number): Promise<void>; clearAppBadge?(): Promise<void> };
    if (totalNeedsAcross > 0) {
      void nav.setAppBadge?.(totalNeedsAcross).catch(() => undefined);
    } else {
      void nav.clearAppBadge?.().catch(() => undefined);
    }
  }, [caps.isWeb, totalNeedsAcross]);

  // iOS Safari visualViewport keyboard awareness: hide mobile bottom tabs while typing so composer stays unobstructed
  useEffect(() => {
    if (!caps.hasMobileNav || typeof window === 'undefined' || !window.visualViewport) {
      return;
    }
    const vv = window.visualViewport;
    const onResize = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKeyboardOpen(kb > 120);
      document.documentElement.style.setProperty('--k-kb-h', `${Math.round(kb)}px`);
    };
    vv.addEventListener('resize', onResize);
    return () => {
      vv.removeEventListener('resize', onResize);
      document.documentElement.style.removeProperty('--k-kb-h');
    };
  }, [caps.hasMobileNav]);

  const openServerLogs = useCallback(() => {
    navigateToRoute({ kind: 'globalSettings', tab: 'logs' });
  }, [navigateToRoute]);

  const addingAct = useCallback((action: AddingAction, input?: { start?: string; stop?: string; url?: string; command?: string }) => bridge.host('host.adding.act', { action, ...input }).then((answer) => (feedback.tell(answer), answer)), [bridge]);
  const setup = useSetup(bridge, (isProject && route.section === 'settings') || !isInApp);
  const currentProjectRow = projects?.projects.find((row) => row.id === activeProjectId);
  const projectRoot = setup.setup?.root ?? currentProjectRow?.root;
  /** The project this window shows, by its name or folder's name. */
  const projectName = currentProjectRow?.name ?? (projectRoot ? projectRoot.split(/[\\/]/).filter(Boolean).pop() : undefined);
  const health = useHealth(bridge, route.kind === 'globalSettings');
  const team = useTeam(bridge, route.kind === 'agents');
  const git = useGit(bridge, isProject && route.section === 'git');

  // Sync document.title with the active React Router route and drawer
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = titleForRoute(route, { projectName });
    }
  }, [route, projectName]);

  // Ensure at most one SlideOver drawer is open at a time
  const openEarlier = () => {
    setRemoving(null);
    openDrawer({ kind: 'earlier' });
  };
  const openRemoving = (id: string) => {
    setEarlier(false);
    openDrawer({ kind: 'remove', ...(id && id !== activeProjectId ? { projectId: id } : {}) });
  };

  // Close non-URL drawers and sheets on route changes
  useEffect(() => {
    setEarlier(false);
    setMobileSheet(null);
  }, [location.pathname, location.search]);

  // A file an agent showed while the owner was elsewhere
  const [shownIn, setShownIn] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ path: string; sessionId?: string } | null>(null);
  const onChat = useRef<string | undefined>(undefined);

  const planned = useMemo(() => entriesOf(plan.plan), [plan.plan]);
  const agents = team?.agents ?? [];
  const topics = knowledge?.topics ?? [];
  const needs = useMemo(() => needsOf(plan.plan, dashboard), [plan.plan, dashboard]);
  const chats = useMemo(() => chatRows(sessions ?? [], planned, dashboard, needs), [sessions, planned, dashboard, needs]);

  // ⌘0 shows every project, ⌘1 to ⌘9 one of them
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
    if (!caps.usesBrowserFileUpload) {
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
  }, [caps.usesBrowserFileUpload]);

  const showChat = useCallback(
    (sessionId: string) => {
      const pid = navRef.current.activeProjectId ?? 'default';
      if (sessionId === ownChat.current) {
        navigateToRoute({ kind: 'project', projectId: pid, section: 'lead' });
      } else {
        navigateToRoute({ kind: 'project', projectId: pid, section: 'chat', sessionId });
      }
    },
    [navigateToRoute],
  );

  // The Roadmap's finished milestones the owner unfolded: kept per project for the session
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => UNFOLDED.get(activeProjectId ?? ''));
  const unfold = useCallback((id: string, open: boolean) => setUnfolded((was) => new Set(open ? [...was, id] : [...was].filter((one) => one !== id))), []);
  useEffect(() => setUnfolded(UNFOLDED.get(activeProjectId ?? '')), [activeProjectId]);
  useEffect(() => UNFOLDED.set(activeProjectId ?? '', unfolded), [activeProjectId, unfolded]);

  const openFileDrawer = useCallback(
    (path: string, from?: { cwd?: string; line?: number; sessionId?: string; tab?: 'file' | 'history' }) => {
      openDrawer({ kind: 'file', path, line: from?.line, tab: from?.tab ?? 'file' }, { cwd: from?.cwd, sessionId: from?.sessionId });
    },
    [openDrawer],
  );

  const showDetail = useCallback(
    (target: DetailTarget) =>
      openDetail(target, {
        drawer: (next) => {
          const pid = navRef.current.activeProjectId;
          if (next.kind === 'slice') {
            openDrawer({ kind: 'slice', specPath: next.specPath, tab: next.tab ?? 'overview' });
          } else if (next.kind === 'milestone') {
            openDrawer({ kind: 'milestone', id: next.id });
          } else if (next.kind === 'job') {
            if (pid) {
              navigateToRoute({ kind: 'project', projectId: pid, section: 'job', runId: next.runId });
            }
          } else if (next.kind === 'topic') {
            if (pid) {
              navigateToRoute({ kind: 'project', projectId: pid, section: 'knowledge', knowledge: { view: 'topic', name: next.name } });
            }
          }
        },
        viewer: (file) => openFileDrawer(file.path, { cwd: file.cwd, line: file.line, sessionId: file.sessionId }),
      }),
    [openDrawer, openFileDrawer, navigateToRoute],
  );

  useEffect(() => {
    const showFile = (path: string, sessionId?: string, direct?: boolean) => {
      if (direct) {
        openFileDrawer(path, { sessionId });
        return;
      }
      if (sessionId && onChat.current === sessionId) {
        return;
      }
      if (sessionId) {
        setShownIn((was) => ({ ...was, [sessionId]: path }));
      }
      setNotice({ path, sessionId });
    };
    void bridge.host('host.window.get', {}).then((answer) => {
      if (answer.ok && answer.value.show) {
        showChat(answer.value.show);
      }
      if (answer.ok && answer.value.showFile) {
        showFile(answer.value.showFile.path, answer.value.showFile.sessionId);
      }
    });
    const offChat = bridge.onShow(showChat);
    const offFile = bridge.onShowFile(showFile);
    const offSlice = bridge.onShowSlice((specPath) => {
      const pid = navRef.current.activeProjectId;
      if (pid) {
        navigateToRoute({ kind: 'project', projectId: pid, section: 'lead', drawer: { kind: 'slice', specPath, tab: 'overview' } });
      }
    });
    const offSay = bridge.onSay((text) => feedback.done(text));
    const offSection = bridge.onShowSection?.((section) => {
      const pid = navRef.current.activeProjectId;
      if (section === 'git' && pid) {
        navigateToRoute({ kind: 'project', projectId: pid, section: 'git' });
      } else if (section === 'settings') {
        navigateToRoute(
          pid
            ? { kind: 'project', projectId: pid, section: 'settings', tab: 'general' }
            : { kind: 'globalSettings', tab: 'general' },
        );
      }
    });
    return () => (offChat(), offFile(), offSlice(), offSay(), offSection?.());
  }, [bridge, navigateToRoute, openFileDrawer, showChat]);

  // "Set up this project" was asked for: its steps are under Project Settings
  useEffect(() => {
    if (setup.setup?.open) {
      navigateToRoute(
        activeProjectId
          ? { kind: 'project', projectId: activeProjectId, section: 'settings', tab: 'general' }
          : { kind: 'globalSettings', tab: 'general' },
      );
    }
  }, [setup.setup?.openedAt]);

  const act: InboxActions = useMemo(
    () => ({
      ...inboxActs(bridge, feedback, showChat),
      openUsage: () => navigateToRoute({ kind: 'subscriptions', subscriptions: { view: 'index' } }),
    }),
    [bridge, showChat, navigateToRoute],
  );
  const roadmap: RoadmapActions = useMemo(() => roadmapActs(bridge, feedback), [bridge]);
  const planActions = {
    ...plan.actions,
    openChat: showChat,
    open: (path: string) => openFileDrawer(path),
  };

  // The product's running state, once for the whole app
  const running = useRunning(bridge, feedback.tell, {
    log: () => {
      if (activeProjectId) {
        navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'preview', preview: { page: 'log' } });
      }
    },
  });
  const productServices = useView<ProductService[]>(bridge, isProject && route.section === 'preview' ? 'productServices' : 'none');
  const toldOf = (answer: Parameters<typeof feedback.tell>[0], done?: string) => void feedback.tell(answer, done);
  const productAct: ProductActions = {
    restart: () => bridge.host('host.run.restart', {}).then((answer) => toldOf(answer, 'Restarted.')),
    backupNow: () => bridge.host('host.run.backup', {}).then((answer) => toldOf(answer, 'Backed up.')),
    restore: (id) =>
      bridge.host('host.run.restore', { id }).then((answer) => {
        const cancelled = answer.ok && (answer.value as { cancelled?: boolean }).cancelled === true;
        if (!cancelled) {
          toldOf(answer, 'Data restored.');
        }
      }),
    restartService: (name) => bridge.host('host.run.restartService', { name }).then((answer) => toldOf(answer, `${name} restarted.`)),
    fix: () => bridge.host('host.run.fix', {}).then((answer) => toldOf(answer, 'Lead is on it, in the project’s chat.')),
    saveRecipe: (recipe) => bridge.host('host.run.saveRecipe', { recipe }).then((answer) => (answer.ok ? answer.value : { problem: answer.error.issues[0] ?? 'It could not be saved.' })),
    restartNew: () => bridge.host('host.run.restartNew', {}).then((answer) => toldOf(answer)),
  };
  const sliceAct: SliceActions = {
    ...sliceActs(bridge, feedback),
    retry: roadmap.retry,
    openChat: showChat,
    openFile: (path, at) => openFileDrawer(path, { tab: at }),
    openAgent: (name) => navigateToRoute({ kind: 'agents', agents: { view: 'agent', name } }),
    openTopic: (name) => {
      if (activeProjectId) {
        navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'knowledge', knowledge: { view: 'topic', name } });
      }
    },
  };
  const gitAct = gitActions(bridge, feedback.tell, () => {
    if (activeProjectId) {
      navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'git' });
    }
  });
  const readUsage = (kind?: string) => {
    setReading(true);
    void bridge.request('usage.refresh', kind ? { runnerKind: kind } : {}).finally(() => setReading(false));
  };

  // What needs the owner
  const { entries, others } = useMemo(
    () =>
      feedOf(
        plan.plan,
        dashboard,
        act,
        roadmap,
        (id) => openDrawer({ kind: 'milestone', id }),
        { entries: planned, needs },
      ),
    [plan.plan, dashboard, act, roadmap, openDrawer, planned, needs],
  );
  const drawn = listedKeys(entries, others).sort().join('\n');
  useEffect(() => {
    if (plan.plan && drawn !== needs.map((need) => need.key).sort().join('\n')) {
      console.error(`Relay: Lead's "Needs you" does not match the list of what needs you.\nDrawn:\n${drawn}\nThe list:\n${needs.map((need) => need.key).sort().join('\n')}`);
    }
  }, [drawn]);

  const old = useMemo(() => oldChats(chats, Date.now()), [chats]);
  const counts: Partial<Record<Section, number>> = {
    slices: inAllMode ? (projects?.projects ?? []).reduce((sum, row) => sum + (row.needs ?? 0), 0) : needsCount(needs, dashboard),
    knowledge: proposals.length,
    git: needsDeciding(git).length,
    settings: health.report?.now.length ?? 0,
  };

  const entryOf = useCallback((specPath: string) => entries.find((entry) => entry.slice.specPath === specPath), [entries]);
  const projectActions = useMemo(
    () =>
      homeActions(entries, others, {
        ...sliceAct,
        drop: sliceAct.remove,
        open: (specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' }),
      }),
    [entries, others, sliceAct, openDrawer],
  );
  const [sentNeeds, setSentNeeds] = useState<string[]>([]);
  const currentSentKeys = useMemo(() => projectActions.map(sentKeyOf), [projectActions]);
  const keptSentNeeds = useMemo(
    () => sentNeeds.filter((key) => currentSentKeys.includes(key)),
    [sentNeeds, currentSentKeys],
  );
  useEffect(() => {
    if (keptSentNeeds.length !== sentNeeds.length) {
      setSentNeeds(keptSentNeeds);
    }
  }, [keptSentNeeds, sentNeeds.length]);

  const needDrawerKey = route.drawer?.kind === 'need' && route.kind !== 'all' ? route.drawer.key : undefined;
  const matchedNeedAction = needDrawerKey
    ? projectActions.find((candidate) => candidate.key === needDrawerKey && !keptSentNeeds.includes(sentKeyOf(candidate)))
    : undefined;
  const matchedNeedQuestion = matchedNeedAction ? questionOf(matchedNeedAction) : undefined;

  // Canonicalize & fall back gracefully (with `replace`) on root, invalid paths, or deleted entities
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
    if (location.pathname !== canonicalBase) {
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
      if (drawer.kind === 'slice' && plan.plan && !entryOf(drawer.specPath)) {
        replaceWith(withoutDrawer(route));
        return;
      }
      if (drawer.kind === 'milestone' && plan.plan && !plan.plan.milestones.some((m) => m.id === drawer.id)) {
        replaceWith(withoutDrawer(route));
        return;
      }
      if (drawer.kind === 'need' && route.kind !== 'all' && plan.plan && dashboard) {
        const needKey = drawer.key;
        const exists =
          others.some((r) => r.key === needKey) ||
          projectActions.some((a) => a.key === needKey && !keptSentNeeds.includes(sentKeyOf(a)));
        if (!exists) {
          replaceWith(withoutDrawer(route));
          return;
        }
      }
    }

    // Invalid/deleted sub-route fallbacks
    if (route.kind === 'project') {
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
      if (route.section === 'preview' && route.preview.page !== 'overview' && running.view && !running.view.recipe) {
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
  }, [
    route,
    location.pathname,
    location.search,
    searchParams,
    navigate,
    activeProjectId,
    every,
    opensAt,
    projects,
    plan.plan,
    dashboard,
    others,
    sessions,
    knowledge,
    topics,
    rawProposals,
    switchTo,
    running.view,
    team,
    agents,
    subs,
    entryOf,
    projectActions,
    keptSentNeeds,
  ]);

  const chatId = isProject && route.section === 'chat' ? route.sessionId : undefined;
  onChat.current = chatId ?? (isProject && route.section === 'lead' && !inAllMode ? ownChat.current : undefined);
  useEffect(() => {
    if (chatId && shownIn[chatId]) {
      setShownIn((was) => Object.fromEntries(Object.entries(was).filter(([id]) => id !== chatId)));
      setNotice((was) => (was?.sessionId === chatId ? null : was));
    }
  }, [chatId, shownIn]);

  const chatRow = chatId ? chats.find((row) => row.id === chatId) : undefined;
  const chatSlice = chatId ? chatRow?.slice : undefined;

  const drawerEntry = route.drawer?.kind === 'slice' ? entryOf(route.drawer.specPath) : undefined;
  const { history: drawerHistory } = useSlice(bridge, drawerEntry);

  const deleteOld = () =>
    void bridge.host('host.deleteChats', { sessionIds: old }).then((answer) => {
      const said = answer.ok ? deletedSaid(answer.value) : { text: 'The chats could not be deleted.', bad: true };
      if (said) {
        (said.bad ? feedback.fail : feedback.done)(said.text);
      }
    });

  const latest = useRef({ entries, sliceAct });
  latest.current = { entries, sliceAct };
  const sliceCard = useCallback(
    (specPath: string) => {
      const entry = entries.find((candidate) => candidate.slice.specPath === specPath.replace(/\\/g, '/'));
      return entry ? <SliceCard entry={entry} act={latest.current.sliceAct} onOpen={() => openDrawer({ kind: 'slice', specPath: entry.slice.specPath, tab: 'steps' })} /> : null;
    },
    [entries, openDrawer, running.view, running.now.state, running.now.target],
  );

  const chatWith = (name: string) =>
    void bridge.request('agent.chat', { agentName: name, cwd: projectRoot ?? '' }).then((answer) => (answer.ok ? showChat(answer.value.id) : feedback.tell(answer)));

  const milestonesNow = plan.plan?.milestones;
  const linkOf = useCallback(
    (link: ReplyLink): LinkShown | undefined => {
      const said = replyLinkSaid(link, milestonesNow ?? [], entries);
      if (!said) {
        return undefined;
      }
      const milestoneId = link.to === 'milestone' || link.to === 'release' ? (milestoneByRef(milestonesNow ?? [], link.to === 'milestone' ? link.id : link.milestone)?.id ?? '') : '';
      const open = (): void => {
        if (link.to === 'slice') {
          const matched = entries.find((entry) => replyLinkSaid(link, milestonesNow ?? [], [entry]))?.slice.specPath ?? link.specPath;
          openDrawer({ kind: 'slice', specPath: matched, tab: 'overview' });
        } else if (link.to === 'milestone' || link.to === 'release') {
          openDrawer({ kind: 'milestone', id: milestoneId });
        } else if (link.to === 'topic') {
          if (activeProjectId) {
            navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'knowledge', knowledge: { view: 'topic', name: link.name } });
          }
        } else if (link.to === 'run' || link.to === 'data') {
          navigateToSection('product');
        } else if (link.to === 'settings') {
          navigateToSection('projectSettings');
        } else {
          navigateToSection(link.to);
        }
      };
      return { ...said, open };
    },
    [entries, milestonesNow, activeProjectId, openDrawer, navigateToRoute, navigateToSection],
  );

  const inside = useMemo(
    () => ({
      linkOf,
      started: (id: string) => {
        if (activeProjectId) {
          navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'chat', sessionId: id }, { fallback: true });
        }
      },
      openAgents: () => navigateToSection('agents'),
      openChat: showChat,
      openDetail: showDetail,
      openJob: (runId: string) => showDetail({ kind: 'job', runId }),
      openFile: (path: string, from: { cwd?: string; line?: number; sessionId?: string }) => openFileDrawer(path, from),
      openSlice: (specPath: string) => openDrawer({ kind: 'slice', specPath, tab: 'overview' }),
      openSliceOfRun: (runId: string) => {
        const built = latest.current.entries.find((entry) => entry.slice.runId === runId || entry.slice.copyRunId === runId || entry.slice.record?.runId === runId);
        showDetail(built ? { kind: 'slice', specPath: built.slice.specPath, tab: 'overview' } : { kind: 'job', runId });
      },
      sliceCard,
    }),
    [sliceCard, linkOf, activeProjectId, navigateToRoute, navigateToSection, showChat, showDetail, openFileDrawer, openDrawer],
  );

  const hasList = LISTED.includes(activeSection);

  // Selected item in list-based sections (explicit route or desktop default first item)
  const sortedSubs = useMemo(
    () => [...(subs ?? [])].sort((a, b) => Math.max(-1, ...b.limits.map((row) => row.usedPercent)) - Math.max(-1, ...a.limits.map((row) => row.usedPercent))),
    [subs],
  );
  const selectedSubName = route.kind === 'subscriptions' && route.subscriptions.view === 'sub' ? route.subscriptions.name : sortedSubs[0]?.name;
  const selectedAgentName = route.kind === 'agents' && (route.agents.view === 'agent' || route.agents.view === 'edit' || route.agents.view === 'map') ? route.agents.name : agents[0]?.name;
  const selectedTopicName =
    isProject && route.section === 'knowledge'
      ? route.knowledge.view === 'topic' || route.knowledge.view === 'topicEdit'
        ? route.knowledge.name
        : route.knowledge.view === 'suggestions'
          ? ''
          : proposals.length
            ? ''
            : topics[0]?.name
      : undefined;

  const list =
    activeSection === 'usage' ? (
      <SubsList
        subs={subs}
        selected={route.kind === 'subscriptions' && route.subscriptions.view === 'sub' ? route.subscriptions.name : !narrow ? selectedSubName : undefined}
        onPick={(name) => navigateToRoute({ kind: 'subscriptions', subscriptions: { view: 'sub', name } })}
        onAdd={() => void bridge.host('host.subs.add', {}).then((answer) => feedback.tell(answer))}
        reading={reading}
      />
    ) : activeSection === 'agents' ? (
      <AgentList
        agents={team?.agents}
        catalog={team?.catalog ?? {}}
        dashboard={dashboard}
        asking={agentsAsking(needs)}
        selected={route.kind === 'agents' && route.agents.view === 'agent' ? route.agents.name : !narrow ? selectedAgentName : undefined}
        onPick={(name) => navigateToRoute({ kind: 'agents', agents: { view: 'agent', name } })}
        onNew={() => navigateToRoute({ kind: 'agents', agents: { view: 'new' } })}
        onMap={() => navigateToRoute({ kind: 'agents', agents: { view: 'map' } })}
      />
    ) : activeSection === 'knowledge' && activeProjectId ? (
      <TopicList
        topics={knowledge?.topics}
        selected={
          isProject && route.section === 'knowledge' && route.knowledge.view !== 'index'
            ? route.knowledge.view === 'suggestions'
              ? ''
              : (route.knowledge as { name?: string }).name
            : !narrow
              ? selectedTopicName
              : undefined
        }
        onPick={(name) =>
          navigateToRoute({
            kind: 'project',
            projectId: activeProjectId,
            section: 'knowledge',
            knowledge: name ? { view: 'topic', name } : { view: 'suggestions' },
          })
        }
        onNew={() =>
          void bridge.host('host.knowledge.create', {}).then(
            (answer) =>
              answer.ok &&
              answer.value.name &&
              navigateToRoute({
                kind: 'project',
                projectId: activeProjectId,
                section: 'knowledge',
                knowledge: { view: 'topicEdit', name: answer.value.name as string },
              }),
          )
        }
        suggestions={proposals.length}
      />
    ) : null;

  // Determine whether a sub-page / item is open in the middle (for narrow back-to-list and pagebar Back button)
  const inListDetail =
    (route.kind === 'agents' && route.agents.view !== 'index') ||
    (route.kind === 'subscriptions' && route.subscriptions.view !== 'index') ||
    (isProject && route.section === 'knowledge' && route.knowledge.view !== 'index');
  const isOver =
    (isProject && (route.section === 'chat' || route.section === 'job')) ||
    (isProject && route.section === 'preview' && route.preview.page === 'service') ||
    (isProject && route.section === 'knowledge' && route.knowledge.view === 'topicEdit') ||
    (route.kind === 'agents' && (route.agents.view === 'new' || route.agents.view === 'edit' || route.agents.view === 'map'));

  const goBackFromPage = () => {
    if (route.kind === 'agents') {
      if (route.agents.view === 'edit') {
        navigateToRoute({ kind: 'agents', agents: { view: 'agent', name: route.agents.name } });
      } else {
        navigateToRoute({ kind: 'agents', agents: { view: 'index' } });
      }
      return;
    }
    if (route.kind === 'subscriptions') {
      navigateToRoute({ kind: 'subscriptions', subscriptions: { view: 'index' } });
      return;
    }
    if (route.kind === 'project') {
      if (route.section === 'preview' && route.preview.page === 'service') {
        navigateToRoute({ kind: 'project', projectId: route.projectId, section: 'preview', preview: { page: 'overview' } });
      } else if (route.section === 'knowledge' && route.knowledge.view === 'topicEdit') {
        navigateToRoute({ kind: 'project', projectId: route.projectId, section: 'knowledge', knowledge: { view: 'topic', name: route.knowledge.name } });
      } else if (route.section === 'knowledge') {
        navigateToRoute({ kind: 'project', projectId: route.projectId, section: 'knowledge', knowledge: { view: 'index' } });
      } else {
        navigateToRoute({ kind: 'project', projectId: route.projectId, section: 'lead' });
      }
    }
  };

  // Which slice or milestone a commit in the Git graph belongs to
  const commitOwner = (hash: string): { label: string; open(): void } | undefined => {
    const milestones = plan.plan?.milestones ?? [];
    const owners = ownersOf(
      graph,
      [...entries.flatMap((entry) => (entry.slice.record?.mergeCommit ? [{ commit: entry.slice.record.mergeCommit, owner: `slice:${entry.slice.specPath}` }] : [])), ...milestones.flatMap((milestone) => (milestone.record?.mergeCommit ? [{ commit: milestone.record.mergeCommit, owner: `milestone:${milestone.id}` }] : []))],
      milestones.flatMap((milestone) => (milestone.record ? [{ ref: milestone.record.branch, owner: `milestone:${milestone.id}` }] : [])),
    );
    const owner = owners.get(hash);
    if (owner?.startsWith('slice:')) {
      const entry = entryOf(owner.slice('slice:'.length));
      return entry ? { label: `Open its slice: ${entry.n} ${entry.slice.title}`, open: () => openDrawer({ kind: 'slice', specPath: entry.slice.specPath, tab: 'overview' }) } : undefined;
    }
    if (owner?.startsWith('milestone:')) {
      const milestone = milestones.find((candidate) => candidate.id === owner.slice('milestone:'.length));
      return milestone ? { label: `Open its milestone: ${milestone.title}`, open: () => openDrawer({ kind: 'milestone', id: milestone.id }) } : undefined;
    }
    return undefined;
  };

  const selectedCommit = isProject && route.section === 'git' ? route.sha : undefined;
  const activeCommit = isProject && route.section === 'git' ? (route.drawer?.kind === 'commit' ? route.drawer.hash : selectedCommit) : undefined;
  const agentShown = route.kind === 'agents' && selectedAgentName ? agents.find((candidate) => candidate.name === selectedAgentName) : undefined;
  const showAgentSide = route.kind === 'agents' && (route.agents.view === 'agent' || (route.agents.view === 'index' && !narrow)) && agentShown;
  const sideBody = chatSlice ? (
    <section>
      <Button variant="link" title="What happened to it, step by step, and who did what" onClick={() => openDrawer({ kind: 'slice', specPath: chatSlice.slice.specPath, tab: 'steps' })}>
        {chatSlice.slice.title}: its steps
      </Button>
    </section>
  ) : showAgentSide ? (
    <AgentSide working={worksOn(dashboard, agentShown.name)} />
  ) : null;

  const sideColumn = sideBody ? (
    <>
      <PaneBar title={chatSlice ? 'The slice it builds' : 'What it is doing now'} />
      {sideBody}
    </>
  ) : null;

  const showAdding = !inAllMode && isProject && route.section === 'lead' && addingShown(adding, leftAdding);
  useEffect(() => {
    if (adding?.stage === 'proving' && (!isProject || route.section !== 'lead')) {
      setLeftAdding(true);
    }
  }, [isProject, route.kind === 'project' ? route.section : route.kind, adding?.stage]);

  // Canvased routes: AllHome, Lead, Roadmap, Board; SlideOver drawer opens over any route when ?slice=, ?milestone=, ?need=, ?commit= (or legacy /git/:sha) is set
  const canvased = route.kind === 'all' || (isProject && CANVASED.includes(activeSection) && !isOver);
  const panelOf =
    route.drawer &&
    route.drawer.kind !== 'file' &&
    route.drawer.kind !== 'earlier' &&
    route.drawer.kind !== 'remove' &&
    route.drawer.kind !== 'add' &&
    !(route.drawer.kind === 'need' && (route.kind === 'all' || Boolean(matchedNeedQuestion)))
      ? route.drawer
      : undefined;
  const effectivePanel = panelOf ?? (selectedCommit ? ({ kind: 'commit', hash: selectedCommit } as const) : undefined);

  const renderLeadOrAll = (pid: string) => {
    if (showAdding && adding) {
      return <AddingPage view={adding} baseline={plan.plan?.core?.baseline} act={addingAct} />;
    }
    if (!plan.plan) {
      return currentProjectRow && (!currentProjectRow.up || currentProjectRow.problem) ? (
        <div className="rl-starting">
          {currentProjectRow.problem ? (
            <>
              <b>{projectName ?? 'Project'} could not start</b>
              <p className="rl-muted">{currentProjectRow.problem}</p>
              {caps.hasServerStatus && pid ? (
                <ProjectStoreBackupRestore
                  projectId={pid}
                  onDone={(msg, bad) => (bad ? feedback.fail(msg) : feedback.done(msg))}
                />
              ) : null}
            </>
          ) : (
            <>
              <div className="k-line">
                <Spinner label="Starting" />
                <b>Setting up {projectName ?? 'project'}…</b>
              </div>
              <p className="rl-muted">{currentProjectRow.startingPhase || 'Starting project engine…'}</p>
            </>
          )}
          {caps.hasServerLogs ? (
            <Button variant="link" onClick={openServerLogs}>
              View server logs
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="rl-muted rl-mid">Loading…</p>
      );
    }
    return (
      <ProjectPage
        project={{ id: pid, name: projectName ?? 'Your project', root: projectRoot ?? undefined }}
        milestones={plan.plan.milestones}
        actions={projectActions}
        needKey={route.drawer?.kind === 'need' ? route.drawer.key : null}
        onOpenNeed={(key) => (key ? openDrawer({ kind: 'need', key }) : closeDrawer())}
        sentNeedKeys={keptSentNeeds}
        entries={entries}
        chats={chatsAtWork(dashboard)}
        product={running.view?.run ? { state: running.now.state, url: running.view.run.url, outside: running.now.state === 'running' && running.view.run.outside, goneAt: running.now.state === 'stopped' ? running.view.run.goneAt : undefined } : { state: running.now.state, url: null }}
        core={plan.plan.core}
        lead={projectChat?.agent ?? 'Lead'}
        conversation={
          projectChat?.sessionId ? (
            <div className="rl-chat">
              <ChatView key={projectChat.sessionId} bridge={bridge} sessionId={projectChat.sessionId} inside={inside} project projectId={pid} />
            </div>
          ) : (
            <p className="rl-muted rl-mid">{projectChat?.problem ?? 'Loading…'}</p>
          )
        }
        pill={projectChat?.sessionId ? <HelpersPillFor bridge={bridge} sessionId={projectChat.sessionId} onOpen={showChat} /> : null}
        narrow={narrow}
        onEarlier={openEarlier}
        onSlice={(specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' })}
        onChat={showChat}
        onMilestone={(id) => navigateToRoute({ kind: 'project', projectId: pid, section: 'roadmap', drawer: { kind: 'milestone', id } })}
        onRoadmap={() => navigateToRoute({ kind: 'project', projectId: pid, section: 'roadmap' })}
        onBoard={() => navigateToRoute({ kind: 'project', projectId: pid, section: 'board' })}
        onRun={() => navigateToRoute({ kind: 'project', projectId: pid, section: 'preview', preview: { page: 'overview' } })}
        empty={!plan.plan.hasRoadmap ? <NoRoadmap planning={plan.plan.planning} onPlan={plan.actions.planRoadmap} onChat={showChat} /> : null}
      />
    );
  };

  const renderAgentMiddle = () => {
    if (route.kind !== 'agents') {
      return null;
    }
    const sub = route.agents;
    if (sub.view === 'new') {
      return (
        <div className="rl-embed">
          <AgentEditor key="new" bridge={bridge} agentName={undefined} scope={undefined} />
        </div>
      );
    }
    if (sub.view === 'edit') {
      return (
        <div className="rl-embed">
          <AgentEditor key={`edit:${sub.name}`} bridge={bridge} agentName={sub.name} scope={undefined} />
        </div>
      );
    }
    if (sub.view === 'map') {
      return (
        <div className="rl-embed rl-embed-fill">
          <TeamMap bridge={bridge} agentName={sub.name} />
        </div>
      );
    }
    const agent = selectedAgentName ? agents.find((candidate) => candidate.name === selectedAgentName) : undefined;
    if (!agent) {
      return <p className="rl-muted rl-mid">{team ? 'No agents yet.' : 'Loading…'}</p>;
    }
    return (
      <div className="rl-embed">
        <AgentEditor key={`read:${agent.name}`} bridge={bridge} agentName={agent.name} scope={undefined} start="read" onChat={chatWith} />
      </div>
    );
  };

  const renderSubMiddle = () => {
    const shownSub = selectedSubName ? subs?.find((candidate) => candidate.name === selectedSubName) : undefined;
    if (!shownSub) {
      return <p className="rl-muted rl-mid">{subs && !subs.length ? 'Add an AI tool to start.' : subs ? 'Pick a subscription.' : 'Loading…'}</p>;
    }
    return <SubPage sub={shownSub} reading={reading} actions={subActions(bridge, readUsage)} />;
  };

  const renderKnowledgeMiddle = (pid: string) => {
    if (!isProject || route.section !== 'knowledge') {
      return null;
    }
    const k = route.knowledge;
    if (k.view === 'topicEdit') {
      return (
        <div className="rl-embed">
          <TopicEditor key={`edit:${k.name}`} bridge={bridge} topicName={k.name} />
        </div>
      );
    }
    if (k.view === 'suggestions' || (k.view === 'index' && proposals.length > 0)) {
      return <Suggestions proposals={proposals} onResolve={(id, accept) => void bridge.request('proposals.resolve', { id, accept }).then((answer) => feedback.tell(answer))} />;
    }
    const topicName = k.view === 'topic' ? k.name : topics[0]?.name;
    const topic = topicName ? topics.find((candidate) => candidate.name === topicName) : undefined;
    if (!topic) {
      return <p className="rl-muted rl-mid">{knowledge ? 'No knowledge yet. A topic is what agents are told about a part of the project.' : 'Loading…'}</p>;
    }
    return (
      <div className="rl-embed">
        <TopicEditor
          key={`read:${pid}:${topic.name}`}
          bridge={bridge}
          topicName={topic.name}
          start="read"
          standing={((stands) => (stands.tone === 'work' ? undefined : { word: stands.why ? `${stands.word}: ${stands.why}` : stands.word, tone: stands.tone }))(topicStanding(topic))}
          used={topic.given}
        />
      </div>
    );
  };

  const renderProjectRoute = () => {
    if (!isProject) {
      return null;
    }
    const pid = route.projectId;
    switch (route.section) {
      case 'lead':
        return renderLeadOrAll(pid);
      case 'needs': {
        const visibleActions = projectActions.filter((action) => !keptSentNeeds.includes(sentKeyOf(action)));
        return (
          <div className="sf-col">
            <PageTitle>Needs you</PageTitle>
            <About where={visibleActions.length ? `${visibleActions.length} thing${visibleActions.length === 1 ? '' : 's'} only you can decide` : 'Nothing needs you right now'} />
            <ActionCards
              actions={projectActions}
              projectId={pid}
              openKey={route.drawer?.kind === 'need' ? route.drawer.key : null}
              onOpenKey={(key) => (key ? openDrawer({ kind: 'need', key }) : closeDrawer())}
              sentKeys={keptSentNeeds}
              renderDrawer={false}
            />
            <Hint>Needs you holds only questions, releases, usage limits and failures Relay could not settle. Relay’s own suggestions stay in the conversation.</Hint>
          </div>
        );
      }
      case 'preview':
        return (
          <ProductPage
            bridge={bridge}
            project={projectName ?? 'your project'}
            running={running}
            services={productServices ?? []}
            picked={route.preview}
            onPick={(chosen) => navigateToRoute({ kind: 'project', projectId: pid, section: 'preview', preview: chosen })}
            act={productAct}
          />
        );
      case 'roadmap':
        if (!plan.plan) {
          return <p className="rl-muted rl-mid">Loading…</p>;
        }
        if (!plan.plan.milestones.length) {
          return (
            <div className="rl-canvas-empty">
              <NoRoadmap planning={plan.plan.planning} onPlan={plan.actions.planRoadmap} onChat={showChat} />
            </div>
          );
        }
        return (
          <RoadmapMap
            milestones={plan.plan.milestones}
            entries={entries}
            selected={panelOf?.kind === 'slice' ? { kind: 'slice', specPath: panelOf.specPath } : panelOf?.kind === 'milestone' ? { kind: 'milestone', id: panelOf.id } : undefined}
            onSlice={(specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' })}
            onMilestone={(id) => openDrawer({ kind: 'milestone', id })}
            covered={panelOf ? Math.min(560, width * 0.94) : 0}
            unfolded={unfolded}
            onUnfold={unfold}
          />
        );
      case 'board':
        if (!plan.plan) {
          return <p className="rl-muted rl-mid">Loading…</p>;
        }
        if (!plan.plan.milestones.length) {
          return (
            <div className="rl-canvas-empty">
              <NoRoadmap planning={plan.plan.planning} onPlan={plan.actions.planRoadmap} onChat={showChat} />
            </div>
          );
        }
        return (
          <Board
            milestones={plan.plan.milestones}
            entries={entries}
            selected={panelOf?.kind === 'slice' ? panelOf.specPath : undefined}
            act={{
              build: (specPath) => bridge.host('host.plan.buildWhenReady', { specPath }).then((answer) => (feedback.tell(answer, answer.ok && answer.value.queued ? 'Queued: it starts by itself as soon as it can.' : 'Building.'), moveOutcome(answer, answer.ok && answer.value.queued))),
              stop: (specPath) => bridge.host('host.plan.stop', { specPath }).then((answer) => (feedback.tell(answer, 'Stopped. Its work is kept; building it again carries on from there.'), moveOutcome(answer))),
              retry: (specPath) => bridge.host('host.plan.retry', { specPath }).then((answer) => (feedback.tell(answer, 'Trying again.'), moveOutcome(answer))),
              refuse: (why) => feedback.fail(why),
              open: (specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' }),
            }}
          />
        );
      case 'knowledge':
        return renderKnowledgeMiddle(pid);
      case 'git':
        return (
          <GitSection
            bridge={bridge}
            git={git}
            act={gitAct}
            selected={activeCommit}
            onPick={(hash) => {
              if (activeCommit === hash) {
                if (route.drawer?.kind === 'commit') {
                  closeDrawer();
                } else {
                  navigateToRoute({ kind: 'project', projectId: pid, section: 'git' });
                }
              } else if (route.sha) {
                navigateToRoute({ kind: 'project', projectId: pid, section: 'git', drawer: { kind: 'commit', hash } });
              } else {
                openDrawer({ kind: 'commit', hash });
              }
            }}
            onCommits={setGraph}
          />
        );
      case 'chat':
        return (
          <div className="rl-chat">
            <ChatView key={route.sessionId} bridge={bridge} sessionId={route.sessionId === 'new' ? undefined : route.sessionId} inside={inside} projectId={pid} />
          </div>
        );
      case 'job':
        return (
          <div className="rl-embed">
            <RunView key={route.runId} bridge={bridge} runId={route.runId} />
          </div>
        );
      case 'settings':
        return (
          <ProjectSettingsSection
            bridge={bridge}
            setup={setup.setup}
            core={plan.plan?.core}
            projectId={pid}
            activeTab={route.tab}
            onTabChange={(nextTab) => navigateToRoute({ kind: 'project', projectId: pid, section: 'settings', tab: nextTab })}
            onSetupFix={setup.fix}
            onSetupHide={setup.hide}
            onRemove={() => openRemoving(pid)}
          />
        );
      case 'terminal':
        return <HostTerminalPage />;
    }
  };

  // Drawer body for URL-driven ?slice=..., ?milestone=..., ?need=..., ?commit=... (and legacy /git/:sha) SlideOver drawers
  const drawerBody = ((): ReactNode => {
    const drawer = effectivePanel;
    if (!drawer) {
      return null;
    }
    if (drawer.kind === 'commit') {
      return (
        <>
          <PageTitle>Commit</PageTitle>
          <CommitSide bridge={bridge} hash={drawer.hash} owner={commitOwner(drawer.hash)} />
        </>
      );
    }
    if (drawer.kind === 'slice') {
      return drawerEntry ? (
        <SlicePage
          bridge={bridge}
          entry={drawerEntry}
          tab={drawer.tab}
          coreProject={plan.plan?.core?.on}
          onTab={(tab) => navigateToRoute(withDrawer(route, { kind: 'slice', specPath: drawer.specPath, tab }))}
          act={sliceAct}
          history={drawerHistory}
          entries={entries}
          onSlice={(specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' })}
        />
      ) : (
        <p className="rl-muted rl-mid">This slice is no longer in the plan.</p>
      );
    }
    if (drawer.kind === 'milestone') {
      const milestone = plan.plan?.milestones.find((candidate) => candidate.id === drawer.id);
      return milestone ? (
        <MilestonePage
          milestone={milestone}
          entries={entries.filter((entry) => entry.milestone.id === milestone.id)}
          actions={planActions}
          more={roadmap}
          onSlice={(specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' })}
        />
      ) : (
        <p className="rl-muted rl-mid">This milestone is no longer in the plan.</p>
      );
    }
    const needRow = others.find((candidate) => candidate.key === drawer.key);
    return needRow ? <NeedPage bridge={bridge} row={needRow} /> : <p className="rl-muted rl-mid">This item no longer needs your attention.</p>;
  })();

  // "Earlier chats" is a panel over the Lead page (or ?earlier=1 anywhere); a URL drawer takes its place
  const earlierOpen = route.drawer?.kind === 'earlier' || (earlier && isProject && route.section === 'lead' && !inAllMode && !panelOf);
  const removingId = route.drawer?.kind === 'remove' ? (route.drawer.projectId ?? activeProjectId ?? null) : removing;
  const addOpen = addModalOpen || route.drawer?.kind === 'add';
  const closeEarlier = () => {
    setEarlier(false);
    if (route.drawer?.kind === 'earlier') {
      closeDrawer();
    }
  };
  const closeRemoving = () => {
    setRemoving(null);
    if (route.drawer?.kind === 'remove') {
      closeDrawer();
    }
  };
  const closeAdd = () => {
    setAddModalOpen(false);
    if (route.drawer?.kind === 'add') {
      closeDrawer();
    }
  };
  const fills =
    (canvased && !showAdding) ||
    (hasList && !narrow) ||
    (isProject && route.section === 'chat') ||
    (isProject && route.section === 'terminal') ||
    (route.kind === 'agents' && route.agents.view === 'map');
  const centreClass = `rl-centre${fills ? ' rl-centre-fill' : ''}${showAdding ? ' add-centre' : ''}`;
  const said = feedback.said ?? plan.said ?? setup.said;
  const toast = <Toast said={said} others={[feedback.said, plan.said, setup.said]} onClose={feedback.clear} />;
  const setFull = (full: boolean) => void bridge.host('host.window.full', { full }).then((answer) => feedback.tell(answer));

  const commands = useMemo(
    () =>
      commandsOf({
        entries: inAllMode ? [] : entries,
        chats: inAllMode ? [] : chats,
        projectId: activeProjectId,
        go: navigateToRoute,
        full: narrow ? () => setFull(true) : () => setFull(false),
        narrow,
        inApp: isInApp,
        sections: inAllMode ? EVERY_PROJECT : undefined,
      }),
    [inAllMode, entries, chats, activeProjectId, navigateToRoute, narrow, isInApp],
  );

  // Top project rail buttons (Lead, App Preview, Roadmap, Board, Knowledge, Git, Project Settings — or Home in /all)
  const topRailButtons = inAllMode ? (
    <RailButton
      key="slices"
      sectionId="slices"
      icon="home"
      label={HOME_ACROSS}
      current={route.kind === 'all'}
      count={counts.slices}
      onClick={() => navigateToSection('slices')}
    />
  ) : (
    <>
      {PROJECT_SECTIONS.map(([id, label]) => (
        <RailButton
          key={id}
          sectionId={id}
          icon={id}
          label={label}
          current={isProject && (activeSection === id || (id === 'slices' && activeSection === 'needs'))}
          count={counts[id]}
          onClick={() => navigateToSection(id)}
        />
      ))}
    </>
  );

  // Bottom global rail buttons (Agents, Subscriptions, optional Terminal, Settings)
  const bottomRailButtons = (
    <>
      <RailButton
        sectionId="agents"
        icon="agents"
        label="Agents"
        current={route.kind === 'agents'}
        onClick={() => navigateToSection('agents')}
      />
      <RailButton
        sectionId="usage"
        icon="usage"
        label="Subscriptions"
        current={route.kind === 'subscriptions'}
        counted={subs}
        onClick={() => navigateToSection('usage')}
      />
      {caps.hasHostTerminal && activeProjectId ? (
        <RailButton
          sectionId="terminal"
          icon="terminal"
          label="Terminal"
          current={isProject && route.section === 'terminal'}
          onClick={() => navigateToSection('terminal')}
        />
      ) : null}
      <RailButton
        sectionId="settings"
        icon="settings"
        label="Settings"
        current={route.kind === 'globalSettings'}
        count={counts.settings}
        onClick={() => navigateToSection('settings')}
      />
    </>
  );

  const bar = <CommandBar open={commanding} onClose={() => setCommanding(false)} commands={commands} />;
  const noticeChat = notice?.sessionId ? chats.find((row) => row.id === notice.sessionId) : undefined;
  const fileDrawer = route.drawer?.kind === 'file' ? route.drawer : undefined;
  const fileCtx = fileDrawer ? fileContext[fileDrawer.path] : undefined;

  const overlays = (
    <>
      {notice ? (
        <div className="k-fnote" role="status">
          <span className="k-fnote-dot" aria-hidden="true" />
          <span>
            <b>
              {noticeChat?.agent ?? 'An agent'} showed you {notice.path.split(/[\\/]/).pop()}
            </b>
            {noticeChat ? <small>in “{noticeChat.title}”</small> : null}
          </span>
          <a
            href="#"
            onClick={(event) => {
              event.preventDefault();
              openFileDrawer(notice.path, { sessionId: notice.sessionId });
              setNotice(null);
              if (notice.sessionId) {
                setShownIn((was) => Object.fromEntries(Object.entries(was).filter(([id]) => id !== notice.sessionId)));
              }
            }}
          >
            Open
          </a>
          <button type="button" className="k-fnote-x" aria-label="Dismiss" onClick={() => setNotice(null)}>
            ✕
          </button>
        </div>
      ) : null}
      {fileDrawer ? (
        <FileModal
          key={`${fileDrawer.path}:${fileCtx?.at ?? 0}`}
          bridge={bridge}
          path={fileDrawer.path}
          cwd={fileCtx?.cwd}
          line={fileDrawer.line}
          sessionId={fileCtx?.sessionId}
          at={fileDrawer.tab}
          onTab={(nextTab) =>
            navigateToRoute(withDrawer(navRef.current.route, { kind: 'file', path: fileDrawer.path, line: fileDrawer.line, tab: nextTab }))
          }
          entries={entries}
          onSlice={(specPath) => openDrawer({ kind: 'slice', specPath, tab: 'steps' })}
          onClose={closeDrawer}
          onFile={(path, from) => openFileDrawer(path, from)}
        />
      ) : null}
      {addOpen ? (
        <Suspense fallback={null}>
          <AddProjectModal
            onClose={closeAdd}
            onSelectFolder={(fullPath) => {
              closeAdd();
              projectsApi()?.addFolder?.(fullPath);
            }}
            onCloned={(url) => {
              closeAdd();
              if (url.startsWith('/p/')) {
                switchTo(decodeURIComponent(url.slice(3)));
              } else {
                window.location.assign(url);
              }
            }}
          />
        </Suspense>
      ) : null}
    </>
  );

  const back = (label: string) => <IconButton icon="arrow-left" label={label} onClick={goBackFromPage} />;
  const openFileInside = (path: string, from?: { cwd?: string; line?: number; sessionId?: string }) => openFileDrawer(path, from);

  const centre = (
    <InsideRelay.Provider
      value={{
        actions: actionsSlot,
        title: titleSlot,
        openAgent: (name) => navigateToRoute({ kind: 'agents', agents: name ? { view: 'edit', name } : { view: 'new' } }),
        openFile: openFileInside,
        openChat: showChat,
      }}
    >
      <header className="k-pagebar">
        {isOver ? back('Back') : narrow && hasList && inListDetail ? back('Back to the list') : null}
        {narrow && isProject && (route.section === 'board' || route.section === 'roadmap') ? (
          <SegControl<'board' | 'roadmap'>
            label="Plan view"
            value={route.section}
            options={[
              { value: 'board', label: 'Board' },
              { value: 'roadmap', label: 'Roadmap' },
            ]}
            onChange={(next) => navigateToRoute({ kind: 'project', projectId: route.projectId, section: next })}
          />
        ) : null}
        <div className="k-pagebar-title" ref={setTitleSlot} />
        <div className="k-pagebar-do" ref={setActionsSlot} />
      </header>
      <Suspense fallback={<p className="rl-muted rl-mid">Loading…</p>}>
        <Routes>
          <Route
            path="/all/*"
            element={
              <AllHome
                rows={projects?.projects ?? []}
                feedback={feedback}
                onOpen={(id, at) => switchTo(id, at)}
                onAdd={() => projectsApi()?.add()}
                needKey={route.kind === 'all' && route.drawer?.kind === 'need' ? route.drawer.key : null}
                onNeedKey={(key, opts) =>
                  key
                    ? openDrawer({ kind: 'need', key })
                    : navigateToRoute(withoutDrawer(navRef.current.route), opts?.replace ? { fallback: true } : undefined)
                }
                onInvalidNeed={projects ? () => navigateToRoute(withoutDrawer(navRef.current.route), { fallback: true }) : undefined}
              />
            }
          />
          <Route path="/agents/*" element={renderAgentMiddle()} />
          <Route path="/subscriptions/*" element={renderSubMiddle()} />
          <Route
            path="/settings/*"
            element={
              <GlobalSettingsSection
                bridge={bridge}
                health={health.report}
                activeTab={route.kind === 'globalSettings' ? route.tab : 'general'}
                onTabChange={(nextTab) => navigateToRoute({ kind: 'globalSettings', tab: nextTab })}
                onCopyHealth={health.copy}
                onClearHealth={health.clear}
              />
            }
          />
          <Route path="/p/:projectId/*" element={renderProjectRoute()} />
          <Route path="*" element={null} />
        </Routes>
      </Suspense>
      {earlierOpen ? (
        <SlideOver key="earlier" label="Earlier chats" onClose={closeEarlier}>
          {(slots) => (
            <InsideRelay.Provider
              value={{
                actions: slots.actions,
                title: slots.title,
                openAgent: (name) => navigateToRoute({ kind: 'agents', agents: name ? { view: 'edit', name } : { view: 'new' } }),
                openFile: openFileInside,
                openChat: showChat,
              }}
            >
              <PageTitle>Earlier chats</PageTitle>
              <EarlierChats rows={chats} onPick={(id) => (closeEarlier(), showChat(id))} old={old.length} onDeleteOld={deleteOld} />
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
      {removingId ? (
        <RemoveDrawer
          key={removingId}
          bridge={removingId === activeProjectId ? bridge : (bridgeTo(removingId) ?? bridge)}
          name={projects?.projects.find((row) => row.id === removingId)?.name ?? projectName ?? 'this project'}
          onClose={closeRemoving}
          onDone={(text) => (closeRemoving(), feedback.done(text))}
        />
      ) : null}
      {matchedNeedQuestion && matchedNeedAction ? (
        <QuestionDrawer
          key={matchedNeedAction.key}
          question={matchedNeedQuestion}
          projectId={activeProjectId}
          onClose={closeDrawer}
          onSent={() => {
            const sk = sentKeyOf(matchedNeedAction);
            setSentNeeds((was) => [...was.filter((k) => currentSentKeys.includes(k)), sk]);
            navigateToRoute(withoutDrawer(navRef.current.route), { fallback: true });
          }}
        />
      ) : null}
      {effectivePanel ? (
        <SlideOver
          key={effectivePanel.kind === 'slice' ? effectivePanel.specPath : effectivePanel.kind === 'milestone' ? effectivePanel.id : effectivePanel.kind === 'commit' ? effectivePanel.hash : effectivePanel.key}
          label={DETAIL_LABEL[effectivePanel.kind]}
          auto={effectivePanel.kind === 'commit'}
          footActions={narrow}
          onClose={panelOf ? closeDrawer : () => (isProject && route.section === 'git' ? navigateToRoute({ kind: 'project', projectId: route.projectId, section: 'git' }) : closeDrawer())}
        >
          {(slots) => (
            <InsideRelay.Provider
              value={{
                actions: narrow ? slots.foot : slots.actions,
                title: slots.title,
                openAgent: (name) => navigateToRoute({ kind: 'agents', agents: name ? { view: 'edit', name } : { view: 'new' } }),
                openFile: openFileInside,
                openChat: showChat,
              }}
            >
              <Suspense fallback={<p className="rl-muted rl-mid">Loading…</p>}>{drawerBody}</Suspense>
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
    </InsideRelay.Provider>
  );

  const switcherProjects = projects
    ? { ...projects, shown: inAllMode ? 'all' : (activeProjectId ?? projects.shown) }
    : undefined;

  const activeBuildsCount = inAllMode
    ? (projects?.projects ?? []).reduce((sum, row) => sum + (row.working ?? 0), 0)
    : entries.filter((entry) => entry.group === 'active').length + chatsAtWork(dashboard).length;
  const headerNeedsCount = counts.slices ?? 0;
  const runningState = running.now.state;
  const runningTone = runningState === 'running' ? 'done' : runningState === 'starting' || runningState === 'stopping' ? 'work' : runningState === 'failed' ? 'bad' : 'quiet';
  const runningWord = runningState === 'running' ? 'Running' : runningState === 'starting' ? 'Starting' : runningState === 'stopping' ? 'Stopping' : runningState === 'failed' ? 'Could not start' : 'Not running';

  const crumbText =
    route.kind === 'all' || route.kind === 'root'
      ? HOME_ACROSS
      : route.kind === 'agents'
        ? 'Agents · every project'
        : route.kind === 'subscriptions'
          ? 'Subscriptions · every project'
          : route.kind === 'globalSettings'
            ? 'Settings · every project'
            : route.section === 'needs'
              ? 'Needs you'
              : route.section === 'preview'
                ? 'App Preview'
                : route.section === 'roadmap'
                  ? 'Roadmap'
                  : route.section === 'board'
                    ? 'Board'
                    : route.section === 'knowledge'
                      ? 'Knowledge'
                      : route.section === 'git'
                        ? 'Git'
                        : route.section === 'settings'
                          ? 'Project Settings'
                          : route.section === 'terminal'
                            ? 'Terminal'
                            : 'Lead';

  const mobileSheets = (
    <>
      {mobileSheet === 'switch' ? (
        <SlideOver key="sheet-switch" label="Switch project" auto sheet onClose={() => setMobileSheet(null)}>
          {(slots) => (
            <InsideRelay.Provider value={{ actions: slots.actions, title: slots.title, openAgent: () => undefined, openFile: openFileInside, openChat: showChat }}>
              <PageTitle>Switch project</PageTitle>
              <div className="sf-sheet-rows">
                {(projects?.projects ?? []).map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    className="sf-sheet-row"
                    aria-current={!inAllMode && activeProjectId === row.id ? 'true' : undefined}
                    onClick={() => (setMobileSheet(null), switchTo(row.id))}
                  >
                    <ProjectMark project={{ id: row.id, name: row.name, root: row.root }} size="lg" />
                    <span className="sf-sheet-t">
                      <b>{row.name}</b>
                      <span>
                        {row.problem
                          ? row.problem
                          : !row.up
                            ? row.startingPhase || 'Starting…'
                            : [row.working ? `${row.working} being built` : '', row.needs ? `${row.needs} need you` : ''].filter(Boolean).join(' · ') || 'All quiet'}
                      </span>
                    </span>
                    {row.needs ? <span className="k-chip k-chip-needs">{row.needs}</span> : null}
                  </button>
                ))}
                <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), switchTo('all'))}>
                  <span className="sf-sheet-ic" aria-hidden="true">
                    <svg viewBox="0 0 24 24">{ICONS.home}</svg>
                  </span>
                  <span className="sf-sheet-t">
                    <b>All Projects</b>
                    <span>Home</span>
                  </span>
                </button>
                <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), projectsApi()?.add())}>
                  <span className="sf-sheet-ic" aria-hidden="true">
                    <svg viewBox="0 0 24 24">{ICONS.plus}</svg>
                  </span>
                  <span className="sf-sheet-t">
                    <b>Add project…</b>
                  </span>
                </button>
              </div>
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
      {mobileSheet === 'more' ? (
        <SlideOver key="sheet-more" label="More" auto sheet onClose={() => setMobileSheet(null)}>
          {(slots) => (
            <InsideRelay.Provider value={{ actions: slots.actions, title: slots.title, openAgent: () => undefined, openFile: openFileInside, openChat: showChat }}>
              <PageTitle>More</PageTitle>
              <div className="sf-sheet-sec">
                <button type="button" className="sf-sheet-row sf-sheet-proj" onClick={() => setMobileSheet('switch')}>
                  {currentProjectRow ? (
                    <ProjectMark project={{ id: currentProjectRow.id, name: currentProjectRow.name, root: currentProjectRow.root }} size="lg" />
                  ) : (
                    <span className="k-pmark k-pmark-all" aria-hidden="true">ALL</span>
                  )}
                  <span className="sf-sheet-t">
                    <b>{currentProjectRow?.name ?? 'All Projects'}</b>
                    <span>Switch project</span>
                  </span>
                  <span className="sf-sheet-chev" aria-hidden="true">
                    <svg viewBox="0 0 24 24">{ICONS.chev}</svg>
                  </span>
                </button>
                {activeProjectId ? (
                  <>
                    <div className="k-label"><span>This project</span></div>
                    <div className="sf-tiles">
                      <button type="button" className="sf-tile" onClick={() => (setMobileSheet(null), navigateToSection('product'))}>
                        <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.product}</svg>
                        <span>App Preview</span>
                      </button>
                      <button type="button" className="sf-tile" onClick={() => (setMobileSheet(null), navigateToSection('knowledge'))}>
                        <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.knowledge}</svg>
                        <span>Knowledge</span>
                      </button>
                      <button type="button" className="sf-tile" onClick={() => (setMobileSheet(null), navigateToSection('git'))}>
                        <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.git}</svg>
                        <span>Git</span>
                      </button>
                      <button type="button" className="sf-tile" onClick={() => (setMobileSheet(null), navigateToSection('projectSettings'))}>
                        <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.projectSettings}</svg>
                        <span>Project Settings</span>
                      </button>
                    </div>
                  </>
                ) : null}
                <div className="k-label"><span>Relay</span></div>
                <div className="sf-sheet-rows">
                  <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), navigateToSection('agents'))}>
                    <span className="sf-sheet-ic" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.agents}</svg></span>
                    <span className="sf-sheet-t"><b>Agents</b></span>
                    <span className="sf-sheet-chev" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.chev}</svg></span>
                  </button>
                  <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), navigateToSection('usage'))}>
                    <span className="sf-sheet-ic" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.usage}</svg></span>
                    <span className="sf-sheet-t"><b>Subscriptions</b></span>
                    <span className="sf-sheet-chev" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.chev}</svg></span>
                  </button>
                  {caps.hasHostTerminal && activeProjectId ? (
                    <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), navigateToSection('terminal'))}>
                      <span className="sf-sheet-ic" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.terminal}</svg></span>
                      <span className="sf-sheet-t"><b>Terminal</b></span>
                      <span className="sf-sheet-chev" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.chev}</svg></span>
                    </button>
                  ) : null}
                  <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), navigateToSection('settings'))}>
                    <span className="sf-sheet-ic" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.settings}</svg></span>
                    <span className="sf-sheet-t"><b>Settings</b></span>
                    <span className="sf-sheet-chev" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.chev}</svg></span>
                  </button>
                  <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), switchTo('all'))}>
                    <span className="sf-sheet-ic" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.home}</svg></span>
                    <span className="sf-sheet-t"><b>All Projects</b></span>
                    <span className="sf-sheet-chev" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS.chev}</svg></span>
                  </button>
                  {!isInApp ? (
                    <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), setFull(true))}>
                      <span className="sf-sheet-t"><b>Open full view</b></span>
                    </button>
                  ) : null}
                </div>
              </div>
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
    </>
  );

  if (narrow) {
    const showCentre = !hasList || inListDetail;
    const firstProjectId = projects?.projects[0]?.id;
    const targetProjectId = activeProjectId ?? firstProjectId;
    const moreActive =
      mobileSheet === 'more' ||
      (!mobileSheet &&
        ['product', 'knowledge', 'git', 'projectSettings', 'agents', 'usage', 'settings', 'terminal'].includes(activeSection) &&
        route.kind !== 'all');
    const leadActive = !mobileSheet && ((isProject && route.section === 'lead') || route.kind === 'all');
    const needsActive = !mobileSheet && isProject && route.section === 'needs';
    const planActive = !mobileSheet && isProject && (route.section === 'board' || route.section === 'roadmap');
    return (
      <div className={`rl rl-narrow sf-app sf-mobile${keyboardOpen ? ' sf-kb' : ''}`}>
        <ShellEscGuard commanding={commanding} mobileSheet={mobileSheet} onCloseCommanding={() => setCommanding(false)} onCloseSheet={() => setMobileSheet(null)} />
        <header className="sf-head">
          <div className="sf-hd-l">
            {switcherProjects?.projects.length ? (
              <ProjectSwitch
                now={switcherProjects}
                onSwitch={(to) => switchTo(to)}
                onAdd={() => projectsApi()?.add()}
                onRemove={openRemoving}
                onAddAgain={(root) => projectsApi()?.addAgain?.(root)}
                onOpenSheet={() => setMobileSheet((s) => (s === 'switch' ? null : 'switch'))}
              />
            ) : (
              <button type="button" className="k-pswitch-btn sf-proj" onClick={() => setMobileSheet((s) => (s === 'switch' ? null : 'switch'))}>
                <span className="k-pmark k-pmark-sm" aria-hidden="true">
                  {initialsOf(projectName ?? 'Relay')}
                </span>
                <b>{projectName ?? 'Relay'}</b>
              </button>
            )}
          </div>
          <div className="sf-hd-r">
            {targetProjectId ? (
              <button
                type="button"
                className="sf-hd-ic"
                aria-label="App Preview"
                title={`App Preview · ${runningWord}`}
                onClick={() => navigateToRoute({ kind: 'project', projectId: targetProjectId, section: 'preview', preview: { page: 'overview' } })}
              >
                <span className={`sf-live sf-live-${runningTone}`} aria-hidden="true" />
              </button>
            ) : null}
            <button type="button" className="sf-hd-ic" aria-label="Search" title="Jump to a slice, page or chat (⌘K)" onClick={() => setCommanding(true)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.search}</svg>
            </button>
          </div>
        </header>
        <main className={`sf-canvas ${centreClass}${!stripOpen && isProject && route.section === 'lead' ? ' sf-strip-hidden' : ''}`}>
          {showCentre ? (
            <>
              {centre}
              {sideColumn && !fills ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
            </>
          ) : (
            <section className="sf-mobile-list" aria-label={activeSection}>
              {list}
            </section>
          )}
        </main>
        {toast}
        {!keyboardOpen ? (
          <nav className="sf-dock" aria-label="Relay mobile navigation">
            <button
              type="button"
              className="sf-dk"
              aria-current={leadActive ? 'page' : undefined}
              onClick={() => {
                setMobileSheet(null);
                if (inAllMode && firstProjectId) {
                  switchTo(firstProjectId);
                } else if (activeProjectId) {
                  navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'lead' });
                } else {
                  navigateToRoute({ kind: 'all' });
                }
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.slices}</svg>
              <span>Lead</span>
            </button>
            <button
              type="button"
              className="sf-dk"
              aria-current={needsActive ? 'page' : undefined}
              onClick={() => {
                setMobileSheet(null);
                if (targetProjectId) {
                  navigateToRoute({ kind: 'project', projectId: targetProjectId, section: 'needs' });
                } else {
                  navigateToRoute({ kind: 'all' });
                }
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.needs}</svg>
              <span>Needs</span>
              {headerNeedsCount ? <span className="sf-bdg">{headerNeedsCount}</span> : null}
            </button>
            <button
              type="button"
              className="sf-dk"
              aria-current={planActive ? 'page' : undefined}
              onClick={() => {
                setMobileSheet(null);
                if (!targetProjectId) {
                  navigateToRoute({ kind: 'all' });
                  return;
                }
                const nextPlan = isProject && route.section === 'board' ? 'roadmap' : isProject && route.section === 'roadmap' ? 'board' : lastPlanSection;
                navigateToRoute({ kind: 'project', projectId: targetProjectId, section: nextPlan });
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.board}</svg>
              <span>Plan</span>
            </button>
            <button
              type="button"
              className="sf-dk"
              aria-current={moreActive ? 'page' : undefined}
              aria-expanded={mobileSheet === 'more'}
              onClick={() => setMobileSheet((s) => (s === 'more' ? null : 'more'))}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.dots}</svg>
              <span>More</span>
            </button>
          </nav>
        ) : null}
        {mobileSheets}
        {bar}
        {overlays}
      </div>
    );
  }

  return (
    <div className={`rl sf-app${railWide ? ' sf-wide' : ''}`}>
      <ShellEscGuard commanding={commanding} mobileSheet={mobileSheet} onCloseCommanding={() => setCommanding(false)} onCloseSheet={() => setMobileSheet(null)} />
      <nav className="sf-rail rl-rail" aria-label="Relay sections">
        <div className="sf-logo">
          <span className="sf-logo-m" aria-hidden="true">R</span>
          <span className="sf-rl">Relay</span>
        </div>
        <div className="rl-rail-group" data-rail-group="project">
          {topRailButtons}
        </div>
        <span className="k-grow" />
        <hr className="rl-rail-sep" aria-hidden="true" />
        {caps.hasServerStatus && railWide ? <PreviewSwitcher projectsVersion={projects?.projects.length ?? 0} /> : null}
        <div className="rl-rail-group" data-rail-group="global">
          {bottomRailButtons}
        </div>
        <button
          type="button"
          className="rl-rb sf-rail-toggle"
          aria-expanded={railWide}
          aria-label={railWide ? 'Collapse the menu' : 'Show names'}
          title={railWide ? 'Collapse the menu' : 'Show names'}
          onClick={toggleRailWide}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {ICONS.collapse}
          </svg>
          <span className="rl-rb-l">{railWide ? 'Collapse' : 'Show names'}</span>
        </button>
        {railWide && update?.waiting ? (
          <span className="rl-ver rl-update-wait" role="status">
            {update.waiting}
            {updateApi()?.now ? (
              <>
                {' · '}
                <button type="button" className="rl-update" title="Quit now and update: agents stop where they are and carry on after the restart." onClick={() => updateApi()?.now?.()}>
                  Update now
                </button>
              </>
            ) : null}
          </span>
        ) : railWide && update ? (
          <button type="button" className="rl-ver rl-update" title={`Relay ${update.version} is ready. Relay waits for its agents to finish the step they are on, restarts, and they carry on.`} onClick={() => updateApi()?.install()}>
            Update to {update.version}
          </button>
        ) : railWide && version ? (
          <span className="rl-ver" title={`Relay ${version}`}>
            {isInApp ? `Relay ${version}` : `v${version}`}
          </span>
        ) : null}
      </nav>
      <header className="sf-head">
        <div className="sf-hd-l">
          {switcherProjects?.projects.length ? (
            <ProjectSwitch now={switcherProjects} onSwitch={(to) => switchTo(to)} onAdd={() => projectsApi()?.add()} onRemove={openRemoving} onAddAgain={(root) => projectsApi()?.addAgain?.(root)} />
          ) : (
            <span className="k-pswitch-btn sf-proj" title={projectRoot ?? projectName ?? 'Relay'}>
              <span className="k-pmark k-pmark-sm" aria-hidden="true">
                {initialsOf(projectName ?? 'Relay')}
              </span>
              <b>{projectName ?? 'Relay'}</b>
            </span>
          )}
          <span className="sf-crumb">/ {crumbText}</span>
        </div>
        <button type="button" className="sf-cmdk-trig" onClick={() => setCommanding(true)} aria-label="Jump to a slice, page or chat">
          <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.search}</svg>
          <span>Jump to a slice, page or chat…</span>
          <kbd>⌘K</kbd>
        </button>
        <div className="sf-hd-r">
          {activeProjectId ? (
            <button type="button" className="sf-hd-ind" onClick={() => navigateToSection('product')} title={`App Preview · ${runningWord}`}>
              <span className={`sf-live sf-live-${runningTone}`} aria-hidden="true" />
              <span>Preview</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`sf-hd-ind${headerNeedsCount > 0 ? ' sf-hd-needs' : ''}`}
            onClick={() => (activeProjectId ? navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'needs' }) : navigateToRoute({ kind: 'all' }))}
            title={`${headerNeedsCount} need you`}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.needs}</svg>
            <span>{headerNeedsCount}</span>
          </button>
          <button
            type="button"
            className={`sf-hd-ind${activeBuildsCount > 0 ? ' sf-hd-work' : ''}`}
            onClick={() => (activeProjectId ? navigateToSection('board') : navigateToRoute({ kind: 'all' }))}
            title={`${activeBuildsCount} being built`}
          >
            {activeBuildsCount > 0 ? <Spinner /> : <span className="sf-dot-idle" aria-hidden="true" />}
            <span>{activeBuildsCount}</span>
          </button>
          {isProject && route.section === 'lead' ? (
            <button
              type="button"
              className="sf-hd-ic"
              aria-pressed={stripOpen}
              aria-label={stripOpen ? 'Hide the context strip' : 'Show the context strip'}
              title={stripOpen ? 'Hide the context strip' : 'Show the context strip'}
              onClick={toggleStrip}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.collapse}</svg>
            </button>
          ) : null}
        </div>
      </header>
      <main className={`sf-canvas ${centreClass}${!stripOpen && isProject && route.section === 'lead' ? ' sf-strip-hidden' : ''}`}>
        {hasList ? (
          <div className="sf-split">
            <nav className="sf-split-list" aria-label={activeSection}>
              {list}
            </nav>
            <div className="sf-split-main">
              {centre}
              {sideColumn ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
            </div>
          </div>
        ) : (
          <>
            {centre}
            {sideColumn && !fills ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
          </>
        )}
      </main>
      {toast}
      {bar}
      {overlays}
    </div>
  );
}

function ProjectStoreBackupRestore({ projectId, onDone }: { projectId: string; onDone(message: string, bad?: boolean): void }) {
  const [backups, setBackups] = useState<{ id: string; fromVersion: number; toVersion: number; at: number }[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void fetch(`/api/projects/backups?projectId=${encodeURIComponent(projectId)}`, { cache: 'no-store' })
      .then((res) => (res.ok ? (res.json() as Promise<{ ok?: boolean; backups?: { id: string; fromVersion: number; toVersion: number; at: number }[] }>) : null))
      .then((data) => {
        if (active && data?.ok && Array.isArray(data.backups)) {
          setBackups(data.backups);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [projectId]);

  const latest = backups[0];
  if (!latest) {
    return null;
  }

  const restore = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/projects/restore-backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ projectId, backupId: latest.id }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok || !body.ok) {
        onDone(body.message || body.error || 'Could not restore database backup.', true);
      } else {
        setConfirming(false);
        onDone(body.message || 'Database backup restored. Restarting project…');
      }
    } catch (err) {
      onDone(err instanceof Error ? err.message : 'Could not reach server.', true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="k-line">
      {confirming ? (
        <>
          <Button variant="danger" disabled={busy} onClick={() => void restore()}>
            {busy ? 'Restoring…' : `Confirm restore (v${latest.fromVersion})`}
          </Button>
          <Button variant="quiet" disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </>
      ) : (
        <Button variant="primary" disabled={busy} onClick={() => setConfirming(true)}>
          {`Restore pre-migration backup (v${latest.fromVersion})`}
        </Button>
      )}
    </div>
  );
}

/**
 * Registers capture-phase Esc ordering (`⌘K -> sheet -> file viewer -> drawer`) once before any overlay children so
 * `CommandBar` and mobile bottom sheets always handle Esc ahead of `FileModal` and `SlideOver`.
 */
function ShellEscGuard({ commanding, mobileSheet, onCloseCommanding, onCloseSheet }: { commanding: boolean; mobileSheet: 'more' | 'switch' | null; onCloseCommanding(): void; onCloseSheet(): void }) {
  const state = useRef({ commanding, mobileSheet, onCloseCommanding, onCloseSheet });
  state.current = { commanding, mobileSheet, onCloseCommanding, onCloseSheet };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      const cur = state.current;
      if (cur.commanding) {
        event.preventDefault();
        event.stopPropagation();
        cur.onCloseCommanding();
        return;
      }
      if (cur.mobileSheet && !document.querySelector('.k-dialog')) {
        event.preventDefault();
        event.stopPropagation();
        cur.onCloseSheet();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return null;
}

function NoRoadmap({ planning, onPlan, onChat }: { planning: string | null; onPlan(): void; onChat(sessionId: string): void }) {
  return (
    <div className="k-box">
      <b>This project has no roadmap yet.</b>
      <span className="rl-muted">Lead asks what you want it to do next, then writes the milestones and their slices.</span>
      <div className="k-line">
        {planning ? (
          <Button onClick={() => onChat(planning)}>Being planned: open the chat</Button>
        ) : (
          <Button variant="primary" onClick={onPlan}>
            Plan a roadmap with Lead
          </Button>
        )}
      </div>
    </div>
  );
}

/** How long a toast stays: long enough to read it, longer for a problem. */
export const toastMs = (said: { text: string; bad: boolean }) => Math.min(20_000, (said.bad ? 9000 : 5000) + said.text.length * 40);

/**
 * How the last thing the owner did went, in the corner: what happened in bold, a tick or a warning beside it.
 * It goes by itself once there has been time to read it (a problem stays longer), waits while the pointer is on
 * it, and can be closed at once.
 */
function Toast({ said: first, others, onClose }: { said: { text: string; bad: boolean } | undefined; /** Everything that is being said, in order: one already let go gives way to the next. */ others?: ({ text: string; bad: boolean } | undefined)[]; onClose(): void }) {
  // (those that went by themselves: the same words said again later are a new toast. What it was said about is
  // cleared too, so whatever is said next, from anywhere, is the one shown)
  const [gone] = useState(() => new WeakSet<object>());
  const [, redraw] = useState(0);
  const said = [first, ...(others ?? [])].find((candidate) => candidate && !gone.has(candidate));
  const [held, setHeld] = useState(false);
  const close = (which: object) => {
    gone.add(which);
    onClose();
    redraw((count) => count + 1);
  };
  useEffect(() => {
    if (!said || held || gone.has(said)) {
      return;
    }
    const timer = setTimeout(() => close(said), toastMs(said));
    return () => clearTimeout(timer);
  }, [said, held]);
  if (!said || gone.has(said)) {
    return null;
  }
  return (
    <div className={`rl-toast ${said.bad ? 'rl-toast-bad' : 'rl-toast-ok'}`} role={said.bad ? 'alert' : 'status'} onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
      <span className={`codicon codicon-${said.bad ? 'warning' : 'pass-filled'} rl-toast-icon`} aria-hidden="true" />
      <b className="rl-toast-text">{said.text}</b>
      <IconButton icon="close" label="Close" onClick={() => close(said)} />
    </div>
  );
}

/** How a move on the Board went: done (the card waits for Relay to move it), queued (it goes back, queued), or refused. */
export function moveOutcome(answer: { ok: boolean; value?: unknown }, queued = false): BoardOutcome {
  const problem = answer.ok && answer.value && typeof answer.value === 'object' ? (answer.value as { problem?: unknown }).problem : undefined;
  return !answer.ok || problem ? 'refused' : queued ? 'queued' : 'moved';
}

/** What the command bar offers: the slices and earlier chats to open, then where to go. */
export function commandsOf(input: {
  entries: SliceEntry[];
  chats: { id: string; title: string }[];
  projectId?: string;
  go(route: RelayRoute): void;
  full(): void;
  narrow: boolean;
  /** Running in the standalone Relay app: hide VS Code collapse/full-view command. */
  inApp?: boolean;
  /** Only these sections (every project together: not one project's). */
  sections?: Section[];
}): Command[] {
  const pid = input.projectId ?? 'default';
  const inAll = Boolean(input.sections);
  const sectionList = SECTIONS.filter(([id]) => !input.sections || input.sections.includes(id));
  return [
    ...input.entries
      .filter((entry) => entry.group === 'needs' || entry.group === 'active' || entry.group === 'next')
      .map((entry) => ({
        label: `Slice ${tagOf(entry.milestone)} · ${entry.n}: ${entry.slice.title}`,
        hint: entry.slice.line ?? '',
        icon: 'package',
        run: () =>
          input.go({
            kind: 'project',
            projectId: pid,
            section: 'lead',
            drawer: { kind: 'slice', specPath: entry.slice.specPath, tab: 'overview' },
          }),
      })),
    ...input.chats.slice(0, 20).map((chat) => ({
      label: `Chat: ${chat.title}`,
      hint: 'Open',
      icon: 'comment',
      run: () => input.go({ kind: 'project', projectId: pid, section: 'chat', sessionId: chat.id }),
    })),
    ...sectionList.map(([id, label]) => ({
      label: inAll && id === 'slices' ? HOME_ACROSS : label,
      hint: 'Go to',
      icon: 'arrow-right',
      run: () => input.go(routeForSection(id, input.projectId, inAll && id === 'slices')),
    })),
    ...(input.inApp ? [] : [{ label: input.narrow ? 'Open full view' : 'Collapse: put Relay beside your code', hint: 'Window', icon: 'window', run: input.full }]),
  ];
}

export { Num };
// (the shared actions live in ./acts; named here too for what already imports them from the shell)
export { milestoneRow } from './acts';
