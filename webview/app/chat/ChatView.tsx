import { CHAT_WORD, chatStanding } from '../../../src/shared/needs';
import { Button, IconButton } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { Menu, memoryPercent, type DetailTarget } from '../kit';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { fileLink, isWebLink } from '../links';
import { Feedback, useFeedback } from '../feedback';
import type { WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Bridge } from '../bridge';
import { chatTitle } from '../../../src/shared/title';
import { JobGraph } from '../board/JobGraph';
import { Icon, TitleEdit } from '../ui';
import { Composer, toolChoices, type RunnerOptionView } from './Composer';
import type { Team } from '../../../src/shared/contracts/team';
import { TurnView, type WorkerView } from './Items';
import { buildTranscript, chatStatus, exchangesOf, readHelping, withOpenQuestionsLast, type Helping } from './model';
import { ExchangeView, type ExchangeActions } from './Exchange';
import { liveCaughtUp, mergeTranscript, placeDelta, withLive, type Kept, type LiveText } from './transcript';
import { stepTitle } from '../../../src/shared/steps';
import { markOpened } from './HelpersPill';
import { chatCacheOf, touchDraft, touchLru } from './chatCaches';
import { JobStrip, NowStrip } from './JobStrip';
import { Outline, outlineOf } from './Outline';
import { NO_HELP, SHOWN, Start, latest } from './StartForm';

// (moved to files of their own; re-exported so every import of them from here still works)
export { chatCacheOf } from './chatCaches';
export { JobStrip, NowStrip } from './JobStrip';
export { Outline, outlineOf, type OutlineEntry } from './Outline';
export { SHOWN, StartForm, latest } from './StartForm';

/** What a chat shown inside Relay's own window hands back to Relay: nothing it links to opens a tab of its own. */
export interface ChatInside {
  /** A new chat became this one. */
  started(sessionId: string): void;
  openChat(sessionId: string): void;
  openJob(runId: string): void;
  openFile(path: string, from: { cwd?: string; line?: number; sessionId?: string }): void;
  /** A slice's page, by its plan's path; and the slice a job builds, by the job. */
  openSlice?(specPath: string): void;
  openSliceOfRun?(runId: string): void;
  /** A slice started from a chat, as its card in the reply (stage 2, B.3). */
  sliceCard?(specPath: string): ReactNode;
  /** A link under a reply, as it reads now (see `ExchangeActions.linkOf`). */
  linkOf?: ExchangeActions['linkOf'];
  /** Agents, where a note from Relay about agent files leads. */
  openAgents?(): void;
  /**
   * The one route to a thing's detail (kit/Detail.tsx): the drawer, or the Viewer for a file. `openSlice`, `openJob`,
   * `openFile` and `openSliceOfRun` above go through it; nothing in a chat opens a dialog of its own for detail.
   */
  openDetail?(target: DetailTarget): void;
}

/** The AI tools by the names the owner knows them by, for the chip beside the message box. */
const TOOL_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', gemini: 'Gemini CLI', opencode: 'OpenCode', cursor: 'Cursor' };

/** Initial exchanges rendered in-app before "Show earlier messages" (keeps long chats crisp at <15 ms mount). */
const INITIAL_EXCHANGES = 35;

/**
 * One chat. Everything it shows is a query result; change events only tell it when to ask again. Drawn again only
 * for what is its own (its chat, what it reads, what Relay's window hands it): the window around it being drawn
 * again, for anything else, does not draw the chat.
 */
