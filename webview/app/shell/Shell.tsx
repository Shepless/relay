import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import { ProductPage, type ProductActions, type ProductPick } from './Product';
import type { ProductService } from '../../../src/shared/contracts/product';
import { SubPage, SubsList, subStatus } from '../next/SubsDrawer';
import { useTeam } from '../team/TeamTab';
import { ClockProvider, useClock } from '../ui';
import { AgentList, AgentSide, CommitSide, EarlierChats, FileModal, FileView, GitSection, LogView, MilestonePage, SettingsSection, Suggestions, TopicList, topicStanding, type SettingsTab } from './Sections';
import { NeedPage, Num, SLICE_TABS, SliceCard, SlicePage, useSlice, type SliceActions, type SliceTab } from './Slices';
import { PaneBar, SlideOver, Spinner, openDetail, type DetailTarget } from '../kit';
import type { BoardOutcome } from './Board';
import { homeActions } from './Home';
import { ProjectPage } from './Project';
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

export type Section = 'slices' | 'product' | 'roadmap' | 'board' | 'agents' | 'usage' | 'knowledge' | 'git' | 'terminal' | 'settings';
/**
 * The rail (the owner, 2026-11-29, docs/design/mockups/first-use-fixes.html): Project first, the one page with the
 * conversation with the agent in charge and where the project is; Run, where the product is started and stopped (its
 * id is still `product`). There is no Chats: earlier chats open from the head of the conversation.
 */
export const SECTIONS: [Section, string][] = [['slices', 'Project'], ['product', 'Run'], ['roadmap', 'Roadmap'], ['board', 'Board'], ['knowledge', 'Knowledge'], ['git', 'Git'], ['agents', 'Agents'], ['usage', 'Subscriptions']];
/** What the first section is called with every project shown together: Home across them (unchanged). */
export const HOME_ACROSS = 'Home';
/** The sections with a list beside what is selected; the rest take the width. */
// (Run is one page with no list: the owner, 2026-11-29)
export const LISTED: Section[] = ['agents', 'usage', 'knowledge'];
/**
 * The sections that show the AI tools' models: opening one asks the engine to read them if its reading is old
 * (`useWantModels`). Not the project page, which watches Subscriptions and the team all the time for its counts.
 */
export const SHOWS_MODELS: Section[] = ['agents', 'usage'];
/** The sections drawn on the whole middle, what is opened on them sliding over their right (the owner, 2026-11-27). */
export const CANVASED: Section[] = ['slices', 'roadmap', 'board'];
/** The drawer's name, by what it shows (a thing's detail opened from a chat). */
const DETAIL_LABEL: Record<Exclude<DetailTarget, { kind: 'file' }>['kind'], string> = { slice: 'Slice', milestone: 'Milestone', job: 'Job', topic: 'Knowledge topic' };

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

/** Below this, Relay is beside the code: one column, the sections as a row, an item opening over its list. */
export const NARROW_PX = 860;
/** Below this, the context of what is in the middle (a slice's chat's link, an agent, a topic, a commit) goes under it and not beside it. */
export const SIDE_PX = 1180;

const ICONS: Record<Section | 'collapse', ReactNode> = {
  slices: (
    <>
      <path d="M4 11l8-7 8 7" />
      <path d="M6 10v10h12V10" />
      <path d="M10 20v-6h4v6" />
    </>
  ),
  product: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M9 20h6M12 16v4" />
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
      <rect x="3.5" y="4.5" width="5" height="15" rx="1.5" />
      <rect x="10.5" y="4.5" width="5" height="10" rx="1.5" />
      <rect x="17.5" y="4.5" width="3" height="6" rx="1.2" />
    </>
  ),
  agents: (
    <>
      <circle cx="12" cy="9" r="3.5" />
      <path d="M5 20c1-3.5 4-5 7-5s6 1.5 7 5" />
    </>
  ),
  usage: (
    <>
      <path d="M4 16a8 8 0 0 1 16 0" />
      <path d="M12 16l4-5" />
    </>
  ),
  knowledge: (
    <>
      <path d="M5 5h6a2 2 0 0 1 2 2v12a2 2 0 0 0-2-2H5z" />
      <path d="M19 5h-4a2 2 0 0 0-2 2" />
      <path d="M19 5v12h-4" />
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
  terminal: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 9l3 3-3 3M12 15h5" />
    </>
  ),
  settings: (
    <>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>
  ),
  collapse: (
    <>
      <path d="M14 4h6v16h-6z" />
      <path d="M4 12h7M8 9l3 3-3 3" />
    </>
  ),
};

