import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Team } from '../../../src/shared/contracts/team';
import { stepTitle } from '../../../src/shared/steps';
import type { Bridge } from '../bridge';
import { useFeedback } from '../feedback';
import { fileLink, isWebLink } from '../links';
import type { ChatInside } from './ChatView';
import { chatCacheOf, touchLru } from './chatCaches';
import type { ExchangeActions } from './Exchange';
import { markOpened } from './HelpersPill';
import type { WorkerView } from './Items';
import { buildTranscript, chatStatus, exchangesOf, readHelping, withOpenQuestionsLast, type Helping } from './model';
import { SHOWN, latest } from './StartForm';
import { liveCaughtUp, mergeTranscript, placeDelta, withLive, type Kept, type LiveText } from './transcript';

/** Initial exchanges rendered in-app before "Show earlier messages" (keeps long chats crisp at <15 ms mount). */
const INITIAL_EXCHANGES = 35;

/** What `useChatHistory` reads with: the chat, and the state `ChatView` keeps of it. */
export interface ChatHistoryHost {
  bridge: Bridge;
  sessionId: string | undefined;
  embedded: boolean;
  inside: ChatInside | undefined;
  projectId: string | undefined;
  data: Kept | undefined;
  setData: Dispatch<SetStateAction<Kept | undefined>>;
  setMissing: Dispatch<SetStateAction<boolean>>;
  work: Helping['work'];
  workers: Map<string, WorkerView>;
  setHelp: Dispatch<SetStateAction<Helping>>;
  cachedInitial: Kept | undefined;
}

/**
 * A chat's history: what is held of it (read whole when it is opened, then only what was written since), the live
 * words of a reply being written, who helps in it, and the window of its latest exchanges that is drawn.
 */
export function useChatHistory({ bridge, sessionId, embedded, inside, projectId, data, setData, setMissing, work, workers, setHelp, cachedInitial }: ChatHistoryHost) {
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
  // A long chat draws its latest replies only, so each streamed word does not redraw thousands of entries
  const defaultShown = inside ? INITIAL_EXCHANGES : SHOWN;
  const [shown, setShown] = useState(defaultShown);
  useEffect(() => setShown(defaultShown), [sessionId, defaultShown]);
  // The chats helping in this one, for telling their events from everyone else's
  const helperIds = useRef(new Set<string>());

  // What is held of this chat: read whole when it is opened, then only what was written since (transcript.ts)
  const kept = useRef<Kept | undefined>(cachedInitial);
  const lastSessionRef = useRef(sessionId);
  if (lastSessionRef.current !== sessionId) {
    lastSessionRef.current = sessionId;
    kept.current = cachedInitial;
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
  return { icons, team, shown, setShown, liveAt, blocks, status, loopTitles, exchanges, helping, acts, exchangeActions };
}

/** What `chatActions` acts with: the chat as it is drawn now, and what `ChatView` keeps. */
export interface ChatActionsHost {
  bridge: Bridge;
  sessionId: string;
  session: Kept['session'];
  inside: ChatInside | undefined;
  embedded: boolean;
  projectId: string | undefined;
  job: Helping['job'];
  workers: Map<string, WorkerView>;
  icons: Map<string, string>;
  helping: ReturnType<typeof useChatHistory>['helping'];
  answered: MutableRefObject<Set<string>>;
  say: (answer: Parameters<ReturnType<typeof useFeedback>['tell']>[0]) => boolean;
  setPutBack: Dispatch<SetStateAction<{ text: string; at: number } | undefined>>;
  setPane: Dispatch<SetStateAction<string | undefined>>;
  openFile: (path: string, line?: number) => void;
  openJobFull: (runId: string) => void;
}

/** What a chat's exchanges act with, as it is now (`acts` hands it to the exchanges' own actions). */
export function chatActions({ bridge, sessionId, session, inside, embedded, projectId, job, workers, icons, helping, answered, say, setPutBack, setPane, openFile, openJobFull }: ChatActionsHost): ExchangeActions {
  return {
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
}