export const ChatView = memo(function ChatView({ bridge, sessionId: initial, embedded = false, inside, project = false, projectId }: { bridge: Bridge; sessionId: string | undefined; embedded?: boolean; /** Shown inside Relay's own window, not in a tab of its own: Relay is told which chat a new one became, and opens other chats itself. */ inside?: ChatInside; /** The project's own chat, on the Project page: it has no name of its own, and nothing to rename or delete. */ project?: boolean; /** Active project id, used for chunked file uploads on question cards and the chat composer. */ projectId?: string }) {
  // Beside this chat, in the same window: the job as a whole ('job'), or one helper's own chat (its session id)
  // (renaming is under More: the name being typed, while it is)
  const [renaming, setRenaming] = useState<string | undefined>();
  // (a message waiting to be sent, taken back to be edited: its text, back in the message box)
  const [putBack, setPutBack] = useState<{ text: string; at: number } | undefined>();
  const [pane, setPane] = useState<string | undefined>();
  const [narrow, setNarrow] = useState(false);
  // (the step last picked in the job strip: several runs of the tests all open the job, only that one shows as chosen)
  const [picked, setPicked] = useState<string | undefined>();
  // (a helper's chat shown beside another is read until the user chooses to step in)
  const [speaking, setSpeaking] = useState(!embedded);
  const frame = useRef<HTMLDivElement>(null);
  const [sessionId, setSessionId] = useState(initial);
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial !== prevInitial) {
    setPrevInitial(initial);
    setSessionId(initial);
  }
  const cacheKey = sessionId ? `${sessionId}:${inside ? 'slim' : 'full'}` : undefined;
  const cachedInitial = cacheKey ? chatCacheOf(bridge).transcripts.get(cacheKey) : undefined;
  const cachedScroll = sessionId ? chatCacheOf(bridge).scrolls.get(sessionId) : undefined;
  const [data, setData] = useState<Kept | undefined>(cachedInitial);
  const [missing, setMissing] = useState(false);
  // Who helps in this chat: read together and kept as one, so a reading that says nothing new draws nothing
  const [help, setHelp] = useState<Helping>(() => (sessionId ? chatCacheOf(bridge).helps.get(sessionId) : undefined) ?? NO_HELP);
  const [prevSessionId, setPrevSessionId] = useState(sessionId);
  if (sessionId !== prevSessionId) {
    setPrevSessionId(sessionId);
    setData(cachedInitial);
    setMissing(false);
    setPutBack(undefined);
    setPane(undefined);
    setRenaming(undefined);
    setHelp((sessionId ? chatCacheOf(bridge).helps.get(sessionId) : undefined) ?? NO_HELP);
  }
  const { work, job } = help;
  const workers = useMemo(() => new Map<string, WorkerView>(help.workers.map((worker) => [worker.dispatchId, worker])), [help.workers]);
  // (how the last thing done here went, shown above the message box)
  const feedback = useFeedback();
  const [icons, setIcons] = useState<Map<string, string>>(() => chatCacheOf(bridge).icons ?? new Map());
  useEffect(() => {
    let active = true;
    let gen = 0;
    const readIcons = () => {
      const myGen = ++gen;
      void bridge.request('agents.list', {}).then((answer) => {
        if (!active || myGen !== gen || !answer.ok) {
          return;
        }
        const nextIcons = new Map(answer.value.flatMap((agent) => (agent.icon ? [[agent.name, agent.icon] as const] : [])));
        chatCacheOf(bridge).icons = nextIcons;
        setIcons(nextIcons);
      });
    };
    const cache = chatCacheOf(bridge);
    if (cache.icons) {
      setIcons(cache.icons);
    } else {
      readIcons();
    }
    const off = bridge.on('team', readIcons);
    return () => {
      active = false;
      off();
    };
  }, [bridge]);
  // (the team, for the AI tools a chat can be moved to in its picker; read again when the team or Subscriptions change)
  const [team, setTeam] = useState<Team | undefined>(() => chatCacheOf(bridge).team);
  useEffect(() => {
    let active = true;
    let gen = 0;
    const read = () => {
      const myGen = ++gen;
      void bridge.host('host.team.get', {}).then((answer) => {
        if (!active || myGen !== gen || !answer.ok) {
          return;
        }
        chatCacheOf(bridge).team = answer.value;
        setTeam(answer.value);
      });
    };
    const cache = chatCacheOf(bridge);
    if (cache.team) {
      setTeam(cache.team);
    } else {
      read();
    }
    const off = bridge.on(['team', 'subs'], read);
    return () => {
      active = false;
      off();
    };
  }, [bridge]);
  const scroller = useRef<HTMLDivElement>(null);
  /** The chat that was last put at its end on being opened. */
  const shownFor = useRef<string | undefined>(undefined);
  // A long chat draws its latest replies only, so each streamed word does not redraw thousands of entries
  const defaultShown = inside ? INITIAL_EXCHANGES : SHOWN;
  const [shown, setShown] = useState(defaultShown);
  useEffect(() => setShown(defaultShown), [sessionId, defaultShown]);
  // The chats helping in this one, for telling their events from everyone else's
  const helperIds = useRef(new Set<string>());
  // Questions already answered from here: a second click on the same answer is not sent again
  const answered = useRef(new Set<string>());
  const stick = useRef(cachedScroll ? cachedScroll.stick : true);

  // What is held of this chat: read whole when it is opened, then only what was written since (transcript.ts)
  const kept = useRef<Kept | undefined>(cachedInitial);
  const lastSessionRef = useRef(sessionId);
  if (lastSessionRef.current !== sessionId) {
    lastSessionRef.current = sessionId;
    kept.current = cachedInitial;
    shownFor.current = undefined;
    stick.current = cachedScroll ? cachedScroll.stick : true;
  }
  const loadGen = useRef(0);
  const load = useCallback(async (whole = false): Promise<void> => {
    if (!sessionId) {
      return;
    }
    const gen = ++loadGen.current;
    const held = !whole && kept.current?.session.id === sessionId ? kept.current : undefined;
    // (Relay's own window draws a step as one line: it asks for steps without what each tool was given and gave back)
    const answer = await bridge.request('session.transcript', { sessionId, ...(inside ? { slim: true } : {}), ...(held ? { afterUpdatedAt: held.newest } : {}) });
    if (gen !== loadGen.current) {
      return;
    }
    if (!answer.ok) {
      if (answer.error.code === 'not_found') {
        setMissing(true);
      }
      return;
    }
    // (put onto what is held now, which may be newer than when this was asked; a whole reading still keeps the
    // objects that did not change)
    const next = mergeTranscript(kept.current?.session.id === sessionId ? kept.current : undefined, answer.value, !held);
    if (!next) {
      // What is held does not add up to the chat the engine has: read it whole
      return load(true);
    }
    kept.current = next;
    touchLru(chatCacheOf(bridge).transcripts, `${sessionId}:${inside ? 'slim' : 'full'}`, next);
    liveCaughtUp(live.current, next);
    setData(next);
  }, [bridge, sessionId, !inside]);

  // A reply as it is written: its words come on the live line the moment its AI tool sends them, and are drawn
  // throttled (~66ms) on top of what is held, ahead of the store (transcript.ts, `withLive`). Nothing is read for them
  const live = useRef(new Map<string, LiveText>());
  const [liveAt, setLiveAt] = useState(0);
  useEffect(() => {
    live.current = new Map();
    setLiveAt(0);
    if (!sessionId || !bridge.onStream) {
      return;
    }
    let frame = 0;
    let timer = 0;
    let lastDraw = 0;
    const draw = () => {
      frame = 0;
      lastDraw = Date.now();
      setLiveAt((at) => at + 1);
    };
    const off = bridge.onStream((delta) => {
      if (delta.sessionId !== sessionId || !placeDelta(live.current, delta, kept.current?.session.id === sessionId ? kept.current.byId.get(delta.itemId) : undefined)) {
        return;
      }
      if (frame || timer) {
        return;
      }
      const wait = 66 - (Date.now() - lastDraw);
      if (wait <= 0) {
        frame = requestAnimationFrame(draw);
      } else {
        timer = window.setTimeout(() => {
          timer = 0;
          frame = requestAnimationFrame(draw);
        }, wait);
      }
    });
    return () => {
      off();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [bridge, sessionId]);
  const shownData = useMemo(() => (data ? withLive(data, live.current) : data), [data, liveAt]);
  // A helper's chat being looked at is opened: once it is finished it no longer keeps its lead's helpers pill up
  const helperOf = data?.session.parentSessionId;
  useEffect(() => (helperOf && sessionId ? markOpened(sessionId) : undefined), [helperOf, sessionId]);


  const loadWorkers = useCallback(async () => {
    if (sessionId) {
      // (the job is for the strip under the title of a chat in a tab of its own: Relay's own window draws none)
      const update = await readHelping(bridge, sessionId, !embedded && !inside);
      setHelp((before) => {
        const next = update(before);
        touchLru(chatCacheOf(bridge).helps, sessionId, next);
        return next;
      });
    }
  }, [bridge, sessionId, embedded, !inside]);

  useEffect(() => {
    void load();
    void loadWorkers();
    if (!sessionId) {
      return;
    }
    // (a chat shown beside another is a guest in that tab: the tab stays the main chat's)
    if (!embedded && !inside) {
      bridge.showing(sessionId);
    }
    // Many events arrive while an answer streams; one query per frame answers them all
    let frame = 0;
    let workerFrame = 0;
    const streaming = !!bridge.onStream;
    const off = bridge.onChanges((events) => {
      // A worker's progress shows in this chat too: its rows carry its run or its own session, not this one
      // (only its own helpers or unscoped job events: another chat streaming in another tab is none of this one's business)
      const affectsWorkers = events.some((event) => {
        if (event.table === 'dispatches' || event.table === 'tasks' || event.table === 'loops') {
          return !event.sessionId || event.sessionId === sessionId || helperIds.current.has(event.sessionId);
        }
        return (event.table === 'sessions' || event.table === 'items') && !!event.sessionId && event.sessionId !== sessionId && helperIds.current.has(event.sessionId);
      });
      if (affectsWorkers) {
        // (helpers stream as they work; a few reads a second is plenty for a one-line activity)
        workerFrame ||= window.setTimeout(() => {
          workerFrame = 0;
          void loadWorkers();
        }, 300);
      }
      const mine = events.filter((event) => {
        if (event.sessionId !== sessionId) {
          return false;
        }
        // When live streaming is active, incremental text/reasoning updates arrive on onStream directly
        if (streaming && event.table === 'items' && event.op === 'update' && (event.kind === 'assistant_message' || event.kind === 'reasoning')) {
          return false;
        }
        return true;
      });
      if (!mine.length) {
        return;
      }
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        void load();
      });
    });
    return () => {
      off();
      cancelAnimationFrame(frame);
      clearTimeout(workerFrame);
    };
  }, [bridge, sessionId, load, loadWorkers]);

  // Two chats side by side need room: in a narrow window the one beside takes the place of this one
  useEffect(() => {
    if (embedded || !frame.current || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => setNarrow((entries[0]?.contentRect.width ?? 0) < 860));
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [embedded, sessionId, !data]);

  // Follows the newest content unless the user has scrolled up to read (restores remembered scrollTop on tab return)
  useEffect(() => {
    const view = scroller.current;
    if (!view) {
      return;
    }
    if (!stick.current) {
      if (data && shownFor.current !== sessionId) {
        shownFor.current = sessionId;
        const saved = sessionId ? chatCacheOf(bridge).scrolls.get(sessionId) : undefined;
        if (saved && saved.top > 0) {
          view.scrollTop = saved.top;
        }
      }
      return;
    }
    const down = () => (stick.current && scroller.current ? ((scroller.current.scrollTop = scroller.current.scrollHeight), undefined) : undefined);
    down();
    // A chat that has just been opened is shown from its end. Its height is only an estimate until its replies are
    // laid out, so it is put at the end again once they are, and once more after pictures and long replies settle
    if (data && shownFor.current !== sessionId) {
      shownFor.current = sessionId;
      const frame = requestAnimationFrame(() => requestAnimationFrame(down));
      const later = [setTimeout(down, 120), setTimeout(down, 400)];
      return () => (cancelAnimationFrame(frame), later.forEach(clearTimeout));
    }
    return undefined;
    // (and as a reply's live words come in)
  }, [bridge, data, sessionId, liveAt]);

  // (grouped by reply once, for both ways a chat is drawn)
  // (with the live words of a reply being written: only its item is new, so only its exchange is drawn again)
  const grouped = useMemo(() => (shownData ? buildTranscript(shownData.turns, shownData.items) : []), [shownData]);
  const blocks = useMemo(() => withOpenQuestionsLast(grouped), [grouped]);
  const status = useMemo(() => (data ? chatStatus(data.session, data.turns, data.items) : undefined), [data]);
  // (the app's chat: exchanges, as signed off; the latest ones only, as the transcript does)
  const loopTitles = useMemo(() => [...new Set((data?.items ?? []).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'loop' && typeof item.payload.title === 'string').map((item) => String(item.payload.title)))], [data]);
  const exchanges = useMemo(() => (data && inside ? exchangesOf(latest(grouped, shown), data.session.cwd, stepTitle) : []), [grouped, shown, !inside]);
  // The builds whose cards are in this chat, as one line of their ids: the same line while no card comes or goes
  const loopCards = useMemo(() => (data?.items ?? []).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'loop').map((item) => String(item.payload.loopId)).join('\u0000'), [data]);
  const helping = useMemo(() => {
    const nodes = new Map<string, WorkNode>();
    const walk = (node: WorkNode) => {
      if (node.dispatchId) {
        nodes.set(node.dispatchId, node);
      }
      node.children.forEach(walk);
    };
    work?.root.children.forEach(walk);
    helperIds.current = new Set([...nodes.values()].map((node) => node.sessionId));
    const loops = new Map((work?.loops ?? []).map((story) => [story.loopId, story]));
    // Only attempts whose card exists in this chat are folded into it
    const shown = new Set(loopCards ? loopCards.split('\u0000') : []);
    const inLoop = new Set((work?.loops ?? []).filter((story) => shown.has(story.loopId)).flatMap((story) => story.dispatchIds));
    return { nodes, loops, inLoop };
  }, [work, loopCards]);
  // What each exchange acts with. Its actions always do the latest thing (through `acts`), so an exchange that did
  // not change keeps the ones it has and is not drawn again; what it shows from here (its folder, its helpers and
  // builds, its slices' cards) is compared by `sameExchange`, and a change there does draw it again.
  const acts = useRef<ExchangeActions | undefined>(undefined);
  const cwd = data?.session.cwd ?? null;
  const agentName = data?.session.agentName;
  const sliceCard = inside?.sliceCard;
  const linkOf = inside?.linkOf;
  const exchangeActions = useMemo<ExchangeActions>(() => {
    const now = () => acts.current as ExchangeActions;
    return {
      cwd,
      projectId,
      agent: agentName,
      workers,
      ...helping,
      sliceCard,
      linkOf,
      openSlice: (specPath) => now().openSlice?.(specPath),
      openSliceOfRun: (runId) => now().openSliceOfRun?.(runId),
      openLink: (href) => now().openLink(href),
      openFile: (path, line) => now().openFile(path, line),
      openDiff: (path) => now().openDiff(path),
      answer: (questionId, answer) => now().answer(questionId, answer),
      answers: (answers) => now().answers?.(answers),
      takeBack: (turnId, edit) => now().takeBack?.(turnId, edit),
      note: (id, action) => now().note?.(id, action),
      signIn: (methodId) => now().signIn?.(methodId),
      openChat: (id) => now().openChat?.(id),
      iconOf: (name) => now().iconOf?.(name),
      stop: (id) => now().stop?.(id),
      openJob: (runId) => now().openJob?.(runId),
      preview: (path) => now().preview?.(path),
      wholeItem: (itemId) => now().wholeItem?.(itemId) ?? Promise.resolve(undefined),
    };
  }, [cwd, projectId, agentName, workers, helping, sliceCard, linkOf]);

  const say = (answer: Parameters<typeof feedback.tell>[0]) => feedback.tell(answer);

  if (!sessionId) {
    return <Start bridge={bridge} projectId={projectId} onStarted={(id) => (setSessionId(id), inside?.started(id))} />;
  }
  if (missing) {
    return <p className="empty">This chat is no longer in this workspace's history.</p>;
  }
  if (!data || !status) {
    return <p className="empty">Loading…</p>;
  }

  const { session } = data;
  // Who this chat is waiting on, when it is not working itself
  const waitingOn = [...new Set([...helping.nodes.values()].filter((node) => node.state === 'working' || node.state === 'starting').map((node) => node.agent))];
  // (inside Relay a file is shown in Relay; in a chat's own tab, beside it)
  const openFile = (path: string, line?: number) => (inside ? inside.openFile(path, { cwd: session.cwd ?? undefined, line, sessionId }) : void bridge.host('host.openFile', { path, cwd: session.cwd ?? undefined, line, sessionId }));
  const openJobFull = (runId: string) => (inside ? inside.openJob(runId) : void bridge.host('host.openRun', { runId }));
  const actions: ExchangeActions = {
    openSlice: inside?.openSlice,
    openSliceOfRun: inside?.openSliceOfRun,
    sliceCard: inside?.sliceCard,
    linkOf: inside?.linkOf,
    cwd: session.cwd,
    projectId,
    openLink: (href) => {
      if (isWebLink(href)) {
        void bridge.host('host.openExternal', { url: href });
        return;
      }
      const file = fileLink(href);
      if (file) {
        openFile(file.path, file.line);
      }
    },
    openFile,
    openDiff: (path) => void bridge.host('host.openDiff', { sessionId, path }),
    wholeItem: (itemId) => bridge.request('session.item', { sessionId, itemId }).then((answer) => (answer.ok ? answer.value : undefined), () => undefined),
    answer: (questionId, answer) => {
      // (the same question has buttons in two places, and a double click is easy: one answer is sent)
      if (answered.current.has(questionId)) {
        return;
      }
      answered.current.add(questionId);
      void bridge.request('session.answer', { sessionId, questionId, answer }).then((reply) => {
        if (!reply.ok) {
          answered.current.delete(questionId);
        }
        say(reply);
      });
    },
    // (the deck's Send: every answer in one request, so the agent is told them together)
    answers: (answers) => bridge.request('session.answers', { sessionId, answers }).then((reply) => (say(reply), reply.ok)),
    // (Edit or Cancel on a message still waiting to be sent: it leaves the chat; edited, its text is in the box again)
    takeBack: (turnId, edit) => void bridge.request('session.takeBack', { sessionId, turnId }).then((answer) => (answer.ok ? (edit ? setPutBack({ text: answer.value.text, at: Date.now() }) : undefined) : say(answer))),
    // (a button of one of Relay's notes: done by the host, which then says on the note what was chosen; agent files are looked at under Agents)
    note: (id, action) => (action === 'team' ? inside?.openAgents?.() : void bridge.host('host.note.act', { id, action }).then(say)),
    signIn: (methodId) => void bridge.request('session.signIn', { sessionId, methodId }).then(say),
    workers,
    // A helper's chat opens beside this one. (From a chat that is itself beside another, it opens in a tab.)
    // (inside Relay another chat opens in its place, with Back; in a tab of its own, beside this one)
    openChat: (id) => (inside ? inside.openChat(id) : embedded ? void bridge.host('host.openChat', { sessionId: id }) : setPane(id)),
    agent: session.agentName,
    iconOf: (name) => icons.get(name),
    ...helping,
    stop: (id) => void bridge.request('session.stop', { sessionId: id }).then(say),
    openJob: (runId) => (inside || embedded || !job ? openJobFull(runId) : setPane('job')),
    // (inside Relay a page is shown in its middle, live; a chat in a tab of its own shows it beside itself)
    preview: (path) => (inside ? inside.openFile(path, { cwd: session.cwd ?? undefined, sessionId }) : void bridge.host('host.preview', { sessionId, path })),
  };
  acts.current = actions;
  const options = (Array.isArray(session.runner?.options) ? session.runner.options : []) as RunnerOptionView[];
  // (the AI tools this chat can move to: the one it is on, then the rest set up; its tier says the model)
  const tools = toolChoices(team, session.agentName, (session.runner?.route as { runner?: string } | undefined)?.runner);
  // The tool's own mode is Relay's to pick, from what the agent may do: it is not offered here
  const shownOptions = options.filter((option) => option.category !== 'permission_mode');

  // Everyone helping in this chat, in the order they were first given work: the tabs of the pane beside it
  const helpers = [...new Map([...helping.nodes.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)).map((node) => [node.sessionId, node])).values()];
  const open = pane && (pane === 'job' ? !!job : helpers.some((node) => node.sessionId === pane)) ? pane : undefined;
  const running = work?.loops.filter((story) => story.state === 'running').at(-1);

  // In a narrow window the job strip is the tabs: the title and the strip stay put, what is under them changes
  // (a reply being written right now is work even before the engine's reading catches up)
  const stands = status.busy && !session.doneAt ? (chatStanding(work, session) === 'needs' ? 'needs' : 'work') : chatStanding(work, session);
  const tabbed = !!open && narrow && !!job && !embedded && !session.parentSessionId;
  const chat = (
    <div className={`chat${embedded ? ' embedded' : ''}${tabbed ? ' tabbed' : ''}`} hidden={!!open && narrow && !tabbed}>
      {inside && !embedded && project ? (
        // (the project's own chat is the Project page's conversation: the page names it, and it is never renamed or deleted)
        <div className="chat-about" />
      ) : inside && !embedded ? (
        <>
          {/* (inside Relay its top is the page bar: its name, and ⋯ for renaming or deleting it; the owner, 2026-11-27) */}
          <PageTitle>{chatTitle(session) || `${session.agentName}'s chat`}</PageTitle>
          <ActionBar>
            <Menu
              items={[
                !session.parentSessionId && { label: 'Rename this chat', run: () => setRenaming(chatTitle(session) || '') },
                !session.parentSessionId && {
                  label: 'Delete this chat',
                  danger: true,
                  run: () =>
                    void bridge.host('host.deleteChats', { sessionIds: [sessionId] }).then((answer) => {
                      if (answer.ok && answer.value.deleted > 0) {
                        chatCacheOf(bridge).drafts.delete(sessionId);
                        feedback.done('Chat deleted.');
                      } else {
                        say(answer);
                      }
                    }),
                },
              ]}
            />
          </ActionBar>
          <div className="chat-about">
            {renaming !== undefined ? (
              <form
                className="k-line"
                onSubmit={(event) => {
                  event.preventDefault();
                  void bridge.request('session.setTitle', { sessionId, title: renaming.trim() }).then(say);
                  setRenaming(undefined);
                }}
              >
                <input className="k-input" aria-label="The chat's name" autoFocus value={renaming} onChange={(event) => setRenaming(event.target.value)} />
                <Button variant="primary" type="submit">
                  Save
                </Button>
                <Button onClick={() => setRenaming(undefined)}>Cancel</Button>
              </form>
            ) : null}
          </div>
        </>
      ) : (
        <header className="chat-head">
          <span className="agent-face" aria-hidden="true">
            <Icon name={icons.get(session.agentName) ?? 'person'} />
          </span>
          {!session.parentSessionId ? <TitleEdit title={chatTitle(session)} fallback="Untitled chat" onSave={(title) => void bridge.request('session.setTitle', { sessionId, title }).then(say)} /> : null}
          <span className="chat-agent">{session.agentName}</span>
          {session.runner?.access === 'read' ? (
            <span className="k-chip" title="This agent looks, runs commands and reports back. It cannot change files.">
              Read only
            </span>
          ) : session.runner?.access === 'ask' ? (
            <span className="k-chip" title="Each change this agent wants to make is a card for you to allow.">
              Asks first
            </span>
          ) : null}
          <span className="spacer" />
          <Outline
            entries={outlineOf(latest(blocks, shown), helping.loops)}
            onJump={(turnId) => scroller.current?.querySelector(`[data-turn="${turnId}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
          />
          {!session.parentSessionId ? (
            session.doneAt ? (
              <Button title="Put this chat back on the Dashboard" onClick={() => void bridge.request('session.setDone', { sessionId, done: false }).then(say)}>
                Done · Reopen
              </Button>
            ) : !status.busy ? (
              <Button title="Nothing more to do here. It leaves the Dashboard and stays in History; a message to it opens it again." onClick={() => void bridge.request('session.setDone', { sessionId, done: true }).then(say)}>
                <Icon name="check" /> Mark as done
              </Button>
            ) : null
          ) : null}
          {/* (while work is under way the strip above the message box says so; the title only says what that cannot) */}
          {stands === 'needs' || stands === 'done' ? <span className={`k-chip k-chip-${stands}`}>{CHAT_WORD[stands]}</span> : null}
        </header>
      )}
      {job && !embedded && !session.parentSessionId && !inside ? (
        <JobStrip
          view={job}
          tries={running ? `try ${running.tries} of ${running.maxTries}` : ''}
          chosen={(node) => (node.kind === 'lead' ? !open : node.kind === 'agent' && !!node.sessionId && node.sessionId === open) || (open === 'job' && node.kind === 'tests' && node.id === picked)}
          onPick={(node) => {
            setPicked(node.id);
            // (the agent in charge is this chat itself: picking it shows this chat again)
            setPane(node.kind === 'lead' ? undefined : node.sessionId && node.kind === 'agent' && helpers.some((helper) => helper.sessionId === node.sessionId) ? node.sessionId : 'job');
          }}
          extra={
            tabbed && open === 'job' && job ? <IconButton icon="screen-full" label="Open the job full size" onClick={() => openJobFull(job.runId)} /> : null
          }
        />
      ) : null}
      <div
        className={inside ? 'k-chat' : 'transcript'}
        ref={scroller}
        onScroll={(event) => {
          const view = event.currentTarget;
          const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
          stick.current = atBottom;
          if (sessionId) {
            touchLru(chatCacheOf(bridge).scrolls, sessionId, { top: view.scrollTop, stick: atBottom });
          }
        }}
      >
        {inside ? (
          <div className="k-chat-col">
            {blocks.length > shown ? (
              <button type="button" className="k-chat-earlier" onClick={() => setShown((count) => count + SHOWN)}>
                Show earlier messages
              </button>
            ) : null}
            {exchanges.length ? exchanges.map((exchange) => <ExchangeView key={exchange.key} exchange={exchange} actions={exchangeActions} agent={session.agentName} loopTitles={loopTitles} />) : <p className="k-chat-empty">Say what you need.</p>}
          </div>
        ) : null}
        {!inside && blocks.length > shown ? (
          <div className="earlier">
            <Button variant="link" onClick={() => setShown((count) => count + SHOWN)}>
              Show {Math.min(SHOWN, blocks.length - shown)} earlier {Math.min(SHOWN, blocks.length - shown) === 1 ? 'reply' : 'replies'}
            </Button>
            <span className="hint">
              {' '}
              ({blocks.length - shown} not shown)
            </span>
          </div>
        ) : null}
        {inside ? null : blocks.length ? latest(blocks, shown).map((block, index) => <TurnView key={block.turn?.id ?? `loose-${block.entries[0]?.itemId ?? block.opening?.itemId ?? index}`} block={block} actions={actions} />) : <p className="empty">Say what you need.</p>}
      </div>
      {/* (no "changed files to keep or undo": agents' work reaches the project as slices and copies, added by Relay; the owner, 2026-11-27) */}
      {inside ? null : <NowStrip
        agent={session.agentName}
        busy={status.busy}
        working={helpers.filter((node) => node.state === 'working' || node.state === 'starting')}
        // (who waits for the owner is who the engine lists as asking them: the same list Home is drawn from)
        needing={helpers.filter((node) => (work?.asking ?? []).includes(node.sessionId))}
        tries={running ? `try ${running.tries} of ${running.maxTries}` : ''}
        onOpen={(id) => actions.openChat?.(id)}
        onStop={(id) => actions.stop?.(id)}
        // (Redirect and Stop only while the message box is closed: open, it has its own Stop and Interrupt, and the
        // strip just says who is working. The owner, 2026-11-27: the two rows of the same buttons were duplication)
        onRedirect={speaking ? undefined : () => (setSpeaking(true), requestAnimationFrame(() => frame.current?.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()))}
        onStopSelf={speaking ? undefined : () => void bridge.request('session.stop', { sessionId }).then(say)}
      />}
      <Feedback said={feedback.said} />
      {!speaking ? (
        <div className="composer composer-resume">
          <span>Read only. Messaging {session.agentName} while it works can change what it does.</span>
          <Button size="lg" onClick={() => setSpeaking(true)}>
            Message {session.agentName}
          </Button>
        </div>
      ) : (
      <div className={inside ? 'k-cbox-wrap' : undefined}>
      <Composer
        key={sessionId}
        draftKey={sessionId}
        bridge={bridge}
        cwd={session.cwd}
        projectId={projectId}
        status={status}
        agent={session.agentName}
        tool={TOOL_NAMES[session.runnerKind] ?? session.runnerKind}
        steers={(session.runner?.capabilities as { steer?: boolean } | undefined)?.steer === true}
        waitingOn={waitingOn}
        options={shownOptions}
        initialDraft={sessionId && chatCacheOf(bridge).drafts.has(sessionId) ? chatCacheOf(bridge).drafts.get(sessionId)! : data.draft}
        put={putBack}
        onDraftChange={(text) => {
          if (sessionId) {
            touchDraft(bridge, sessionId, text);
          }
        }}
        onDraft={(text) => {
          if (sessionId) {
            touchDraft(bridge, sessionId, text);
            void bridge.request('session.setDraft', { sessionId, text });
          }
        }}
        onSend={(text, images, files) => {
          stick.current = true;
          if (sessionId) {
            touchDraft(bridge, sessionId, '');
          }
          const sent = bridge.request('session.send', { sessionId, text, images: images.length ? images : undefined, files: files.length ? files : undefined });
          return sent.then((answer) => (say(answer), answer.ok));
        }}
        onInterrupt={(text, images, files) => {
          stick.current = true;
          if (sessionId) {
            touchDraft(bridge, sessionId, '');
          }
          return bridge.request('session.interrupt', { sessionId, text, images: images.length ? images : undefined, files: files.length ? files : undefined }).then((answer) => (say(answer), answer.ok));
        }}
        onStop={() => void bridge.request('session.stop', { sessionId }).then(say)}
        onContinue={() => void bridge.request('session.continue', { sessionId }).then(say)}
        onResume={() => bridge.request('session.resume', { sessionId }).then(say)}
        onOption={(optionId, value) => void bridge.request('session.setOption', { sessionId, optionId, value }).then(say)}
        tools={tools}
        onTool={(runner, model) => bridge.request('session.move', { sessionId, runner, ...(model ? { model } : {}) }).then(say)}
        memory={memoryPercent(session.runner?.context as { used?: unknown; size?: unknown } | undefined)}
        // (the engine asks the agent for a hand-over note, then starts a new one for this same chat; said here if it could not)
        onFresh={() => bridge.request('session.fresh', { sessionId }).then((answer) => (answer.ok ? undefined : say(answer)))}
      />
      </div>
      )}
    </div>
  );
  if (embedded) {
    return chat;
  }
  return (
    <div ref={frame} className={`chat-split${open ? ' open' : ''}${tabbed ? ' tabbed' : ''}`}>
      {chat}
      {open ? (
        <aside className="chat-pane" aria-label={tabbed ? 'Chosen in the job strip' : 'Beside this chat'}>
          {/* (inside Relay the strip under the chat's title picks what is beside it: no second row of tabs) */}
          {tabbed || inside ? null : <div className="pane-head">
            {narrow ? (
              <Button variant="link" onClick={() => setPane(undefined)}>
                ‹ {session.agentName}'s chat
              </Button>
            ) : null}
            <div className="k-tabs" role="tablist">
              {job ? (
                <button type="button" role="tab" aria-selected={open === 'job'} className="k-tab" onClick={() => setPane('job')}>
                  Job
                </button>
              ) : null}
              {helpers.map((node) => (
                <button type="button" key={node.sessionId} role="tab" aria-selected={open === node.sessionId} className="k-tab" onClick={() => setPane(node.sessionId)}>
                  {node.agent}
                </button>
              ))}
            </div>
            <span className="spacer" />
            {open === 'job' && job ? <IconButton icon="screen-full" label="Open the job full size" onClick={() => openJobFull(job.runId)} /> : null}
            {!narrow ? (
              <IconButton icon="close" label="Close" onClick={() => setPane(undefined)} />
            ) : null}
          </div>}
          {open === 'job' && job ? (
            <div className="pane-job">
              <JobGraph view={job} wide={false} onOpenChat={(id) => setPane(id === sessionId ? undefined : helpers.some((node) => node.sessionId === id) ? id : 'job')} />
            </div>
          ) : (
            <ChatView key={open} bridge={bridge} sessionId={open} embedded inside={inside} projectId={projectId} />
          )}
        </aside>
      ) : null}
    </div>
  );
});