function RailButton({ icon, label, current, count: given, counted, onClick, extra }: { icon: keyof typeof ICONS; label: string; current?: boolean; count?: number; /** Subscriptions: its count is how many are at or near a limit, which changes with time alone (a limit starts again). Counted here, against the shared clock, so this button is drawn again when it ticks and the window is not. */ counted?: HostResult<'host.subs.get'>; onClick(): void; extra?: string }) {
  const now = useClock();
  const count = counted ? counted.filter((sub) => subStatus(sub, now) === 'needs' || subStatus(sub, now) === 'prob').length : given;
  return (
    <button type="button" className={`rl-rb${extra ? ` ${extra}` : ''}`} aria-current={current ? 'page' : undefined} onClick={onClick} title={count ? `${label}: ${count} action${count === 1 ? '' : 's'} required` : label}>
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

/**
 * One thing shown in the middle pane. Whatever it is, it is shown there, inside Relay: a slice, a question,
 * a milestone, a chat, an agent or its editor, the team map, a knowledge topic or its editor, a file, a
 * job, the log of the running product.
 */
export type View =
  | { kind: 'slice'; specPath: string; tab: SliceTab }
  | { kind: 'need'; key: string }
  | { kind: 'milestone'; id: string }
  /** (id 'new': a chat not started yet) */
  | { kind: 'chat'; id: string }
  | { kind: 'agent'; name: string }
  /** (one AI tool Relay runs agents on) */
  | { kind: 'sub'; name: string }
  | { kind: 'agentEdit'; name?: string }
  | { kind: 'teamMap'; name?: string }
  | { kind: 'topic'; name: string }
  | { kind: 'suggestions' }
  | { kind: 'topicEdit'; name: string }
  | { kind: 'file'; path: string; cwd?: string; sessionId?: string; line?: number; /** When it was asked to be shown: asked again, it is read again. */ at?: number; /** Opened at its history: which slices and agents changed it. */ tab?: 'history' }
  | { kind: 'job'; runId: string }
  | { kind: 'log' }
  /** (a page of Run: its overview, how it runs, the backups of the owner's data, or one of its services) */
  | ({ kind: 'product' } & ProductPick);

/**
 * Where the owner is. Three panes, each with one job everywhere:
 * - left: the section (only the rail, or the command bar, changes it) and its list;
 * - middle: one thing. Picked from the list (`picked`), or opened from the thing that was there (`over`,
 *   a stack: Back returns to what was shown before);
 * - right: the context of what is in the middle.
 */
export interface Place {
  section: Section;
  /** What was picked from each section's list. */
  picked: Partial<Record<Section, View>>;
  /** What was opened in place over it, the latest last. */
  over: View[];
  /** Narrow layout: the middle is shown over the list. */
  opened: boolean;
}

/** The sections shown with every project together: Home across them, and what is not one project's. */
export const EVERY_PROJECT: Section[] = ['slices', 'agents', 'usage'];

export const START: Place = { section: 'slices', picked: {}, over: [], opened: false };

/** Where Relay opens: the Project page, or a section and a page of it named as "product/how" (for checking a screen in development). */
export function placeOf(open: string | undefined): Place {
  const [section, page, name] = (open ?? '').split('/');
  if (section === 'product') {
    const picked: View = page === 'how' || page === 'backups' ? { kind: 'product', page } : page === 'service' && name ? { kind: 'product', page: 'service', name } : { kind: 'product', page: 'overview' };
    return { ...START, section: 'product', picked: { product: picked }, opened: true };
  }
  if ((section === 'roadmap' || section === 'board') && page) {
    // ("roadmap/<its plan's path>": the slice open in the panel over the canvas)
    return { ...START, section, picked: { [section]: { kind: 'slice', specPath: (open ?? '').split('/').slice(1).join('/'), tab: 'overview' } }, opened: true };
  }
  if (section === 'chat' && page) {
    // ("chat/<its id>": a notification about a chat in another project was clicked: the chat, over the Project page)
    return go.chat(START, page);
  }
  if (section === 'milestone' && page) {
    // ("milestone/<its id>": a milestone, opened on the Roadmap)
    return { ...START, section: 'roadmap', picked: { roadmap: { kind: 'milestone', id: page } }, opened: true };
  }
  if (section === 'slice' && page && name) {
    // ("slice/changes/<its plan's path>")
    const tab = SLICE_TABS.find(([id]) => id === page)?.[0] ?? 'overview';
    return { ...START, section: 'slices', picked: { slices: { kind: 'slice', specPath: (open ?? '').split('/').slice(2).join('/'), tab } }, opened: true };
  }
  return (SECTIONS.some(([id]) => id === section) || section === 'settings' || section === 'terminal') ? { ...START, section: section as Section } : START;
}

/** What was picked, without what was open in the panel over the Project page, the Roadmap or the Board. */
const withoutPanels = (picked: Place['picked']): Place['picked'] => Object.fromEntries(Object.entries(picked).filter(([section]) => !CANVASED.includes(section as Section)));

/** Where each thing the owner can ask for leads. */
export const go = {
  /**
   * The rail: another section, with what was picked there before, and nothing open over it. What was open in the
   * panel over Home, the Roadmap or the Board is put away: it opens again only when it is picked again (the owner,
   * 2026-11-27).
   */
  section: (place: Place, section: Section): Place => ({ ...place, section, picked: withoutPanels(place.picked), over: [], opened: false }),
  /** A click in the list: that thing is in the middle. */
  pick: (place: Place, view: View): Place => ({ ...place, picked: { ...place.picked, [place.section]: view }, over: [], opened: true }),
  /** A link in the middle to another thing: it opens in place, in the same section, with a way back. */
  open: (place: Place, view: View): Place => ({ ...place, over: [...place.over, view], opened: true }),
  /** Back: to what was shown before; with nothing open over the pick, (narrow) to the list. */
  back: (place: Place): Place => (place.over.length ? { ...place, over: place.over.slice(0, -1) } : { ...place, opened: false }),
  /** What is in the middle becomes something else, in the same spot (another tab of a slice; a new chat that was started). */
  swap: (place: Place, view: View): Place => (place.over.length ? { ...place, over: [...place.over.slice(0, -1), view] } : { ...place, picked: { ...place.picked, [place.section]: view } }),
  /** The thing picked in this section is put away: on the Roadmap and the Board, its panel closes. */
  unpick: (place: Place): Place => ({ ...place, picked: { ...place.picked, [place.section]: undefined }, over: [] }),
  /** A chat, opened over the Project page: there is no list of chats to pick it from. Back returns to the page. */
  chat: (place: Place, id: string): Place => ({ ...place, section: 'slices', picked: withoutPanels(place.picked), over: [{ kind: 'chat', id }], opened: true }),
  /** The command bar: straight to a thing in a section. */
  jump: (place: Place, section: Section, view?: View): Place => ({ ...place, section, picked: view ? { ...withoutPanels(place.picked), [section]: view } : withoutPanels(place.picked), over: [], opened: !!view }),
};

/** What is in the middle: the last thing opened in place, else what was picked from the list. */
export function shown(place: Place): View | undefined {
  return place.over.at(-1) ?? place.picked[place.section];
}

/** Relay: the rail and the list of a section, the one thing being looked at, and its context. It fills the window, or sits beside the code. */
// (a project's two letters: named here too for what already imports them from the shell)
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
  return (
    <ClockProvider>
      <Root {...props} />
    </ClockProvider>
  );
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
  // Every project together (A.12): Home across them, with the sections that are not one project's (agents, AI tools)
  const every = everyProject === true;
  const isInApp = inApp();
  const update = useUpdate();
  const [place, setPlace] = useState<Place>(() => (every && !opensAt ? START : placeOf(opensAt)));
  const [mobileMenu, setMobileMenu] = useState(false);
  const [mobileProjectsOpen, setMobileProjectsOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const projects = useProjects();
  // Removing a project (B): the drawer, for this project or one picked from the project menu's "…"
  const [removing, setRemoving] = useState<string | null>(null);
  // (what was done when a project was removed: said once, by the window that loads after; `saidOnce` keeps it to once)
  const lastRemoved = projects?.said;
  useEffect(() => {
    if (lastRemoved && saidOnce(lastRemoved.at)) {
      feedback.done(lastRemoved.text);
    }
  }, [lastRemoved?.at]);
  const switchTo = (to: string, at?: string) => projectsApi()?.switchTo(to, at);
  const [commanding, setCommanding] = useState(false);
  const [reading, setReading] = useState(false);
  // Where the buttons of what is in the middle go (Save, Delete…): the row at its top, beside Back
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null);
  // Git: the commit picked in the picture of the branches, and the commits it shows
  const [commit, setCommit] = useState<string | undefined>();
  const [graph, setGraph] = useState<GitCommit[]>([]);
  const width = useWidth();
  const narrow = width < NARROW_PX;
  const feedback = useFeedback();
  // The detail of a thing opened from a chat: in the one drawer, over the chat, which stays where it was; a file in the
  // Viewer (the one rule, kit/Detail.tsx `openDetail`; the owner, 2026-11-30)
  const [detail, setDetail] = useState<Exclude<DetailTarget, { kind: 'file' }> | null>(null);
  // "Earlier chats", at the head of the conversation: the old chats, in the panel over the page's right
  const [earlier, setEarlier] = useState(false);
  // Which view kinds are currently open or picked (so section-specific views only watch while needed)
  const hasViewKind = (kinds: View['kind'][]) =>
    place.over.some((candidate) => kinds.includes(candidate.kind)) || (place.picked[place.section] ? kinds.includes((place.picked[place.section] as View).kind) : false);
  // What Home shows, kept current by the host and sent only where it changed (A.6)
  const dashboard = useView<RuntimeResult<'dashboard.get'>>(bridge, 'dashboard');
  const proposals = useView<RuntimeResult<'proposals.list'>>(bridge, 'proposals') ?? [];
  const sessions = useView<RuntimeResult<'sessions.list'>>(bridge, 'sessions');
  // The project's own chat with the agent in charge: which one it is, made the first time this page asks (never with every project shown together)
  const projectChat = useView<HostResult<'host.project.chat'>>(bridge, every ? 'none' : 'projectChat');
  const ownChat = useRef<string | undefined>(undefined);
  ownChat.current = projectChat?.sessionId ?? undefined;
  const subs = useView<HostResult<'host.subs.get'>>(bridge, place.section === 'usage' ? 'subs' : 'none');
  useWantModels(bridge, SHOWS_MODELS.includes(place.section));
  const knowledge = useView<HostResult<'host.knowledge.get'>>(bridge, place.section === 'knowledge' || hasViewKind(['topic', 'topicEdit']) || detail?.kind === 'topic' ? 'knowledge' : 'none');
  const plan = usePlan(bridge);
  // Adding this project (docs/design/mockups/add-project.html): shown in place of the Project page while Relay looks,
  // waits on the owner, proves it (until they leave that page) or shows what failed (`addingShown`)
  const adding = useView<HostResult<'host.adding.get'>>(bridge, every ? 'none' : 'adding');
  const [leftAdding, setLeftAdding] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | undefined>(undefined);
  const caps = hostCapabilities();
  useEffect(() => projectsApi()?.onAddRequested?.(() => setAddModalOpen(true)), []);
  useEffect(() => {
    // Close the Remove drawer automatically if the targeted project disappears from the live project list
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
    setSettingsTab('logs');
    setPlace((current) => go.section(current, 'settings'));
  }, []);
  const addingAct = useCallback((action: AddingAction, input?: { start?: string; stop?: string; url?: string; command?: string }) => bridge.host('host.adding.act', { action, ...input }).then((answer) => (feedback.tell(answer), answer)), [bridge]);
  const setup = useSetup(bridge, place.section === 'settings' || !isInApp);
  const currentProjectRow = projects?.projects.find((row) => row.id === projectId);
  const projectRoot = setup.setup?.root ?? currentProjectRow?.root;
  /** The project this window shows, by its name or folder's name (for the app's sidebar). */
  const projectName = currentProjectRow?.name ?? (projectRoot ? projectRoot.split(/[\\/]/).filter(Boolean).pop() : undefined);
  const health = useHealth(bridge, place.section === 'settings');
  const team = useTeam(bridge, place.section === 'agents' || hasViewKind(['agent', 'agentEdit', 'teamMap']));
  const git = useGit(bridge, place.section === 'git');

  // Ensure at most one SlideOver drawer is open at a time (opening any closes the others)
  const unpickPanel = (current: Place): Place => (CANVASED.includes(current.section) && !current.over.length ? go.unpick(current) : current);
  const openEarlier = () => {
    setRemoving(null);
    setDetail(null);
    setPlace(unpickPanel);
    setEarlier(true);
  };
  const openRemoving = (id: string) => {
    setEarlier(false);
    setDetail(null);
    setPlace(unpickPanel);
    setRemoving(id);
  };
  const pick = (view: View) => {
    setEarlier(false);
    setRemoving(null);
    setDetail(null);
    setPlace((current) => go.pick(current, view));
  };
  // A file opens over the whole window, wherever it is opened from (signed off 2026-11-27); anything else in place
  const [fileOpen, setFileOpen] = useState<{ path: string; cwd?: string; line?: number; sessionId?: string; at?: number; tab?: 'history' } | null>(null);
  const open = (view: View) => (view.kind === 'file' ? setFileOpen({ path: view.path, cwd: view.cwd, line: view.line, sessionId: view.sessionId, at: Date.now(), tab: view.tab }) : setPlace((current) => go.open(current, view)));
  const showDetail = useCallback(
    (target: DetailTarget) =>
      openDetail(target, {
        drawer: (next) => {
          setEarlier(false);
          setRemoving(null);
          setPlace(unpickPanel);
          setDetail(next);
        },
        viewer: (file) => setFileOpen({ path: file.path, cwd: file.cwd, line: file.line, sessionId: file.sessionId, at: Date.now() }),
      }),
    [],
  );
  // (going somewhere else closes it: it belongs to what it was opened over)
  useEffect(() => setDetail(null), [place.section, place.over.length]);
  // A file an agent showed while the owner was elsewhere: never popped up over what they are doing. Its chat's row
  // says so until that chat is opened, and a notice offers it (the line in the chat's reply opens it too)
  const [shownIn, setShownIn] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ path: string; sessionId?: string } | null>(null);
  const onChat = useRef<string | undefined>(undefined);
  // (each of these is worked out again only when what it is read from changed: the views keep every part that did
  // not change the same object, so a redraw of the window for anything else reads none of them again)
  const planned = useMemo(() => entriesOf(plan.plan), [plan.plan]);
  const agents = team?.agents ?? [];
  const topics = knowledge?.topics ?? [];
  // What needs the owner: the one list (src/shared/needs.ts). Home, every count here, the chat list and the agent
  // list read it; the status bar reads the same list in the host. Nothing here decides for itself what waits on them
  const needs = useMemo(() => needsOf(plan.plan, dashboard), [plan.plan, dashboard]);
  const chats = useMemo(() => chatRows(sessions ?? [], planned, dashboard, needs), [sessions, planned, dashboard, needs]);

  // ⌘0 shows every project, ⌘1 to ⌘9 one of them (the project switcher's keys)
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
  }, [projects]);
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
  // A chat the host started for something done here (planning a milestone, working out how to run the product) opens here, in place
  // (the project's own chat is the Project page itself: asked for, the page is shown, never a second copy of it)
  const showChat = (sessionId: string) => (sessionId === ownChat.current ? setPlace((current) => go.section(current, 'slices')) : open({ kind: 'chat', id: sessionId }));
  // The Roadmap's finished milestones the owner unfolded (every other finished one is a line): kept here for the
  // session, by project, so it is as they left it when they come back to the Roadmap or to the project
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => UNFOLDED.get(projectId ?? ''));
  const unfold = useCallback((id: string, open: boolean) => setUnfolded((was) => new Set(open ? [...was, id] : [...was].filter((one) => one !== id))), []);
  useEffect(() => UNFOLDED.set(projectId ?? '', unfolded), [projectId, unfolded]);
  useEffect(() => {
    // (and a file an agent has for the owner to look at, or one opened directly by the user with `open: true`)
    const showFile = (path: string, sessionId?: string, direct?: boolean) => {
      if (direct) {
        setFileOpen({ path, sessionId, at: Date.now() });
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
    // (a notification about a slice was clicked: its page, over the Project page)
    const offSlice = bridge.onShowSlice((specPath) => setPlace((current) => go.jump(current, 'slices', { kind: 'slice', specPath, tab: 'overview' })));
    // (an agent about to start an installed app: the words of its card in the chat, `headsUpSaid`)
    const offSay = bridge.onSay((text) => feedback.done(text));
    // (host asked to navigate directly to Git or Settings)
    const offSection = bridge.onShowSection?.((section) => setPlace((current) => go.section(current, section)));
    return () => (offChat(), offFile(), offSlice(), offSay(), offSection?.());
  }, [bridge]);
  // "Set up this project" was asked for: its steps are under Settings
  useEffect(() => {
    if (setup.setup?.open) {
      setPlace((current) => go.section(current, 'settings'));
    }
  }, [setup.setup?.openedAt]);

  // (made once: each only asks the engine and says how it went, and nothing they hold goes out of date)
  // (a usage limit's card opens Subscriptions, where each AI tool's usage is)
  const act: InboxActions = useMemo(() => ({ ...inboxActs(bridge, feedback, showChat), openUsage: () => setPlace((current) => go.section(current, 'usage')) }), [bridge]);
  const roadmap: RoadmapActions = useMemo(() => roadmapActs(bridge, feedback), [bridge]);
  // (the plan's own actions, with chats and files opened here and not in a tab)
  const planActions = { ...plan.actions, openChat: showChat, open: (path: string) => open({ kind: 'file', path }) };
  // The product's running state, once for the whole app: every Run button is drawn from it
  const running = useRunning(bridge, feedback.tell, { log: () => open({ kind: 'log' }) });
  // Product: its services are read only while it is shown (Docker is asked every few seconds then)
  const productServices = useView<ProductService[]>(bridge, place.section === 'product' ? 'productServices' : 'none');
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
    openFile: (path, at) => open({ kind: 'file', path, ...(at ? { tab: at } : {}) }),
    openAgent: (name) => open({ kind: 'agent', name }),
    openTopic: (name) => open({ kind: 'topic', name }),
  };
  const gitAct = gitActions(bridge, feedback.tell, () => setPlace((current) => go.section(current, 'git')));
  const readUsage = (kind?: string) => {
    setReading(true);
    void bridge.request('usage.refresh', kind ? { runnerKind: kind } : {}).finally(() => setReading(false));
  };

  // What needs the owner: each slice with what its chat asks, then a usage limit that stopped work and what free chats ask
  const { entries, others } = useMemo(() => feedOf(plan.plan, dashboard, act, roadmap, (id) => setPlace((current) => go.jump(current, 'roadmap', { kind: 'milestone', id })), { entries: planned, needs }), [plan.plan, dashboard, act, roadmap, planned, needs]);
  // (what is drawn is the one list, thing for thing: said out loud in the error log if that is ever not so)
  const drawn = listedKeys(entries, others).sort().join('\n');
  useEffect(() => {
    if (plan.plan && drawn !== needs.map((need) => need.key).sort().join('\n')) {
      console.error(`Relay: Home's "Needs you" does not match the list of what needs you.\nDrawn:\n${drawn}\nThe list:\n${needs.map((need) => need.key).sort().join('\n')}`);
    }
  }, [drawn]);
  // (a week old: the hour it is read at changes nothing)
  const old = useMemo(() => oldChats(chats, Date.now()), [chats]);
  const counts: Partial<Record<Section, number>> = {
    // (the same number as the list's own "Needs you")
    slices: every ? (projects?.projects ?? []).reduce((sum, row) => sum + (row.needs ?? 0), 0) : needsCount(needs, dashboard),
    knowledge: proposals.length,
    git: needsDeciding(git).length,
    // (what is left to set up is a note from Relay in the project's chat: it is no count here)
    settings: health.report?.now.length ?? 0,
  };

  // What is in the middle. A thing that is gone (a question that was answered, a slice that was deleted) gives way to what is under it.
  const entryOf = (specPath: string) => entries.find((entry) => entry.slice.specPath === specPath);
  const there = (view: View): boolean =>
    view.kind === 'slice'
      ? !!entryOf(view.specPath)
      : view.kind === 'need'
        ? others.some((row) => row.key === view.key)
        : view.kind === 'milestone'
          ? !!plan.plan?.milestones.some((milestone) => milestone.id === view.id)
          : view.kind === 'chat'
            ? view.id === 'new' || !sessions || sessions.some((session) => session.id === view.id)
            : view.kind === 'agent'
              ? !team || agents.some((agent) => agent.name === view.name)
              : view.kind === 'sub'
                ? !subs || subs.some((candidate) => candidate.name === view.name)
              : view.kind === 'topic'
                ? !knowledge || topics.some((topic) => topic.name === view.name)
                : view.kind === 'suggestions'
                  ? proposals.length > 0
                  : true;
  const first = ((): View | undefined => {
    if (place.section === 'agents') {
      return agents[0] ? { kind: 'agent', name: agents[0].name } : undefined;
    }
    if (place.section === 'usage') {
      // (the one closest to its limit, as the list has it first)
      const first = [...(subs ?? [])].sort((a, b) => Math.max(-1, ...b.limits.map((row) => row.usedPercent)) - Math.max(-1, ...a.limits.map((row) => row.usedPercent)))[0];
      return first ? { kind: 'sub', name: first.name } : undefined;
    }
    if (place.section === 'knowledge') {
      return proposals.length ? { kind: 'suggestions' } : topics[0] ? { kind: 'topic', name: topics[0].name } : undefined;
    }
    return undefined;
  })();
  // (Product has no list: its pages open in place over its one page, never as a pick)
  const base = ((picked) => (picked && there(picked) && place.section !== 'product' ? picked : first))(place.picked[place.section]);
  const view = [...place.over].reverse().find(there) ?? base;
  const isOver = place.over.some(there);
  const showAdding = !every && place.section === 'slices' && !isOver && addingShown(adding, leftAdding);
  useEffect(() => {
    if (adding?.stage === 'proving' && place.section !== 'slices') {
      setLeftAdding(true);
    }
  }, [place.section, adding?.stage]);

  const slice = view?.kind === 'slice' ? entryOf(view.specPath) : undefined;
  const chatRow = view?.kind === 'chat' ? chats.find((row) => row.id === view.id) : undefined;
  // (the chat shown now: a file shown in it is its reply's line; opening a chat that showed one marks it seen)
  // (on the Project page that is the project's own chat)
  onChat.current = view?.kind === 'chat' ? view.id : place.section === 'slices' && !isOver && !every ? ownChat.current : undefined;
  const shownChat = view?.kind === 'chat' ? view.id : undefined;
  useEffect(() => {
    if (shownChat && shownIn[shownChat]) {
      setShownIn((was) => Object.fromEntries(Object.entries(was).filter(([id]) => id !== shownChat)));
      setNotice((was) => (was?.sessionId === shownChat ? null : was));
    }
  }, [shownChat, shownIn]);
  // (a chat's context is its slice's: the one it was opened from, else the one it builds)
  const under = view?.kind === 'chat' ? [...place.over.slice(0, -1), base].reverse().find((candidate): candidate is Extract<View, { kind: 'slice' }> => candidate?.kind === 'slice') : undefined;
  const sideEntry = slice ?? (view?.kind === 'chat' ? ((under && entryOf(under.specPath)) ?? chatRow?.slice) : undefined);
  const { history } = useSlice(bridge, sideEntry);
  // (the slice in the drawer, when one is: its own history)
  const detailEntry = detail?.kind === 'slice' ? entryOf(detail.specPath) : undefined;
  const { history: detailHistory } = useSlice(bridge, detailEntry);
  // (beside a slice's chat: a link to the slice's Activity, which holds what happened (stage 3 decision 4))
  const chatSlice = view?.kind === 'chat' ? sideEntry : undefined;

  const deleteOld = () =>
    void bridge.host('host.deleteChats', { sessionIds: old }).then((answer) => {
      const said = answer.ok ? deletedSaid(answer.value) : { text: 'The chats could not be deleted.', bad: true };
      if (said) {
        (said.bad ? feedback.fail : feedback.done)(said.text);
      }
    });
  // What a chat is handed to open things with: the same object while nothing a chat shows from here changed, so the
  // chat (memoised) is not drawn again each time the window is. Its actions read the latest of what they need
  // (`latest`); only a slice's card is made again, when the slices or the product's running state changed.
  const latest = useRef({ entries, sliceAct });
  latest.current = { entries, sliceAct };
  // (a slice the Lead started from the chat: its card in the reply, from the same plan every screen reads)
  const sliceCard = useCallback(
    (specPath: string) => {
      const entry = entries.find((candidate) => candidate.slice.specPath === specPath.replace(/\\/g, '/'));
      return entry ? <SliceCard entry={entry} act={latest.current.sliceAct} onOpen={() => showDetail({ kind: 'slice', specPath: entry.slice.specPath, tab: 'steps' })} /> : null;
    },
    [entries, running.view, running.now.state, running.now.target],
  );
  // "Chat with it", on an agent's page: a chat with that agent alone, opened in place (kept under Earlier chats once it holds something)
  const chatWith = (name: string) =>
    void bridge.request('agent.chat', { agentName: name, cwd: projectRoot ?? '' }).then((answer) => (answer.ok ? open({ kind: 'chat', id: answer.value.id }) : feedback.tell(answer)));
  // (a link under a reply: its name and how it stands now, from the same plan every screen reads; none when it is gone)
  const milestonesNow = plan.plan?.milestones;
  const linkOf = useCallback(
    (link: ReplyLink): LinkShown | undefined => {
      const said = replyLinkSaid(link, milestonesNow ?? [], entries);
      if (!said) {
        return undefined;
      }
      const milestoneId = link.to === 'milestone' || link.to === 'release' ? (milestoneByRef(milestonesNow ?? [], link.to === 'milestone' ? link.id : link.milestone)?.id ?? '') : '';
      // (a thing's detail opens in the drawer over the chat; a whole section (the Board, the product) is gone to)
      const open = (): void =>
        link.to === 'slice'
          ? showDetail({ kind: 'slice', specPath: entries.find((entry) => replyLinkSaid(link, milestonesNow ?? [], [entry]))?.slice.specPath ?? link.specPath, tab: 'overview' })
          : link.to === 'milestone' || link.to === 'release'
            ? showDetail({ kind: 'milestone', id: milestoneId })
            : link.to === 'topic'
              ? showDetail({ kind: 'topic', name: link.name })
              : setPlace((current) => go.section(current, link.to === 'run' || link.to === 'data' ? 'product' : link.to));
      return { ...said, open };
    },
    [entries, milestonesNow],
  );
  const inside = useMemo(
    () => ({
      linkOf,
      started: (id: string) => setPlace((current) => go.swap(current, { kind: 'chat', id })),
      // (a note from Relay about agent files that cannot be read: Agents is where they are)
      openAgents: () => setPlace((current) => go.section(current, 'agents')),
      openChat: showChat,
      // (everything a chat opens to see its detail goes through the one route: the drawer, or the Viewer for a file)
      openDetail: showDetail,
      openJob: (runId: string) => showDetail({ kind: 'job', runId }),
      openFile: (path: string, from: { cwd?: string; line?: number; sessionId?: string }) => showDetail({ kind: 'file', path, ...from }),
      // (a slice's line or block in a chat opens the slice; a job that builds none opens as the job)
      openSlice: (specPath: string) => showDetail({ kind: 'slice', specPath, tab: 'overview' }),
      openSliceOfRun: (runId: string) => {
        const built = latest.current.entries.find((entry) => entry.slice.runId === runId || entry.slice.copyRunId === runId || entry.slice.record?.runId === runId);
        showDetail(built ? { kind: 'slice', specPath: built.slice.specPath, tab: 'overview' } : { kind: 'job', runId });
      },
      sliceCard,
    }),
    [sliceCard, linkOf],
  );

  const hasList = LISTED.includes(place.section);
  const picked = base;
  const list =
    place.section === 'usage' ? (
      <SubsList subs={subs} selected={picked?.kind === 'sub' ? picked.name : undefined} onPick={(name) => pick({ kind: 'sub', name })} onAdd={() => void bridge.host('host.subs.add', {}).then((answer) => feedback.tell(answer))} reading={reading} />
    ) : place.section === 'agents' ? (
      <AgentList agents={team?.agents} catalog={team?.catalog ?? {}} dashboard={dashboard} asking={agentsAsking(needs)} selected={picked?.kind === 'agent' ? picked.name : undefined} onPick={(name) => pick({ kind: 'agent', name })} onNew={() => open({ kind: 'agentEdit' })} onMap={() => open({ kind: 'teamMap' })} />
    ) : place.section === 'knowledge' ? (
      <TopicList
        topics={knowledge?.topics}
        selected={picked?.kind === 'topic' ? picked.name : picked?.kind === 'suggestions' ? '' : undefined}
        onPick={(name) => pick(name ? { kind: 'topic', name } : { kind: 'suggestions' })}
        onNew={() => void bridge.host('host.knowledge.create', {}).then((answer) => answer.ok && answer.value.name && setPlace((current) => go.open(go.pick(current, { kind: 'topic', name: answer.value.name as string }), { kind: 'topicEdit', name: answer.value.name as string })))}
        suggestions={proposals.length}
      />
    ) : null;

  // The middle: the one thing being looked at, whatever kind it is
  const middle = ((): ReactNode => {
    if (!view) {
      if (place.section === 'usage') {
        return <p className="rl-muted rl-mid">{subs && !subs.length ? 'Add an AI tool to start.' : 'Pick a subscription.'}</p>;
      }
      if (place.section === 'git') {
        return <GitSection bridge={bridge} git={git} act={gitAct} selected={commit} onPick={(hash) => setCommit((current) => (current === hash ? undefined : hash))} onCommits={setGraph} />;
      }
      if (place.section === 'product') {
        // (running the product has its own section; nothing picked yet, its overview)
        return <ProductPage bridge={bridge} project={projectName ?? 'your project'} running={running} services={productServices ?? []} picked={{ page: 'overview' }} onPick={(chosen) => open({ kind: 'product', ...chosen })} act={productAct} />;
      }
      if (place.section === 'terminal') {
        return <HostTerminalPage />;
      }
      if (place.section === 'settings') {
        return <SettingsSection bridge={bridge} setup={setup.setup} health={health.report} core={plan.plan?.core} projectId={projectId} initialTab={settingsTab} onSetupFix={setup.fix} onSetupHide={setup.hide} onCopyHealth={health.copy} onClearHealth={health.clear} onRemove={projectId ? () => openRemoving(projectId) : undefined}
        />;
      }
      const nothing: Partial<Record<Section, string>> = {
        slices: plan.plan ? (plan.plan.hasRoadmap ? 'This roadmap has no slices yet. Milestones are broken into slices on the Roadmap.' : 'No roadmap yet. Ask Lead for one on the Project page.') : 'Loading…',
        roadmap: plan.plan ? 'No roadmap yet. Ask Lead for one on the Project page.' : 'Loading…',
        agents: team ? 'No agents yet.' : 'Loading…',
        knowledge: knowledge ? 'No knowledge yet. A topic is what agents are told about a part of the project.' : 'Loading…',
      };
      return <p className="rl-muted rl-mid">{nothing[place.section]}</p>;
    }
    switch (view.kind) {
      case 'product':
        return <ProductPage bridge={bridge} project={projectName ?? 'your project'} running={running} services={productServices ?? []} picked={view} onPick={(chosen) => open({ kind: 'product', ...chosen })} act={productAct} />;
      case 'slice':
        return slice ? <SlicePage bridge={bridge} entry={slice} tab={view.tab} coreProject={plan.plan?.core?.on} onTab={(tab) => setPlace((current) => go.swap(current, { ...view, tab }))} act={sliceAct} history={history} entries={entries} onSlice={(specPath) => open({ kind: 'slice', specPath, tab: 'overview' })} /> : null;
      case 'need': {
        const row = others.find((candidate) => candidate.key === view.key);
        return row ? <NeedPage bridge={bridge} row={row} /> : null;
      }
      case 'milestone': {
        const milestone = plan.plan?.milestones.find((candidate) => candidate.id === view.id);
        // (on the Roadmap and the Board a milestone's slice opens in the same panel, in its place)
        return milestone ? <MilestonePage milestone={milestone} entries={entries.filter((entry) => entry.milestone.id === milestone.id)} actions={planActions} more={roadmap} onSlice={(specPath) => (CANVASED.includes(place.section) ? pick : open)({ kind: 'slice', specPath, tab: 'overview' })} /> : null;
      }
      case 'chat':
        return (
          <div className="rl-chat">
            <ChatView key={view.id} bridge={bridge} sessionId={view.id === 'new' ? undefined : view.id} inside={inside} projectId={projectId} />
          </div>
        );
      case 'sub': {
        const shown = subs?.find((candidate) => candidate.name === view.name);
        return shown ? <SubPage sub={shown} reading={reading} actions={subActions(bridge, readUsage)} /> : <p className="rl-muted rl-mid">Loading…</p>;
      }
      case 'agent': {
        const agent = agents.find((candidate) => candidate.name === view.name);
        // (an agent's page is one page: read until Edit is pressed, then the same page as a form)
        return agent ? (
          <div className="rl-embed">
            <AgentEditor key={`read:${agent.name}`} bridge={bridge} agentName={agent.name} scope={undefined} start="read" onChat={chatWith} />
          </div>
        ) : (
          <p className="rl-muted rl-mid">Loading…</p>
        );
      }
      case 'agentEdit':
        return (
          <div className="rl-embed">
            <AgentEditor key={view.name ?? 'new'} bridge={bridge} agentName={view.name} scope={undefined} />
          </div>
        );
      case 'teamMap':
        return (
          <div className="rl-embed rl-embed-fill">
            <TeamMap bridge={bridge} agentName={view.name} />
          </div>
        );
      case 'topic': {
        const topic = topics.find((candidate) => candidate.name === view.name);
        // (a topic's page is one page: read until Edit is pressed, then the same page as a form)
        return topic ? (
          <div className="rl-embed">
            <TopicEditor key={`read:${topic.name}`} bridge={bridge} topicName={topic.name} start="read" standing={((stands) => (stands.tone === 'work' ? undefined : { word: stands.why ? `${stands.word}: ${stands.why}` : stands.word, tone: stands.tone }))(topicStanding(topic))} used={topic.given} />
          </div>
        ) : (
          <p className="rl-muted rl-mid">Loading…</p>
        );
      }
      case 'suggestions':
        return <Suggestions proposals={proposals} onResolve={(id, accept) => void bridge.request('proposals.resolve', { id, accept }).then((answer) => feedback.tell(answer))} />;
      case 'topicEdit':
        return (
          <div className="rl-embed">
            <TopicEditor key={view.name} bridge={bridge} topicName={view.name} />
          </div>
        );
      case 'file':
        return <FileView key={`${view.path}:${view.cwd ?? ''}:${view.at ?? ''}`} bridge={bridge} path={view.path} cwd={view.cwd} sessionId={view.sessionId} line={view.line} onFile={inside.openFile} />;
      case 'job':
        return (
          <div className="rl-embed">
            <RunView key={view.runId} bridge={bridge} runId={view.runId} />
          </div>
        );
      case 'log':
        return <LogView bridge={bridge} />;
    }
  })();

  // What the drawer shows of the thing opened from a chat: the same page its own screen shows
  const detailBody = ((): ReactNode => {
    switch (detail?.kind) {
      case 'slice':
        return detailEntry ? <SlicePage bridge={bridge} entry={detailEntry} tab={detail.tab ?? 'overview'} coreProject={plan.plan?.core?.on} onTab={(tab) => setDetail({ ...detail, tab })} act={sliceAct} history={detailHistory} entries={entries} onSlice={(specPath) => showDetail({ kind: 'slice', specPath, tab: 'overview' })} /> : <p className="rl-muted rl-mid">This slice is no longer in the plan.</p>;
      case 'milestone': {
        const milestone = plan.plan?.milestones.find((candidate) => candidate.id === detail.id);
        return milestone ? <MilestonePage milestone={milestone} entries={entries.filter((entry) => entry.milestone.id === milestone.id)} actions={planActions} more={roadmap} onSlice={(specPath) => showDetail({ kind: 'slice', specPath, tab: 'overview' })} /> : <p className="rl-muted rl-mid">This milestone is no longer in the plan.</p>;
      }
      case 'job':
        return (
          <div className="rl-embed">
            <RunView key={detail.runId} bridge={bridge} runId={detail.runId} />
          </div>
        );
      case 'topic': {
        const topic = topics.find((candidate) => candidate.name === detail.name);
        return topic ? (
          <div className="rl-embed">
            <TopicEditor key={`read:${topic.name}`} bridge={bridge} topicName={topic.name} start="read" standing={((stands) => (stands.tone === 'work' ? undefined : { word: stands.why ? `${stands.word}: ${stands.why}` : stands.word, tone: stands.tone }))(topicStanding(topic))} used={topic.given} />
          </div>
        ) : (
          <p className="rl-muted rl-mid">Loading…</p>
        );
      }
      default:
        return null;
    }
  })();

  // Which slice or milestone a commit in the picture belongs to, to open it from there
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
      return entry ? { label: `Open its slice: ${entry.n} ${entry.slice.title}`, open: () => open({ kind: 'slice', specPath: entry.slice.specPath, tab: 'overview' }) } : undefined;
    }
    if (owner?.startsWith('milestone:')) {
      const milestone = milestones.find((candidate) => candidate.id === owner.slice('milestone:'.length));
      return milestone ? { label: `Open its milestone: ${milestone.title}`, open: () => open({ kind: 'milestone', id: milestone.id }) } : undefined;
    }
    return undefined;
  };
  // The right: the context of what is in the middle
  const agentShown = view?.kind === 'agent' ? agents.find((candidate) => candidate.name === view.name) : undefined;
  const sideBody = chatSlice ? (
    <section>
      <Button variant="link" title="What happened to it, step by step, and who did what" onClick={() => open({ kind: 'slice', specPath: chatSlice.slice.specPath, tab: 'steps' })}>
        {chatSlice.slice.title}: its steps
      </Button>
    </section>
  ) : agentShown ? (
    <AgentSide working={worksOn(dashboard, agentShown.name)} />
  ) : place.section === 'git' && !view && commit ? (
    <CommitSide bridge={bridge} hash={commit} owner={commitOwner(commit)} />
  ) : null;
  // (the context pane has the same bar as the other two, and it says what the pane shows)
  const sideColumn = sideBody ? (
    <>
      <PaneBar title={chatSlice ? 'The slice it builds' : agentShown ? 'What it is doing now' : 'A commit'} />
      {sideBody}
    </>
  ) : null;
  // (the Relay app has no right column (owner, 2026-11-26): what it held is under the page, as on a narrow window)
  const beside = !!sideColumn && width >= SIDE_PX && !isInApp;

  // The Roadmap and the Board are drawn on the whole middle; what is picked on them slides over their right, and
  // what is opened from that (a chat, a file) takes the middle, with Back to them
  const canvased = CANVASED.includes(place.section) && !isOver;
  const panelOf = canvased && (base?.kind === 'slice' || base?.kind === 'milestone') ? base : undefined;
  const canvas = !canvased ? null : showAdding && adding ? (
    <AddingPage view={adding} baseline={plan.plan?.core?.baseline} act={addingAct} />
  ) : every && place.section === 'slices' ? (
    <AllHome rows={projects?.projects ?? []} feedback={feedback} onOpen={(id, at) => switchTo(id, at)} onAdd={() => projectsApi()?.add()} />
  ) : !plan.plan ? (
    currentProjectRow && (!currentProjectRow.up || currentProjectRow.problem) ? (
      <div className="rl-starting">
        {currentProjectRow.problem ? (
          <>
            <b>{projectName ?? 'Project'} could not start</b>
            <p className="rl-muted">{currentProjectRow.problem}</p>
            {caps.hasServerStatus && projectId ? (
              <ProjectStoreBackupRestore
                projectId={projectId}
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
    )
  ) : place.section === 'slices' ? (
    <ProjectPage
      project={{ id: projectId ?? projectName ?? 'project', name: projectName ?? 'Your project', root: projectRoot ?? undefined }}
      milestones={plan.plan.milestones}
      actions={homeActions(entries, others, { ...sliceAct, drop: sliceAct.remove, open: (specPath) => pick({ kind: 'slice', specPath, tab: 'overview' }) })}
      entries={entries}
      chats={chatsAtWork(dashboard)}
      product={running.view?.run ? { state: running.now.state, url: running.view.run.url, outside: running.now.state === 'running' && running.view.run.outside, goneAt: running.now.state === 'stopped' ? running.view.run.goneAt : undefined } : { state: running.now.state, url: null }}
      core={plan.plan.core}
      lead={projectChat?.agent ?? 'Lead'}
      // (the one conversation with the agent in charge: the project's own chat, with no name and nothing to rename or delete)
      conversation={
        projectChat?.sessionId ? (
          <div className="rl-chat">
            <ChatView key={projectChat.sessionId} bridge={bridge} sessionId={projectChat.sessionId} inside={inside} project projectId={projectId} />
          </div>
        ) : (
          <p className="rl-muted rl-mid">{projectChat?.problem ?? 'Loading…'}</p>
        )
      }
      pill={projectChat?.sessionId ? <HelpersPillFor bridge={bridge} sessionId={projectChat.sessionId} onOpen={showChat} /> : null}
      narrow={narrow}
      onEarlier={openEarlier}
      onSlice={(specPath) => pick({ kind: 'slice', specPath, tab: 'overview' })}
      onChat={showChat}
      onMilestone={(id) => setPlace((current) => go.jump(current, 'roadmap', { kind: 'milestone', id }))}
      onRoadmap={() => setPlace((current) => go.section(current, 'roadmap'))}
      onBoard={() => setPlace((current) => go.section(current, 'board'))}
      onRun={() => setPlace((current) => go.section(current, 'product'))}
      empty={!plan.plan.hasRoadmap ? <NoRoadmap planning={plan.plan.planning} onPlan={plan.actions.planRoadmap} onChat={showChat} /> : null}
    />
  ) : !plan.plan.milestones.length ? (
    <div className="rl-canvas-empty">
      <NoRoadmap planning={plan.plan.planning} onPlan={plan.actions.planRoadmap} onChat={showChat} />
    </div>
  ) : place.section === 'roadmap' ? (
    <RoadmapMap
      milestones={plan.plan.milestones}
      entries={entries}
      selected={panelOf?.kind === 'slice' ? { kind: 'slice', specPath: panelOf.specPath } : panelOf?.kind === 'milestone' ? { kind: 'milestone', id: panelOf.id } : undefined}
      onSlice={(specPath) => pick({ kind: 'slice', specPath, tab: 'overview' })}
      onMilestone={(id) => pick({ kind: 'milestone', id })}
      covered={panelOf ? Math.min(820, width * 0.92) : 0}
      unfolded={unfolded}
      onUnfold={unfold}
    />
  ) : (
    <Board
      milestones={plan.plan.milestones}
      entries={entries}
      selected={panelOf?.kind === 'slice' ? panelOf.specPath : undefined}
      act={{
        // (each says how it went, so a dragged card waits where it was dropped until Relay has moved it, or goes back)
        build: (specPath) => bridge.host('host.plan.buildWhenReady', { specPath }).then((answer) => (feedback.tell(answer, answer.ok && answer.value.queued ? 'Queued: it starts by itself as soon as it can.' : 'Building.'), moveOutcome(answer, answer.ok && answer.value.queued))),
        stop: (specPath) => bridge.host('host.plan.stop', { specPath }).then((answer) => (feedback.tell(answer, 'Stopped. Its work is kept; building it again carries on from there.'), moveOutcome(answer))),
        retry: (specPath) => bridge.host('host.plan.retry', { specPath }).then((answer) => (feedback.tell(answer, 'Trying again.'), moveOutcome(answer))),
        refuse: (why) => feedback.fail(why),
        open: (specPath) => pick({ kind: 'slice', specPath, tab: 'overview' }),
      }}
    />
  );
  // "Earlier chats" is a panel over the Project page only; a slice or a milestone opened there takes its place
  const earlierOpen = earlier && canvased && place.section === 'slices' && !every && !panelOf;
  // (these fill the middle themselves: a chat with its message box at the foot, a file, a map, the Roadmap, the Board and the host Terminal)
  const fills = (canvased && !showAdding) || view?.kind === 'chat' || view?.kind === 'file' || view?.kind === 'teamMap' || place.section === 'terminal';
  // (the adding screen is a page of rows, as the Run page's start is)
  const centreClass = `rl-centre${fills ? ' rl-centre-fill' : ''}${showAdding ? ' add-centre' : ''}`;
  const said = feedback.said ?? plan.said ?? setup.said;
  // (each place that can say something; the toast shows the first it has not already let go)
  const toast = <Toast said={said} others={[feedback.said, plan.said, setup.said]} onClose={feedback.clear} />;
  const setFull = (full: boolean) => void bridge.host('host.window.full', { full }).then((answer) => feedback.tell(answer));
  const commands = useMemo(() => commandsOf({ entries: every ? [] : entries, chats: every ? [] : chats, go: (to) => setPlace(to), full: narrow ? () => setFull(true) : () => setFull(false), narrow, inApp: isInApp, sections: every ? EVERY_PROJECT : undefined }), [every, entries, chats, narrow, isInApp]);
  const sectionButtons = (
    <>
      {(every ? SECTIONS.filter(([id]) => EVERY_PROJECT.includes(id)) : SECTIONS).map(([id, label]) => (
        <RailButton key={id} icon={id} label={every && id === 'slices' ? HOME_ACROSS : label} current={place.section === id} count={id === 'usage' ? undefined : counts[id]} counted={id === 'usage' ? subs : undefined} onClick={() => setPlace((current) => go.section(current, id))} />
      ))}
    </>
  );
  const bar = <CommandBar open={commanding} onClose={() => setCommanding(false)} commands={commands} />;
  // Over everything: a file opened (the whole window), and the notice of one an agent showed elsewhere
  const noticeChat = notice?.sessionId ? chats.find((row) => row.id === notice.sessionId) : undefined;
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
          <a href="#" onClick={(event) => (event.preventDefault(), setFileOpen({ path: notice.path, sessionId: notice.sessionId, at: Date.now() }), setNotice(null), notice.sessionId ? setShownIn((was) => Object.fromEntries(Object.entries(was).filter(([id]) => id !== notice.sessionId))) : undefined)}>
            Open
          </a>
          <button type="button" className="k-fnote-x" aria-label="Dismiss" onClick={() => setNotice(null)}>
            ✕
          </button>
        </div>
      ) : null}
      {fileOpen ? (
        <FileModal
          key={`${fileOpen.path}:${fileOpen.at ?? 0}`}
          bridge={bridge}
          path={fileOpen.path}
          cwd={fileOpen.cwd}
          line={fileOpen.line}
          sessionId={fileOpen.sessionId}
          at={fileOpen.tab ?? 'file'}
          entries={entries}
          onSlice={(specPath) => (setFileOpen(null), open({ kind: 'slice', specPath, tab: 'steps' }))}
          onClose={() => setFileOpen(null)}
          onFile={(path, from) => setFileOpen({ path, ...from, at: Date.now() })}
        />
      ) : null}
      {addModalOpen ? (
        <Suspense fallback={null}>
          <AddProjectModal
            onClose={() => setAddModalOpen(false)}
            onSelectFolder={(fullPath) => {
              setAddModalOpen(false);
              projectsApi()?.addFolder?.(fullPath);
            }}
            onCloned={(url) => {
              setAddModalOpen(false);
              if (url.startsWith('/p/')) {
                switchTo(decodeURIComponent(url.slice(3)));
              } else {
                location.assign(url);
              }
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
  // One way back, at the top of the middle: to what was shown before; narrow, with nothing before it, to the list
  const back = (label: string) => <IconButton icon="arrow-left" label={label} onClick={() => setPlace(go.back)} />;
  const openFileInside = (path: string, from?: { cwd?: string; line?: number; sessionId?: string }) => open({ kind: 'file', path, ...from });
  const centre = (
    <InsideRelay.Provider value={{ actions: actionsSlot, title: titleSlot, openAgent: (name) => open({ kind: 'agentEdit', name }), openFile: openFileInside, openChat: showChat }}>
      {/* (the page bar: the way back, the name of what is open, and its buttons, put there by the page itself. It stays put while the page scrolls; with nothing in it, it takes no room) */}
      <header className="k-pagebar">
        {isOver ? back('Back') : narrow && hasList ? back('Back to the list') : null}
        <div className="k-pagebar-title" ref={setTitleSlot} />
        <div className="k-pagebar-do" ref={setActionsSlot} />
      </header>
      <Suspense fallback={<p className="rl-muted rl-mid">Loading…</p>}>
        {canvased ? canvas : middle}
      </Suspense>
      {earlierOpen ? (
        <SlideOver key="earlier" label="Earlier chats" onClose={() => setEarlier(false)}>
          {(slots) => (
            <InsideRelay.Provider value={{ actions: slots.actions, title: slots.title, openAgent: (name) => open({ kind: 'agentEdit', name }), openFile: openFileInside, openChat: showChat }}>
              <PageTitle>Earlier chats</PageTitle>
              <EarlierChats rows={chats} onPick={(id) => (setEarlier(false), open({ kind: 'chat', id }))} old={old.length} onDeleteOld={deleteOld} />
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
      {removing ? (
        <RemoveDrawer
          key={removing}
          bridge={removing === projectId ? bridge : (bridgeTo(removing) ?? bridge)}
          name={projects?.projects.find((row) => row.id === removing)?.name ?? projectName ?? 'this project'}
          onClose={() => setRemoving(null)}
          onDone={(text) => (setRemoving(null), feedback.done(text))}
        />
      ) : null}
      {detail ? (
        <SlideOver key={`detail:${detail.kind}:${'specPath' in detail ? detail.specPath : 'id' in detail ? detail.id : 'runId' in detail ? detail.runId : detail.name}`} label={DETAIL_LABEL[detail.kind]} onClose={() => setDetail(null)}>
          {(slots) => (
            <InsideRelay.Provider value={{ actions: slots.actions, title: slots.title, openAgent: (name) => (setDetail(null), open({ kind: 'agentEdit', name })), openFile: (path, from) => showDetail({ kind: 'file', path, ...from }), openChat: (id) => (setDetail(null), showChat(id)) }}>
              <Suspense fallback={<p className="rl-muted rl-mid">Loading…</p>}>{detailBody}</Suspense>
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
      {panelOf ? (
        <SlideOver key={panelOf.kind === 'slice' ? panelOf.specPath : panelOf.id} label={panelOf.kind === 'slice' ? 'Slice' : 'Milestone'} onClose={() => setPlace(go.unpick)}>
          {(slots) => (
            <InsideRelay.Provider value={{ actions: slots.actions, title: slots.title, openAgent: (name) => open({ kind: 'agentEdit', name }), openFile: openFileInside, openChat: showChat }}>
              {middle}
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
    </InsideRelay.Provider>
  );

  if (narrow) {
    const isMobileWeb = width < 600 && caps.hasMobileNav;
    const showCentre = !hasList || place.opened;
    const mobileTab: 'needs' | 'projects' | 'chat' | null = mobileProjectsOpen
      ? 'projects'
      : every
        ? 'needs'
        : place.section === 'slices'
          ? 'chat'
          : null;
    const firstProjectId = projects?.projects[0]?.id;
    const totalNeeds = totalNeedsAcross || counts.slices || 0;
    return (
      <div className="rl rl-narrow">
        <div className="rl-nhead">
          {projects?.projects.length ? (
            <ProjectSwitch now={projects} onSwitch={(to) => switchTo(to)} onAdd={() => projectsApi()?.add()} onRemove={openRemoving} onAddAgain={(root) => projectsApi()?.addAgain?.(root)} />
          ) : (
            <b>Relay</b>
          )}
          <span className="k-grow" />
          {update?.waiting ? (
            <span className="rl-ver rl-update-wait" role="status">
              {update.waiting}
            </span>
          ) : update ? (
            <Button variant="primary" onClick={() => updateApi()?.install()}>
              Update {update.version}
            </Button>
          ) : null}
          {isMobileWeb ? (
            <Button variant="link" onClick={() => setMobileMenu((open) => !open)} title="All sections (Run, Board, Git, Agents, Knowledge, Terminal, Settings)">
              {mobileMenu ? 'Close' : 'More'}
            </Button>
          ) : !isInApp ? (
            <Button onClick={() => setFull(true)} title="Fill the window with Relay">
              Open full view
            </Button>
          ) : null}
        </div>
        {!isMobileWeb || mobileMenu ? (
          <nav className="rl-rail rl-rail-row" aria-label="Relay sections" onClick={() => isMobileWeb && setMobileMenu(false)}>
            {sectionButtons}
            {caps.hasHostTerminal ? (
              <RailButton icon="terminal" label="Terminal" current={place.section === 'terminal'} onClick={() => setPlace((current) => go.section(current, 'terminal'))} />
            ) : null}
            <RailButton icon="settings" label="Settings" current={place.section === 'settings'} count={counts.settings} onClick={() => setPlace((current) => go.section(current, 'settings'))} />
          </nav>
        ) : null}
        {showCentre ? (
          <main className={centreClass}>
            {centre}
            {sideColumn && !fills ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
            {toast}
          </main>
        ) : (
          <section className="rl-list" aria-label={place.section}>
            {list}
            {toast}
          </section>
        )}
        {isMobileWeb && mobileProjectsOpen ? (
          <SlideOver label="Projects" onClose={() => setMobileProjectsOpen(false)}>
            {() => (
              <div className="k-stack">
                <div className="k-line">
                  <b>Projects</b>
                  <span className="k-grow" />
                  <Button variant="primary" size="sm" onClick={() => (setMobileProjectsOpen(false), projectsApi()?.add())}>
                    Add project
                  </Button>
                </div>
                {(projects?.projects ?? []).map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    className="k-choice"
                    aria-checked={!every && projectId === row.id}
                    onClick={() => (setMobileProjectsOpen(false), switchTo(row.id))}
                  >
                    <span className="k-choice-dot" aria-hidden="true" />
                    <b>{row.name}</b>
                    <span>
                      {row.problem
                        ? row.problem
                        : !row.up
                          ? row.startingPhase || 'Starting…'
                          : row.needs
                            ? `${row.needs} need${row.needs === 1 ? 's' : ''} you`
                            : row.working
                              ? `${row.working} working`
                              : 'Idle'}
                    </span>
                  </button>
                ))}
                {!(projects?.projects.length) ? <p className="rl-muted">No projects yet. Tap Add project above to get started.</p> : null}
              </div>
            )}
          </SlideOver>
        ) : null}
        {isMobileWeb && !keyboardOpen ? (
          <nav className="k-mobile-tabs" aria-label="Relay mobile navigation">
            <button
              type="button"
              className="k-mobile-tab"
              aria-current={mobileTab === 'needs' ? 'page' : undefined}
              onClick={() => (setMobileMenu(false), setMobileProjectsOpen(false), switchTo('all'))}
            >
              <span>
                Needs you{totalNeeds ? <span className="k-mobile-tab-badge"> {totalNeeds}</span> : null}
              </span>
            </button>
            <button
              type="button"
              className="k-mobile-tab"
              aria-current={mobileTab === 'projects' ? 'page' : undefined}
              onClick={() => (setMobileMenu(false), setMobileProjectsOpen((v) => !v))}
            >
              <span>Projects</span>
            </button>
            <button
              type="button"
              className="k-mobile-tab"
              aria-current={mobileTab === 'chat' ? 'page' : undefined}
              onClick={() => (setMobileMenu(false), setMobileProjectsOpen(false), every && firstProjectId ? switchTo(firstProjectId) : setPlace((current) => go.section(current, 'slices')))}
            >
              <span>Chat</span>
            </button>
          </nav>
        ) : null}
        {bar}
        {overlays}
      </div>
    );
  }
  return (
    <div className={`rl${hasList ? (beside ? '' : ' rl-noright') : beside ? ' rl-nolist' : ' rl-wide'}`}>
      <nav className="rl-rail" aria-label="Relay sections">
        {/* (in the app, the sidebar begins with the project it shows, and switches to another or to every project) */}
        {projects?.projects.length ? (
          <ProjectSwitch now={projects} onSwitch={(to) => switchTo(to)} onAdd={() => projectsApi()?.add()} onRemove={openRemoving} onAddAgain={(root) => projectsApi()?.addAgain?.(root)} />
        ) : isInApp && projectName ? (
          <div className="rl-project" title={projectRoot ?? projectName}>
            <span className="rl-av" aria-hidden="true">
              {initialsOf(projectName)}
            </span>
            <span className="rl-project-name">{projectName}</span>
          </div>
        ) : null}
        {sectionButtons}
        <span className="k-grow" />
        {caps.hasServerStatus ? <PreviewSwitcher projectsVersion={projects?.projects.length ?? 0} /> : null}
        {caps.hasHostTerminal ? (
          <RailButton icon="terminal" label="Terminal" current={place.section === 'terminal'} onClick={() => setPlace((current) => go.section(current, 'terminal'))} />
        ) : null}
        <RailButton icon="settings" label="Settings" current={place.section === 'settings'} count={counts.settings} onClick={() => setPlace((current) => go.section(current, 'settings'))} />
        {/* (an update from GitHub, downloaded and checked: said once, here, where the version is; nothing else asks) */}
        {update?.waiting ? (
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
        ) : update ? (
          <button type="button" className="rl-ver rl-update" title={`Relay ${update.version} is ready. Relay waits for its agents to finish the step they are on, restarts, and they carry on.`} onClick={() => updateApi()?.install()}>
            Update to {update.version}
          </button>
        ) : version ? (
          <span className="rl-ver" title={`Relay ${version}`}>
            {isInApp ? `Relay ${version}` : `v${version}`}
          </span>
        ) : null}
      </nav>
      {hasList ? (
        <section className="rl-list" aria-label={place.section}>
          {list}
        </section>
      ) : null}
      <main className={centreClass}>
        {centre}
        {sideColumn && !beside && !fills ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
        {toast}
      </main>
      {sideColumn && beside ? <aside className="rl-right">{sideColumn}</aside> : null}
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
export function commandsOf(input: { entries: SliceEntry[]; chats: { id: string; title: string }[]; go(to: (place: Place) => Place): void; full(): void; narrow: boolean; /** Running in the standalone Relay app: hide VS Code collapse/full-view command. */ inApp?: boolean; /** Only these sections (every project together: not one project's). */ sections?: Section[] }): Command[] {
  return [
    ...input.entries.filter((entry) => entry.group === 'needs' || entry.group === 'active' || entry.group === 'next').map((entry) => ({ label: `Slice ${tagOf(entry.milestone)} · ${entry.n}: ${entry.slice.title}`, hint: entry.slice.line ?? '', icon: 'package', run: () => input.go((place) => go.jump(place, 'slices', { kind: 'slice', specPath: entry.slice.specPath, tab: 'overview' })) })),
    ...input.chats.slice(0, 20).map((chat) => ({ label: `Chat: ${chat.title}`, hint: 'Open', icon: 'comment', run: () => input.go((place) => go.chat(place, chat.id)) })),
    ...[...SECTIONS.filter(([id]) => !input.sections || input.sections.includes(id)), ['settings', 'Settings'] as [Section, string]].map(([id, label]) => ({ label, hint: 'Go to', icon: 'arrow-right', run: () => input.go((place) => go.jump(place, id)) })),
    ...(input.inApp ? [] : [{ label: input.narrow ? 'Open full view' : 'Collapse: put Relay beside your code', hint: 'Window', icon: 'window', run: input.full }]),
  ];
}

export { Num };
// (the shared actions live in ./acts; named here too for what already imports them from the shell)
export { milestoneRow } from './acts';
