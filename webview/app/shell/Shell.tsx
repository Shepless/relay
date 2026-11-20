import { useEffect, useState, type ReactNode } from 'react';
import type { PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { useLive } from '../board/BoardView';
import type { Bridge } from '../bridge';
import { Button, IconButton } from '../Button';
import { ChatView } from '../chat/ChatView';
import { usePending } from '../cockpit/Cockpit';
import { useHealth } from '../cockpit/Health';
import { usePlan } from '../cockpit/Plan';
import { useSetup } from '../cockpit/Setup';
import { subActions } from '../cockpit/Subscriptions';
import { Feedback, useFeedback } from '../feedback';
import { CommandBar, type Command } from '../next/CommandBar';
import { gitActions, gitNeedsRows, gitSubject, needsDeciding, overlapRows, useGit, usePreviews } from '../next/GitPanel';
import { chatNeeds, type InboxActions, type InboxRow } from '../next/Needs';
import type { RoadmapActions } from '../next/Roadmap';
import { RunControl, runActions, useProduct } from '../next/RunControl';
import { subStatus, subsSubject } from '../next/SubsDrawer';
import { useQuery } from '../query';
import { useTeam } from '../team/TeamTab';
import { useNow } from '../ui';
import { AgentList, AgentPage, ChatList, RoadmapSection, SettingsSection, SubjectPage, Suggestions, TopicList, TopicPage } from './Sections';
import { NeedPage, Num, SliceList, SlicePage, SliceSide, useSlice, type SliceActions, type SliceTab } from './Slices';
import { chatRows, deletedSaid, entriesOf, firstSlice, oldChats, worksOn, type SliceEntry } from './model';

export type Section = 'slices' | 'roadmap' | 'chats' | 'agents' | 'usage' | 'knowledge' | 'git' | 'settings';
export const SECTIONS: [Section, string][] = [['slices', 'Slices'], ['roadmap', 'Roadmap'], ['chats', 'Chats'], ['agents', 'Agents'], ['usage', 'Usage'], ['knowledge', 'Knowledge'], ['git', 'Git']];
/** The sections with a list beside what is selected; the rest take the width. */
export const LISTED: Section[] = ['slices', 'chats', 'agents', 'knowledge'];

/** Below this, Relay is beside the code: one column, the sections as a row, an item opening over its list. */
export const NARROW_PX = 860;
/** Below this, a slice's agents, tasks and timeline go under it and not beside it. */
export const SIDE_PX = 1180;

const ICONS: Record<Section | 'plus' | 'collapse', ReactNode> = {
  slices: (
    <>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="M4 7.5l8 4.5 8-4.5M12 12v9" />
    </>
  ),
  roadmap: (
    <>
      <path d="M5 4v16" />
      <path d="M5 5h11l-2 3.5 2 3.5H5" />
    </>
  ),
  chats: <path d="M4 5h16v11H9l-5 4z" />,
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
  settings: (
    <>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  collapse: (
    <>
      <path d="M14 4h6v16h-6z" />
      <path d="M4 12h7M8 9l3 3-3 3" />
    </>
  ),
};

function RailButton({ icon, label, current, count, onClick, extra }: { icon: keyof typeof ICONS; label: string; current?: boolean; count?: number; onClick(): void; extra?: string }) {
  return (
    <button type="button" className={`rl-rb${extra ? ` ${extra}` : ''}`} aria-current={current ? 'page' : undefined} onClick={onClick} title={count ? `${label}: ${count} need${count === 1 ? 's' : ''} you` : label}>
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
    const changed = () => setWidth(window.innerWidth);
    window.addEventListener('resize', changed);
    return () => window.removeEventListener('resize', changed);
  }, []);
  return width;
}

/** What the shell shows: which section, and what is selected in each. Kept apart from how it is drawn, so going somewhere is one change. */
export interface Place {
  section: Section;
  /** The slice shown under Slices (none: the first that needs the owner). */
  slice?: string;
  tab: SliceTab;
  /** Under Slices: something else that needs the owner is shown in the slice's place, by its key. */
  need?: string;
  /** Under Slices: the slice's chat is shown in its place. */
  sliceChat: boolean;
  /** The chat shown under Chats: a session, or 'new'. */
  chat?: string;
  agent?: string;
  /** The topic shown under Knowledge ('' : what agents suggested). */
  topic?: string;
  /** Narrow layout: the selected thing is shown over its list. */
  opened: boolean;
}

export const START: Place = { section: 'slices', tab: 'overview', sliceChat: false, opened: false };

/** Where each thing the owner can ask for leads. */
export const go = {
  section: (place: Place, section: Section): Place => ({ ...place, section, sliceChat: false, opened: false }),
  slice: (place: Place, specPath: string, tab: SliceTab = 'overview'): Place => ({ ...place, section: 'slices', slice: specPath, tab, sliceChat: false, need: undefined, opened: true }),
  /** Something that needs the owner and is not a slice: shown in the middle, with what can be done about it. */
  need: (place: Place, key: string): Place => ({ ...place, section: 'slices', need: key, sliceChat: false, opened: true }),
  tab: (place: Place, tab: SliceTab): Place => ({ ...place, tab }),
  /** A chat, under Chats. */
  chat: (place: Place, sessionId: string): Place => ({ ...place, section: 'chats', chat: sessionId, sliceChat: false, opened: true }),
  /** A slice's own chat, shown in the slice's place with its list and its context kept around it. */
  sliceChat: (place: Place, specPath: string): Place => ({ ...place, section: 'slices', slice: specPath, sliceChat: true, need: undefined, opened: true }),
  newChat: (place: Place): Place => ({ ...place, section: 'chats', chat: 'new', sliceChat: false, opened: true }),
  agent: (place: Place, name: string): Place => ({ ...place, section: 'agents', agent: name, sliceChat: false, opened: true }),
  topic: (place: Place, name: string): Place => ({ ...place, section: 'knowledge', topic: name, opened: true }),
  back: (place: Place): Place => (place.sliceChat ? { ...place, sliceChat: false } : { ...place, opened: false }),
};

/** Relay: the rail, the list of a section, the selected thing, and its context. It fills the window, or sits beside the code. */
export function RelayRoot({ bridge }: { bridge: Bridge; popped?: boolean }) {
  const [place, setPlace] = useState<Place>(START);
  const [showDone, setShowDone] = useState(false);
  const [commanding, setCommanding] = useState(false);
  const [reading, setReading] = useState(false);
  const width = useWidth();
  const narrow = width < NARROW_PX;
  const feedback = useFeedback();
  const dashboard = useLive(bridge, async () => {
    const answer = await bridge.request('dashboard.get', {});
    return answer.ok ? answer.value : undefined;
  }, 400);
  const proposals =
    useLive(bridge, async () => {
      const answer = await bridge.request('proposals.list', {});
      return answer.ok ? answer.value : undefined;
    }, 1500) ?? [];
  const sessions = useQuery(bridge, async () => {
    const answer = await bridge.request('sessions.list', {});
    return answer.ok ? answer.value : undefined;
  }, { tables: ['sessions'], everyMs: 1000 }).value;
  const subs = useQuery(bridge, async () => {
    const answer = await bridge.host('host.subs.get', {});
    return answer.ok ? answer.value : undefined;
  }, { topics: ['subs', 'team'], tables: ['usage_limits', 'sessions'], everyMs: 1000 }).value;
  const knowledge = useQuery(bridge, async () => {
    const answer = await bridge.host('host.knowledge.get', {});
    return answer.ok ? answer.value : undefined;
  }, { topics: ['knowledge', 'team'] }).value;
  const pending = usePending(bridge, dashboard);
  const plan = usePlan(bridge);
  const setup = useSetup(bridge);
  const health = useHealth(bridge);
  const team = useTeam(bridge);
  const git = useGit(bridge);
  const previews = usePreviews(bridge);
  const product = useProduct(bridge);
  const now = useNow(true, 20_000);

  const entries = entriesOf(plan.plan);
  const selected = entries.find((entry) => entry.slice.specPath === place.slice) ?? entries.find((entry) => entry.slice.specPath === firstSlice(entries));
  const { history, job } = useSlice(bridge, place.section === 'slices' ? selected : undefined);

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
  // A chat the host started for something done here (planning a roadmap, working out how to run the product) is shown here
  const showChat = (sessionId: string) => setPlace((current) => go.chat(current, sessionId));
  useEffect(() => {
    void bridge.host('host.window.get', {}).then((answer) => answer.ok && answer.value.show && showChat(answer.value.show));
    return bridge.onShow(showChat);
  }, [bridge]);
  // "Set up this project" was asked for: its steps are under Settings
  useEffect(() => {
    if (setup.setup?.open) {
      setPlace((current) => go.section(current, 'settings'));
    }
  }, [setup.setup?.openedAt]);

  const told = (answer: Parameters<typeof feedback.tell>[0], done?: string) => (feedback.tell(answer, done), pending.refresh());
  const act: InboxActions = {
    openChat: showChat,
    answer: (need, optionId) => void bridge.request('session.answer', { sessionId: need.sessionId, questionId: need.questionId as string, answer: { optionId } }).then((answer) => told(answer)),
    decide: (need, option) => void bridge.request('gate.resolve', { gateId: need.gateId as string, resolution: option }).then((answer) => told(answer)),
    carryOn: (need) => void bridge.request('session.resume', { sessionId: need.sessionId }).then((answer) => told(answer)),
    markDone: (sessionId) => void bridge.request('session.setDone', { sessionId, done: true }).then((answer) => told(answer)),
    keepAll: (sessionId) => void bridge.request('session.keep', { sessionId }).then((answer) => told(answer, 'Kept.')),
    // (a job's work goes in the one safe way: combined with the project as it is now, tested, then added)
    addCopy: (worktree) => {
      feedback.done('Adding it: combined with your project as it is now, and tested first…');
      void (worktree.runId ? bridge.request('run.land', { runId: worktree.runId }) : bridge.request('worktree.merge', { worktreeId: worktree.id, message: "Add a Relay job's changes" })).then((answer) => {
        const result = answer.ok ? (answer.value as { state?: string; text?: string; files?: string[] }) : undefined;
        if (result?.state && result.state !== 'added' && result.state !== 'nothing' && 'text' in result) {
          feedback.fail(addedNot(result));
          pending.refresh();
          return;
        }
        told(answer, result?.state === 'nothing' ? 'There was nothing to add.' : 'Added to your project.');
      });
    },
    discardCopy: (worktree) => void bridge.request('worktree.remove', { worktreeId: worktree.id, discard: true }).then((answer) => told(answer, 'Thrown away.')),
    openCopyFile: (worktree, path) => void bridge.host('host.openFile', { path: `${worktree.path}/${path}` }).then((answer) => feedback.tell(answer)),
  };
  const roadmap: RoadmapActions = {
    retry: (specPath) => void bridge.host('host.plan.retry', { specPath }).then((answer) => feedback.tell(answer, 'Trying again.')),
    retryMilestone: (id) => void bridge.host('host.plan.retryMilestone', { id }).then((answer) => feedback.tell(answer, 'Merging it again.')),
    commitFirst: () => void bridge.host('host.plan.commitFirst', {}).then((answer) => feedback.tell(answer)),
  };
  // (the plan's own actions, with chats opened here and not in a tab)
  const planActions = { ...plan.actions, openChat: showChat };
  const sliceAct: SliceActions = {
    build: (specPath) => plan.actions.build(specPath, false),
    // Agreeing a plan starts its build, when nothing stands in the way of building it now
    agree: (specPath) =>
      void bridge.host('host.plan.agree', { specPath }).then(async (agreed) => {
        if (!agreed.ok || agreed.value.problem) {
          feedback.tell(agreed);
          return;
        }
        const built = await bridge.host('host.plan.build', { specPath, agree: false });
        const problem = built.ok ? built.value.problem : null;
        feedback.done(problem ? `Plan agreed. It is not being built yet: ${problem}` : built.ok ? 'Plan agreed. Building has started.' : 'Plan agreed.');
      }),
    retry: roadmap.retry,
    // (its own chat, in its place: the list and its agents, tasks and timeline stay around it)
    openChat: (sessionId) => setPlace((current) => (selected && (selected.slice.chatId ?? selected.slice.sessionId) === sessionId ? go.sliceChat(current, selected.slice.specPath) : go.chat(current, sessionId))),
    openFile: (path) => plan.actions.open(path),
    openAgent: (name) => setPlace((current) => go.agent(current, name)),
  };
  const gitAct = gitActions(bridge, feedback.tell, () => setPlace((current) => go.section(current, 'git')));
  const readUsage = (kind?: string) => {
    setReading(true);
    void bridge.request('usage.refresh', kind ? { runnerKind: kind } : {}).finally(() => setReading(false));
  };

  // What needs the owner that is not a slice: a milestone that could not be merged, what chats ask, edits that overlap a job's work, a stash left behind
  const sliceRuns = new Set(entries.map((entry) => entry.slice.record?.runId).filter((id): id is string => !!id));
  const milestoneRows: InboxRow[] = (plan.plan?.milestones ?? []).filter((milestone) => milestone.record?.state === 'failed').map((milestone) => milestoneRow(milestone, roadmap));
  const chatRowsNeeding = chatNeeds({ dashboard, chats: pending.chats, copies: pending.copies, sliceRuns }, act);
  const others: InboxRow[] = [
    ...milestoneRows,
    ...chatRowsNeeding,
    ...overlapRows(previews, plan.plan, { combine: (specPath) => plan.actions.fixLanding?.(specPath), show: (worktreeId, path) => void bridge.host('host.git.showOverlap', { worktreeId, path }).then((answer) => feedback.tell(answer)), openSlice: (specPath) => setPlace((current) => go.slice(current, specPath)) }),
    ...gitNeedsRows(git, gitAct),
  ];
  // (one that was dealt with is gone from the list, and the slice is shown again)
  const openNeed = place.section === 'slices' ? others.find((row) => row.key === place.need) : undefined;
  const chats = chatRows(sessions ?? [], entries, dashboard);
  const old = oldChats(chats, now);
  const todo = setup.setup?.root && !setup.setup.hidden ? setup.setup.items.filter((item) => item.state === 'todo').length : 0;
  const counts: Partial<Record<Section, number>> = {
    slices: entries.filter((entry) => entry.group === 'needs').length + milestoneRows.length,
    chats: chats.filter((row) => row.state === 'needs').length,
    usage: (subs ?? []).filter((sub) => subStatus(sub) === 'needs' || subStatus(sub) === 'prob').length,
    knowledge: proposals.length,
    git: needsDeciding(git).length,
    settings: todo + (health.report?.now.length ?? 0),
  };

  const agents = team?.agents ?? [];
  const agent = agents.find((candidate) => candidate.name === place.agent) ?? agents[0];
  const topics = knowledge?.topics ?? [];
  const topic = place.topic === '' ? undefined : (topics.find((candidate) => candidate.name === place.topic) ?? (proposals.length ? undefined : topics[0]));
  const chat = place.section === 'slices' ? (place.sliceChat && !openNeed ? (selected?.slice.chatId ?? selected?.slice.sessionId ?? undefined) : undefined) : place.chat;
  const chatSlice = place.section === 'chats' ? chats.find((row) => row.id === place.chat)?.slice : undefined;
  const sideEntry = place.section === 'slices' ? (openNeed ? undefined : selected) : chatSlice;
  const side = useSlice(bridge, place.section === 'chats' ? chatSlice : undefined);
  const deleteOld = () =>
    void bridge.host('host.deleteChats', { sessionIds: old }).then((answer) => {
      const said = answer.ok ? deletedSaid(answer.value) : { text: 'The chats could not be deleted.', bad: true };
      if (said) {
        (said.bad ? feedback.fail : feedback.done)(said.text);
      }
    });

  const hasList = LISTED.includes(place.section);
  const list =
    place.section === 'slices' ? (
      <SliceList
        entries={entries}
        selected={selected?.slice.specPath}
        onPick={(specPath) => setPlace((current) => go.slice(current, specPath))}
        showDone={showDone}
        onShowDone={setShowDone}
        top={<RunControl view={product} actions={runActions(bridge, feedback.tell)} />}
        others={others}
        need={openNeed?.key}
        onNeed={(key) => setPlace((current) => go.need(current, key))}
        now={now}
        empty={plan.plan && !plan.plan.hasRoadmap ? <NoRoadmap planning={plan.plan.planning} onPlan={plan.actions.planRoadmap} onChat={showChat} /> : null}
      />
    ) : place.section === 'chats' ? (
      <ChatList rows={chats} selected={place.chat} onPick={(id) => setPlace((current) => ({ ...current, chat: id, opened: true }))} onNew={() => setPlace(go.newChat)} now={now} old={old.length} onDeleteOld={deleteOld} />
    ) : place.section === 'agents' ? (
      <AgentList agents={agents} dashboard={dashboard} selected={agent?.name} onPick={(name) => setPlace((current) => go.agent(current, name))} onNew={() => void bridge.host('host.openAgent', {})} onMap={() => void bridge.host('host.team.map', {})} />
    ) : place.section === 'knowledge' ? (
      <TopicList topics={topics} selected={topic ? topic.name : proposals.length ? '' : undefined} onPick={(name) => setPlace((current) => go.topic(current, name))} onNew={() => void bridge.host('host.knowledge.create', {})} suggestions={proposals.length} />
    ) : null;

  const chatView = (sessionId: string | undefined, back?: ReactNode) => (
    <div className="rl-chat">
      <div className="rl-top">
        {back}
        <span className="rl-grow" />
        {sessionId ? (
          <>
            <Button variant="link" onClick={() => void bridge.host('host.openChat', { sessionId })}>
              Open in a tab
            </Button>
            <Button variant="link" onClick={() => void bridge.host('host.deleteChat', { sessionId }).then((answer) => (feedback.tell(answer), answer.ok && answer.value.deleted && setPlace((current) => ({ ...current, chat: undefined, sliceChat: false, opened: false }))))}>
              Delete
            </Button>
          </>
        ) : null}
      </div>
      <div className="rl-chat-body">
        <ChatView key={sessionId ?? 'new'} bridge={bridge} sessionId={sessionId} inside={{ started: (id) => setPlace((current) => ({ ...current, section: 'chats', chat: id })), openChat: showChat }} />
      </div>
    </div>
  );

  let centre: ReactNode;
  if (place.section === 'slices') {
    centre = openNeed ? (
      <NeedPage bridge={bridge} row={openNeed} />
    ) : !selected ? (
      <p className="rl-muted rl-mid">{plan.plan ? (plan.plan.hasRoadmap ? 'This roadmap has no slices yet. Milestones are broken into slices on the Roadmap.' : 'No roadmap yet. New chat starts one with Lead.') : 'Loading…'}</p>
    ) : chat ? (
      chatView(
        chat,
        <button type="button" className="rl-link" onClick={() => setPlace(go.back)}>
          ← {selected.n} {selected.slice.title}
        </button>,
      )
    ) : (
      <SlicePage bridge={bridge} entry={selected} tab={place.tab} onTab={(tab) => setPlace((current) => go.tab(current, tab))} act={sliceAct} history={history} job={job} now={now} />
    );
  } else if (place.section === 'roadmap') {
    centre = <RoadmapSection plan={plan.plan} actions={planActions} more={roadmap} onSlice={(slice: PlanSlice, _milestone: PlanMilestone) => setPlace((current) => go.slice(current, slice.specPath, slice.hasSpec && !slice.record && (slice.status === 'draft' || slice.status === 'drifted') ? 'plan' : 'overview'))} />;
  } else if (place.section === 'chats') {
    centre = place.chat ? (
      chatView(
        place.chat === 'new' ? undefined : place.chat,
        chatSlice ? (
          <button type="button" className="rl-link" onClick={() => setPlace((current) => go.slice(current, chatSlice.slice.specPath))}>
            ← {chatSlice.n} {chatSlice.slice.title}
          </button>
        ) : undefined,
      )
    ) : (
      <p className="rl-muted rl-mid">Pick a chat, or start a new one.</p>
    );
  } else if (place.section === 'agents') {
    centre = agent ? (
      <AgentPage agent={agent} working={worksOn(dashboard, agent.name)} onEdit={() => void bridge.host('host.openAgent', { name: agent.name })} onMap={() => void bridge.host('host.team.map', { name: agent.name })} />
    ) : (
      <p className="rl-muted rl-mid">{team ? 'No agents yet.' : 'Loading…'}</p>
    );
  } else if (place.section === 'usage') {
    centre = <SubjectPage subject={{ ...subsSubject({ subs, now, reading, actions: subActions(bridge, readUsage), add: () => void bridge.host('host.subs.add', {}).then((answer) => feedback.tell(answer)), readAll: () => readUsage() }), kind: 'The AI tools Relay runs agents on, and how much of each allowance is used', title: 'Usage' }} />;
  } else if (place.section === 'knowledge') {
    const resolve = (id: string, accept: boolean) => void bridge.request('proposals.resolve', { id, accept }).then((answer) => told(answer));
    centre = topic ? (
      <TopicPage
        topic={topic}
        onOpen={() => void bridge.host('host.openTopic', { name: topic.name })}
        onCheck={() => void bridge.host('host.knowledge.refresh', { name: topic.name, kind: 'quick' }).then((answer) => feedback.tell(answer, 'A quick check has started.'))}
        onResearch={() => void bridge.host('host.knowledge.refresh', { name: topic.name, kind: 'deep' }).then((answer) => feedback.tell(answer, 'Deep research has started.'))}
      />
    ) : proposals.length ? (
      <Suggestions proposals={proposals} onResolve={resolve} />
    ) : (
      <p className="rl-muted rl-mid">{knowledge ? 'No knowledge yet. A topic is what agents are told about a part of the project.' : 'Loading…'}</p>
    );
  } else if (place.section === 'git') {
    const subject = gitSubject(git, gitAct, now);
    centre = <SubjectPage subject={{ ...subject, title: 'Git activity', kind: git?.branch ? `What Relay did with git in this project, on ${git.branch}` : 'What Relay did with git in this project' }} />;
  } else {
    centre = <SettingsSection bridge={bridge} setup={setup.setup} health={health.report} onSetupFix={setup.fix} onSetupHide={setup.hide} onCopyHealth={health.copy} onClearHealth={health.clear} />;
  }

  const isChat = place.section === 'slices' ? !!chat && !!selected : place.section === 'chats' && !!place.chat;
  const sideData = place.section === 'slices' ? { history, job } : side;
  const hasSide = !!sideEntry && !(place.section === 'chats' && !place.chat);
  const sideColumn = hasSide && sideEntry ? <SliceSide entry={sideEntry} history={sideData.history} job={sideData.job} now={now} onAgent={(name) => setPlace((current) => go.agent(current, name))} /> : null;
  const beside = hasSide && width >= SIDE_PX;
  const asking = plan.asking ? (
    <div className="rl-box" role="alert">
      <span>{plan.asking.why === 'drifted' ? 'This plan changed after it was agreed. Agents build exactly what an agreed plan says.' : 'This plan is not agreed yet. Agents build exactly what an agreed plan says.'}</span>
      <div className="rl-row">
        <Button variant="primary" onClick={() => plan.actions.build((plan.asking as { specPath: string }).specPath, true)}>
          Agree it and build
        </Button>
        <Button onClick={() => plan.actions.cancel?.()}>Not now</Button>
      </div>
    </div>
  ) : null;
  const said = feedback.said ?? plan.said ?? setup.said;
  const toast = said ? (
    <div className="rl-toast" role={said.bad ? 'alert' : 'status'}>
      <Feedback said={said} />
      <IconButton icon="close" label="Close" onClick={feedback.clear} />
    </div>
  ) : null;
  const setFull = (full: boolean) => void bridge.host('host.window.full', { full }).then((answer) => feedback.tell(answer));
  const commands = commandsOf({ entries, chats, go: (to) => setPlace(to), newChat: () => setPlace(go.newChat), full: narrow ? () => setFull(true) : () => setFull(false), narrow });
  const sectionButtons = (
    <>
      {SECTIONS.map(([id, label]) => (
        <RailButton key={id} icon={id} label={label} current={place.section === id} count={counts[id]} onClick={() => setPlace((current) => go.section(current, id))} />
      ))}
    </>
  );
  const bar = <CommandBar open={commanding} onClose={() => setCommanding(false)} commands={commands} />;

  if (narrow) {
    const showCentre = !hasList || place.opened;
    return (
      <div className="rl rl-narrow">
        <div className="rl-nhead">
          <b>Relay</b>
          <span className="rl-grow" />
          <Button variant="primary" onClick={() => setPlace(go.newChat)}>
            New chat
          </Button>
          <Button onClick={() => setFull(true)} title="Fill the window with Relay">
            Open full view
          </Button>
        </div>
        <nav className="rl-rail rl-rail-row" aria-label="Relay sections">
          {sectionButtons}
          <RailButton icon="settings" label="Settings" current={place.section === 'settings'} count={counts.settings} onClick={() => setPlace((current) => go.section(current, 'settings'))} />
        </nav>
        {showCentre ? (
          <main className={`rl-centre${isChat ? ' rl-centre-chat' : ''}`}>
            {/* (a slice's chat has its own way back, to the slice) */}
            {hasList && !(place.section === 'slices' && isChat) ? (
              <button type="button" className="rl-link" onClick={() => setPlace((current) => ({ ...current, opened: false, sliceChat: false }))}>
                ← Back to the list
              </button>
            ) : null}
            {asking}
            {centre}
            {sideColumn && !isChat ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
            {toast}
          </main>
        ) : (
          <section className="rl-list" aria-label={place.section}>
            {list}
            {toast}
          </section>
        )}
        {bar}
      </div>
    );
  }
  return (
    <div className={`rl${hasList ? (beside ? '' : ' rl-noright') : ' rl-wide'}`}>
      <nav className="rl-rail" aria-label="Relay sections">
        <RailButton icon="plus" label="New chat" extra="rl-new" onClick={() => setPlace(go.newChat)} />
        {sectionButtons}
        <span className="rl-grow" />
        <RailButton icon="collapse" label="Collapse" onClick={() => setFull(false)} />
        <RailButton icon="settings" label="Settings" current={place.section === 'settings'} count={counts.settings} onClick={() => setPlace((current) => go.section(current, 'settings'))} />
      </nav>
      {hasList ? (
        <section className="rl-list" aria-label={place.section}>
          {list}
        </section>
      ) : null}
      <main className={`rl-centre${isChat ? ' rl-centre-chat' : ''}`}>
        {asking}
        {centre}
        {sideColumn && !beside && !isChat ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
        {toast}
      </main>
      {sideColumn && beside ? <aside className="rl-right">{sideColumn}</aside> : null}
      {bar}
    </div>
  );
}

function NoRoadmap({ planning, onPlan, onChat }: { planning: string | null; onPlan(): void; onChat(sessionId: string): void }) {
  return (
    <div className="rl-box">
      <b>This project has no roadmap yet.</b>
      <span className="rl-muted">Lead asks what you want it to do next, then writes the milestones and their slices.</span>
      <div className="rl-row">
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

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

/** A milestone whose slices are all done but which could not be merged: why, with the one step (commit first, or retry). */
export function milestoneRow(milestone: PlanMilestone, act: Pick<RoadmapActions, 'retryMilestone' | 'commitFirst'>): InboxRow {
  const commit = /^commit first\b/i.test(milestone.record?.reason ?? '');
  return {
    key: `milestone:${milestone.id}`,
    status: commit ? 'needs' : 'prob',
    title: commit ? `${milestone.title} is ready to merge: commit first` : `${milestone.title} could not be merged`,
    meta: sentence(milestone.record?.reason ?? 'it could not be merged'),
    actions: commit ? [{ label: 'Commit and carry on', run: act.commitFirst }] : [{ label: 'Retry', run: () => act.retryMilestone(milestone.id) }],
  };
}

/** What the command bar offers: the slices and chats to open, then where to go. */
export function commandsOf(input: { entries: SliceEntry[]; chats: { id: string; title: string }[]; go(to: (place: Place) => Place): void; newChat(): void; full(): void; narrow: boolean }): Command[] {
  return [
    { label: 'New chat', hint: 'Chat', icon: 'add', run: input.newChat },
    ...input.entries.filter((entry) => entry.group === 'needs' || entry.group === 'active' || entry.group === 'next').map((entry) => ({ label: `Slice ${entry.n}: ${entry.slice.title}`, hint: entry.slice.line ?? '', icon: 'package', run: () => input.go((place) => go.slice(place, entry.slice.specPath)) })),
    ...input.chats.slice(0, 20).map((chat) => ({ label: `Chat: ${chat.title}`, hint: 'Open', icon: 'comment', run: () => input.go((place) => go.chat(place, chat.id)) })),
    ...[...SECTIONS, ['settings', 'Settings'] as [Section, string]].map(([id, label]) => ({ label, hint: 'Go to', icon: 'arrow-right', run: () => input.go((place) => go.section(place, id)) })),
    { label: input.narrow ? 'Open full view' : 'Collapse: put Relay beside your code', hint: 'Window', icon: 'window', run: input.full },
  ];
}

/** Why a job's work was not added, in one message that names the files concerned. */
export function addedNot(result: { state?: string; text?: string; files?: string[] }): string {
  const files = (result.files ?? []).join(', ');
  if (result.state === 'clash') {
    return `It was not added: it clashes with newer work in ${files || 'files added since'}.`;
  }
  if (result.state === 'tests_failed') {
    return 'It was not added: the tests fail once it is combined with your project.';
  }
  return `It was not added${files ? ` because of ${files}` : ''}. ${result.text ?? ''}`.trim();
}

export { Num };
