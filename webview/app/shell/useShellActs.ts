import { createElement, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { Bridge } from '../bridge';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import type { ProductService } from '../../../src/shared/contracts/product';
import type { GitCommit } from '../../../src/shared/contracts/git';
import type { ReplyLink } from '../../../src/shared/touched';
import { needsCount } from '../../../src/shared/needs';
import type { LinkShown } from '../chat/Exchange';
import type { useHealth } from '../cockpit/Health';
import type { usePlan } from '../cockpit/Plan';
import type { useSetup } from '../cockpit/Setup';
import { ownersOf } from '../next/GitGraph';
import { gitActions, needsDeciding, type useGit } from '../next/GitPanel';
import type { InboxActions } from '../next/Needs';
import type { RoadmapActions } from '../next/Roadmap';
import { useRunning } from '../next/RunControl';
import { useView } from '../views';
import { openDetail, type DetailTarget } from '../kit';
import { feedOf, inboxActs, roadmapActs, sliceActs } from './acts';
import { homeActions, questionOf, sentKeyOf } from './Home';
import { chatRows, deletedSaid, entriesOf, listedKeys, milestoneByRef, oldChats, replyLinkSaid } from './model';
import type { ProductActions } from './Product';
import type { Section } from './shellSections';
import { isProjectRoute } from './routes';
import { SliceCard, useSlice, type SliceActions } from './Slices';
import type { ShellRoute } from './useShellRoute';

/** What the shell reads once and shares with its actions and pages. */
export interface ShellData {
  plan: ReturnType<typeof usePlan>;
  setup: ReturnType<typeof useSetup>;
  health: ReturnType<typeof useHealth>;
  git: ReturnType<typeof useGit>;
  dashboard: RuntimeResult<'dashboard.get'> | undefined;
  proposals: RuntimeResult<'proposals.list'>;
  planned: ReturnType<typeof entriesOf>;
  needs: { key: string }[] & Parameters<typeof needsCount>[0];
  chats: ReturnType<typeof chatRows>;
  ownChat: MutableRefObject<string | undefined>;
  onChat: MutableRefObject<string | undefined>;
  shownIn: Record<string, string>;
  setShownIn: Dispatch<SetStateAction<Record<string, string>>>;
  setNotice: Dispatch<SetStateAction<{ path: string; sessionId?: string } | null>>;
  setReading(reading: boolean): void;
  projectRoot: string | undefined;
}

/** The actions the pages are given (plan, slice, chat, product, Git), and what needs the owner. */
export function useShellActs(bridge: Bridge, r: ShellRoute, d: ShellData) {
  const { feedback, navRef, navigateToRoute, openDrawer, openMilestone, activeProjectId, route, inAllMode, projects } = r;
  const isProject = isProjectRoute(route);
  const { plan, setup, dashboard, planned, needs, ownChat, onChat, setShownIn, setNotice } = d;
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
            openMilestone(next.id);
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
    [openDrawer, openFileDrawer, openMilestone, navigateToRoute],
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
        navigateToRoute(pid ? { kind: 'project', projectId: pid, section: 'settings', tab: 'general' } : { kind: 'globalSettings', tab: 'general' });
      }
    });
    return () => (offChat(), offFile(), offSlice(), offSay(), offSection?.());
  }, [bridge, navigateToRoute, openFileDrawer, showChat]);

  // "Set up this project" was asked for: its steps are under Project Settings
  useEffect(() => {
    if (setup.setup?.open) {
      navigateToRoute(activeProjectId ? { kind: 'project', projectId: activeProjectId, section: 'settings', tab: 'general' } : { kind: 'globalSettings', tab: 'general' });
    }
  }, [setup.setup?.openedAt]);

  const act: InboxActions = useMemo(() => ({ ...inboxActs(bridge, feedback, showChat), openUsage: () => navigateToRoute({ kind: 'subscriptions', subscriptions: { view: 'index' } }) }), [bridge, showChat, navigateToRoute]);
  const roadmap: RoadmapActions = useMemo(() => roadmapActs(bridge, feedback), [bridge]);
  const planActions = { ...plan.actions, openChat: showChat, open: (path: string) => openFileDrawer(path) };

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
    d.setReading(true);
    void bridge.request('usage.refresh', kind ? { runnerKind: kind } : {}).finally(() => d.setReading(false));
  };

  // What needs the owner
  const { entries, others } = useMemo(() => feedOf(plan.plan, dashboard, act, roadmap, openMilestone, { entries: planned, needs }), [plan.plan, dashboard, act, roadmap, openMilestone, planned, needs]);
  const drawn = listedKeys(entries, others).sort().join('\n');
  useEffect(() => {
    if (plan.plan && drawn !== needs.map((need) => need.key).sort().join('\n')) {
      console.error(`Relay: Lead's "Needs you" does not match the list of what needs you.\nDrawn:\n${drawn}\nThe list:\n${needs.map((need) => need.key).sort().join('\n')}`);
    }
  }, [drawn]);

  const old = useMemo(() => oldChats(d.chats, Date.now()), [d.chats]);
  const counts: Partial<Record<Section, number>> = {
    slices: inAllMode ? (projects?.projects ?? []).reduce((sum, row) => sum + (row.needs ?? 0), 0) : needsCount(needs, dashboard),
    knowledge: d.proposals.length,
    git: needsDeciding(d.git).length,
    settings: d.health.report?.now.length ?? 0,
  };

  const entryOf = useCallback((specPath: string) => entries.find((entry) => entry.slice.specPath === specPath), [entries]);
  const projectActions = useMemo(() => homeActions(entries, others, { ...sliceAct, drop: sliceAct.remove, open: (specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' }) }), [entries, others, sliceAct, openDrawer]);
  const [sentNeeds, setSentNeeds] = useState<string[]>([]);
  const currentSentKeys = useMemo(() => projectActions.map(sentKeyOf), [projectActions]);
  const keptSentNeeds = useMemo(() => sentNeeds.filter((key) => currentSentKeys.includes(key)), [sentNeeds, currentSentKeys]);
  useEffect(() => {
    if (keptSentNeeds.length !== sentNeeds.length) {
      setSentNeeds(keptSentNeeds);
    }
  }, [keptSentNeeds, sentNeeds.length]);

  const needDrawerKey = route.drawer?.kind === 'need' && route.kind !== 'all' ? route.drawer.key : undefined;
  const matchedNeedAction = needDrawerKey ? projectActions.find((candidate) => candidate.key === needDrawerKey && !keptSentNeeds.includes(sentKeyOf(candidate))) : undefined;
  const matchedNeedQuestion = matchedNeedAction ? questionOf(matchedNeedAction) : undefined;

  return {
    showChat, openFileDrawer, showDetail, act, roadmap, planActions, running, productServices, productAct, sliceAct, gitAct, readUsage,
    entries, others, old, counts, entryOf, projectActions, setSentNeeds, currentSentKeys, keptSentNeeds, matchedNeedAction, matchedNeedQuestion,
  };
}
export type ShellActs = ReturnType<typeof useShellActs>;

/** The open chat and slice, and what a chat or a page inside Relay is given to open things with (`inside`). */
export function useShellInside(bridge: Bridge, r: ShellRoute, d: ShellData, a: ShellActs) {
  const { feedback, route, inAllMode, activeProjectId, navigateToRoute, navigateToSection, openDrawer, openMilestone } = r;
  const isProject = isProjectRoute(route);
  const { shownIn, setShownIn, setNotice, ownChat, onChat, chats } = d;
  const { entries, entryOf, sliceAct, running, old, showChat, showDetail, openFileDrawer } = a;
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
  const sliceCard = useCallback((specPath: string) => {
    const entry = entries.find((candidate) => candidate.slice.specPath === specPath.replace(/\\/g, '/'));
    return entry ? createElement(SliceCard, { entry, act: latest.current.sliceAct, onOpen: () => openDrawer({ kind: 'slice', specPath: entry.slice.specPath, tab: 'steps' }) }) : null;
  }, [entries, openDrawer, running.view, running.now.state, running.now.target]);

  const chatWith = (name: string) => void bridge.request('agent.chat', { agentName: name, cwd: d.projectRoot ?? '' }).then((answer) => (answer.ok ? showChat(answer.value.id) : feedback.tell(answer)));

  const milestonesNow = d.plan.plan?.milestones;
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
          openMilestone(milestoneId);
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
    [entries, milestonesNow, activeProjectId, openDrawer, openMilestone, navigateToRoute, navigateToSection],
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

  return { chatId, chatSlice, drawerEntry, drawerHistory, deleteOld, chatWith, inside };
}
export type ShellInside = ReturnType<typeof useShellInside>;

/** Which slice or milestone a commit in the Git graph belongs to. */
export function commitOwnerOf(hash: string, graph: GitCommit[], milestones: NonNullable<ShellData['plan']['plan']>['milestones'], a: ShellActs, openDrawer: ShellRoute['openDrawer'], openMilestone: (id: string) => void): { label: string; open(): void } | undefined {
  const owners = ownersOf(
    graph,
    [...a.entries.flatMap((entry) => (entry.slice.record?.mergeCommit ? [{ commit: entry.slice.record.mergeCommit, owner: `slice:${entry.slice.specPath}` }] : [])), ...milestones.flatMap((milestone) => (milestone.record?.mergeCommit ? [{ commit: milestone.record.mergeCommit, owner: `milestone:${milestone.id}` }] : []))],
    milestones.flatMap((milestone) => (milestone.record ? [{ ref: milestone.record.branch, owner: `milestone:${milestone.id}` }] : [])),
  );
  const owner = owners.get(hash);
  if (owner?.startsWith('slice:')) {
    const entry = a.entryOf(owner.slice('slice:'.length));
    return entry ? { label: `Open its slice: ${entry.n} ${entry.slice.title}`, open: () => openDrawer({ kind: 'slice', specPath: entry.slice.specPath, tab: 'overview' }) } : undefined;
  }
  if (owner?.startsWith('milestone:')) {
    const milestone = milestones.find((candidate) => candidate.id === owner.slice('milestone:'.length));
    return milestone ? { label: `Open its milestone: ${milestone.title}`, open: () => openMilestone(milestone.id) } : undefined;
  }
  return undefined;
}

/** The phone's keyboard (the tabs hide while typing) and the app's badge, counting what needs the owner across projects. */
export function useDeviceEffects(caps: { isWeb?: boolean; hasMobileNav?: boolean }, totalNeedsAcross: number, setKeyboardOpen: (open: boolean) => void) {
  // Update Home Screen / Dock PWA app badge with live total Needs-you count across projects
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
}
