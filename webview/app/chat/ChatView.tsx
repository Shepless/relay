import { Button, IconButton } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { About, Menu } from '../kit';
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import { fileLink, isWebLink } from '../links';
import { Feedback, useFeedback } from '../feedback';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { LoopStory, Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import type { AgentInfo } from '../../../src/shared/contracts/runtimeApi';
import type { Bridge } from '../bridge';
import { chatTitle } from '../../../src/shared/title';
import type { JobView } from '../../../src/shared/contracts/jobView';
import { JobGraph } from '../board/JobGraph';
import { Icon, RelayMark, TitleEdit, ago, elapsed, useNow } from '../ui';
import { AttachButton, AttachedFiles, Composer, useAttachments, type RunnerOptionView } from './Composer';
import { Mark as NextMark, statusOfLoop, type Status } from '../next/status';
import type { TurnBlock } from './model';
import { TurnView, type ItemActions, type WorkerView } from './Items';
import { buildTranscript, changeCounts, chatStatus } from './model';

interface Data {
  session: Session;
  turns: Turn[];
  items: Item[];
  draft: string;
}

/** What a chat shown inside Relay's own window hands back to Relay: nothing it links to opens a tab of its own. */
export interface ChatInside {
  /** A new chat became this one. */
  started(sessionId: string): void;
  openChat(sessionId: string): void;
  openJob(runId: string): void;
  /** Relay shows this chat's agents, tasks and timeline beside it: the chat does not show its job a second time. */
  context?: boolean;
  openFile(path: string, from: { cwd?: string; line?: number; sessionId?: string }): void;
}

/** One chat. Everything it shows is a query result; change events only tell it when to ask again. */
export function ChatView({ bridge, sessionId: initial, embedded = false, inside }: { bridge: Bridge; sessionId: string | undefined; embedded?: boolean; /** Shown inside Relay's own window, not in a tab of its own: Relay is told which chat a new one became, and opens other chats itself. */ inside?: ChatInside }) {
  // Beside this chat, in the same window: the job as a whole ('job'), or one helper's own chat (its session id)
  // (renaming is under More: the name being typed, while it is)
  const [renaming, setRenaming] = useState<string | undefined>();
  const [pane, setPane] = useState<string | undefined>();
  const [job, setJob] = useState<JobView | undefined>();
  const [narrow, setNarrow] = useState(false);
  // (the step last picked in the job strip: several runs of the tests all open the job, only that one shows as chosen)
  const [picked, setPicked] = useState<string | undefined>();
  // (a helper's chat shown beside another is read until the user chooses to step in)
  const [speaking, setSpeaking] = useState(!embedded);
  const frame = useRef<HTMLDivElement>(null);
  const [sessionId, setSessionId] = useState(initial);
  const [data, setData] = useState<Data | undefined>();
  const [missing, setMissing] = useState(false);
  const [pending, setPending] = useState<{ tracked: boolean; files: FileChange[] }>({ tracked: true, files: [] });
  const [workers, setWorkers] = useState<Map<string, WorkerView>>(new Map());
  const [work, setWork] = useState<Work | undefined>();
  // (how the last thing done here went, shown above the message box)
  const feedback = useFeedback();
  const [icons, setIcons] = useState<Map<string, string>>(new Map());
  // What can be started from this chat with /command
  const [commands, setCommands] = useState<{ command: string; name: string; description: string }[]>([]);
  useEffect(() => {
    if (sessionId && !embedded) {
      void bridge.request('workflows.list', { sessionId }).then((answer) => answer.ok && setCommands(answer.value));
    }
  }, [bridge, sessionId, embedded]);
  useEffect(() => {
    void bridge.request('agents.list', {}).then((answer) => answer.ok && setIcons(new Map(answer.value.flatMap((agent) => (agent.icon ? [[agent.name, agent.icon] as const] : [])))));
  }, [bridge]);
  const scroller = useRef<HTMLDivElement>(null);
  // A long chat draws its latest replies only, so each streamed word does not redraw thousands of entries
  const [shown, setShown] = useState(SHOWN);
  useEffect(() => setShown(SHOWN), [sessionId]);
  // The chats helping in this one, for telling their events from everyone else's
  const helperIds = useRef(new Set<string>());
  // Questions already answered from here: a second click on the same answer is not sent again
  const answered = useRef(new Set<string>());
  const stick = useRef(true);

  const load = useCallback(async () => {
    if (!sessionId) {
      return;
    }
    const answer = await bridge.request('session.transcript', { sessionId });
    if (answer.ok) {
      setData(answer.value);
    } else {
      setMissing(true);
    }
  }, [bridge, sessionId]);

  const loadPending = useCallback(async () => {
    if (sessionId) {
      const answer = await bridge.request('session.changes', { sessionId });
      if (answer.ok) {
        setPending(answer.value);
      }
    }
  }, [bridge, sessionId]);

  const loadWorkers = useCallback(async () => {
    if (sessionId) {
      const answer = await bridge.request('session.workers', { sessionId });
      if (answer.ok) {
        setWorkers(new Map(answer.value.map((worker) => [worker.dispatchId, worker])));
      }
      const tree = await bridge.request('session.work', { sessionId });
      if (tree.ok) {
        setWork(tree.value);
        // The job this chat is in charge of, for the strip under its title and the pane beside it
        const view = !embedded && tree.value.runId ? await bridge.request('job.view', { runId: tree.value.runId }) : undefined;
        setJob(view?.ok ? view.value : undefined);
      }
    }
  }, [bridge, sessionId, embedded]);

  useEffect(() => {
    void load();
    void loadPending();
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
    let turnChanged = false;
    let workerFrame = 0;
    return bridge.onChanges((events) => {
      // A worker's progress shows in this chat too: its rows carry its run or its own session, not this one
      // (only its own helpers: another chat streaming in another tab is none of this one's business)
      if (events.some((event) => event.table === 'dispatches' || event.table === 'tasks' || event.table === 'loops' || ((event.table === 'sessions' || event.table === 'items') && !!event.sessionId && event.sessionId !== sessionId && helperIds.current.has(event.sessionId)))) {
        // (helpers stream as they work; a few reads a second is plenty for a one-line activity)
        workerFrame ||= window.setTimeout(() => {
          workerFrame = 0;
          void loadWorkers();
        }, 300);
      }
      const mine = events.filter((event) => event.sessionId === sessionId);
      if (!mine.length) {
        return;
      }
      turnChanged ||= mine.some((event) => event.table === 'turns' || event.table === 'sessions');
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        void load();
        if (turnChanged) {
          turnChanged = false;
          void loadPending();
        }
      });
    });
  }, [bridge, sessionId, load, loadPending, loadWorkers]);

  // Two chats side by side need room: in a narrow window the one beside takes the place of this one
  useEffect(() => {
    if (embedded || !frame.current || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => setNarrow((entries[0]?.contentRect.width ?? 0) < 860));
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [embedded, sessionId, !data]);

  // Follows the newest content unless the user has scrolled up to read
  useEffect(() => {
    const view = scroller.current;
    if (view && stick.current) {
      view.scrollTop = view.scrollHeight;
    }
  }, [data]);

  const blocks = useMemo(() => (data ? buildTranscript(data.turns, data.items) : []), [data]);
  const status = useMemo(() => (data ? chatStatus(data.session, data.turns, data.items) : undefined), [data]);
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
    const shown = new Set((data?.items ?? []).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'loop').map((item) => String(item.payload.loopId)));
    const inLoop = new Set((work?.loops ?? []).filter((story) => shown.has(story.loopId)).flatMap((story) => story.dispatchIds));
    return { nodes, loops, inLoop };
  }, [work, data]);

  const say = (answer: Parameters<typeof feedback.tell>[0]) => feedback.tell(answer);

  if (!sessionId) {
    return <Start bridge={bridge} onStarted={(id) => (setSessionId(id), inside?.started(id))} onOpen={inside?.openChat} />;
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
  const actions: ItemActions = {
    cwd: session.cwd,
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
    preview: (path) => void bridge.host('host.preview', { sessionId, path }),
  };
  const options = (Array.isArray(session.runner?.options) ? session.runner.options : []) as RunnerOptionView[];
  // The tool's own mode is Relay's to pick, from what the agent may do: it is not offered here
  const shownOptions = options.filter((option) => option.category !== 'permission_mode');

  // Everyone helping in this chat, in the order they were first given work: the tabs of the pane beside it
  const helpers = [...new Map([...helping.nodes.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)).map((node) => [node.sessionId, node])).values()];
  const open = pane && (pane === 'job' ? !!job : helpers.some((node) => node.sessionId === pane)) ? pane : undefined;
  const question = data.items.find((item) => item.kind === 'question' && item.payload.state === 'open');
  const running = work?.loops.filter((story) => story.state === 'running').at(-1);

  // In a narrow window the job strip is the tabs: the title and the strip stay put, what is under them changes
  const tabbed = !!open && narrow && !!job && !embedded && !session.parentSessionId;
  const chat = (
    <div className={`chat${embedded ? ' embedded' : ''}${tabbed ? ' tabbed' : ''}`} hidden={!!open && narrow && !tabbed}>
      {inside && !embedded ? (
        <>
          {/* (inside Relay its top is the page bar: its name, then More, Outline and Mark as done. How it stands, its agent and what the agent may do open the chat under it) */}
          <PageTitle>{chatTitle(session) || 'Untitled chat'}</PageTitle>
          <ActionBar>
            <Menu items={[!session.parentSessionId && { label: 'Rename this chat', run: () => setRenaming(chatTitle(session) || '') }]} />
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
            <Button variant="primary" title="Nothing more to do here. It leaves the Dashboard and stays in History; a message to it opens it again." onClick={() => void bridge.request('session.setDone', { sessionId, done: true }).then(say)}>
              <Icon name="check" /> Mark as done
            </Button>
          ) : null
        ) : null}
          </ActionBar>
          <div className="chat-about">
            <About
              chip={<span className={`k-chip k-chip-lg tone-${session.doneAt ? 'done' : status.busy ? 'working' : (HEAD_TONE[session.state] ?? 'idle')}`}>{session.doneAt ? 'Done' : status.busy ? 'Working' : (STATE_LABEL[session.state] ?? 'Open')}</span>}
              where={[session.agentName, session.runner?.access === 'read' ? 'read only' : session.runner?.access === 'ask' ? 'asks first' : ''].filter(Boolean).join(' · ')}
            />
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
          {status.busy || waitingOn.length || session.state === 'idle' ? null : <span className={`k-chip tone-${HEAD_TONE[session.state] ?? 'idle'}`}>{STATE_LABEL[session.state] ?? session.state}</span>}
        </header>
      )}
      {job && !embedded && !session.parentSessionId && !inside?.context ? (
        <JobStrip
          view={job}
          tries={running ? `try ${running.tries} of ${running.maxTries}` : ''}
          chosen={(node) => (node.kind === 'lead' ? !open : node.kind === 'agent' && !!node.sessionId && node.sessionId === open) || (open === 'job' && node.kind === 'tests' && node.id === picked)}
          onPick={(node) => {
            setPicked(node.id);
            if (inside) {
              // (inside Relay what is picked opens in the chat's place, with Back)
              if (node.kind !== 'lead' && node.sessionId && node.kind === 'agent') {
                inside.openChat(node.sessionId);
              } else if (node.kind !== 'lead') {
                inside.openJob(job.runId);
              }
              return;
            }
            // (the agent in charge is this chat itself: picking it shows this chat again)
            setPane(node.kind === 'lead' ? undefined : node.sessionId && node.kind === 'agent' && helpers.some((helper) => helper.sessionId === node.sessionId) ? node.sessionId : 'job');
          }}
          extra={
            tabbed && open === 'job' && job ? <IconButton icon="screen-full" label="Open the job full size" onClick={() => openJobFull(job.runId)} /> : null
          }
        />
      ) : null}
      <div
        className="transcript"
        ref={scroller}
        onScroll={(event) => {
          const view = event.currentTarget;
          stick.current = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
        }}
      >
        {blocks.length > shown ? (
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
        {blocks.length ? latest(blocks, shown).map((block, index) => <TurnView key={block.turn?.id ?? `loose-${block.entries[0]?.itemId ?? block.opening?.itemId ?? index}`} block={block} actions={actions} />) : <p className="empty">Say what you need.</p>}
      </div>
      {!pending.tracked ? <div className="pending-note">This folder has too many files for Relay to keep track of, and it is not in git, so Relay cannot show or undo what the agent changes here.</div> : null}
      {pending.files.length ? (
        <details className="pending">
          <summary className="pending-head">
            <Icon name="chevron-right" />
            <span className="k-label">
              {pending.files.length} changed file{pending.files.length === 1 ? '' : 's'} to keep or undo
            </span>
            <Button onClick={(event) => (event.preventDefault(), void bridge.request('session.keep', { sessionId }).then((answer) => (say(answer), loadPending())))}>
              Keep all
            </Button>
          </summary>
          {pending.files.map((file) => (
            <div key={file.path} className="pending-file">
              <button type="button" className="file-ref" onClick={() => actions.openDiff(file.path)} title="Open the diff">
                {file.path}
              </button>
              <span className="edit-counts">{file.status === 'modified' ? changeCounts(file) : `${file.status} ${changeCounts(file)}`}</span>
              <Button variant="link" onClick={() => void bridge.request('session.keep', { sessionId, path: file.path }).then((answer) => (say(answer), loadPending()))}>
                Keep
              </Button>
              <Button variant="link" onClick={() => void bridge.request('session.undo', { sessionId, path: file.path }).then((answer) => (say(answer), loadPending()))}>
                Undo
              </Button>
            </div>
          ))}
        </details>
      ) : null}
      <NowStrip
        agent={session.agentName}
        busy={status.busy}
        working={helpers.filter((node) => node.state === 'working' || node.state === 'starting')}
        needing={helpers.filter((node) => node.state === 'waiting')}
        question={question ? { id: question.itemId, title: String(question.payload.title ?? ''), options: Array.isArray(question.payload.options) ? (question.payload.options as { id: string; label: string }[]) : [] } : undefined}
        tries={running ? `try ${running.tries} of ${running.maxTries}` : ''}
        onAnswer={(questionId, optionId) => actions.answer(questionId, { optionId })}
        onOpen={(id) => actions.openChat?.(id)}
        onStop={(id) => actions.stop?.(id)}
        onRedirect={() => (setSpeaking(true), requestAnimationFrame(() => frame.current?.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()))}
        onStopSelf={() => void bridge.request('session.stop', { sessionId }).then(say)}
      />
      <Feedback said={feedback.said} />
      {!speaking ? (
        <div className="composer composer-resume">
          <span>Read only. Messaging {session.agentName} while it works can change what it does.</span>
          <Button size="lg" onClick={() => setSpeaking(true)}>
            Message {session.agentName}
          </Button>
        </div>
      ) : (
      <Composer
        bridge={bridge}
        cwd={session.cwd}
        status={status}
        agent={session.agentName}
        waitingOn={waitingOn}
        options={session.parentSessionId ? shownOptions : [...shownOptions, { id: CAREFUL, category: 'other', label: 'How thoughtful work started from this chat is. Quick: built and tested. Balanced: and reviewed. Thoughtful: and a second opinion from another model family.', current: String(session.runner?.careful ?? 'balanced'), values: [{ id: 'fast', label: 'Quick' }, { id: 'balanced', label: 'Balanced' }, { id: 'thorough', label: 'Thoughtful' }] }]}
        initialDraft={data.draft}
        onDraft={(text) => void bridge.request('session.setDraft', { sessionId, text })}
        commands={session.parentSessionId ? [] : commands}
        onSend={(text, images, files) => {
          stick.current = true;
          // "/feature add dark mode" starts that workflow here; anything else is a message to the agent
          // ("/test" and "/test fix the parser" are commands; "/test/fixtures/a.json is wrong" is a message about a path)
          const typed = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text);
          const workflow = typed && !session.parentSessionId && !images.length && !files.length ? commands.find((entry) => entry.command.toLowerCase() === typed[1].toLowerCase()) : undefined;
          const sent = typed && workflow ? bridge.request('workflow.start', { sessionId, command: workflow.command, request: typed[2] ?? '' }) : bridge.request('session.send', { sessionId, text, images: images.length ? images : undefined, files: files.length ? files : undefined });
          return sent.then((answer) => (say(answer), answer.ok));
        }}
        onInterrupt={(text, images, files) => {
          stick.current = true;
          return bridge.request('session.interrupt', { sessionId, text, images: images.length ? images : undefined, files: files.length ? files : undefined }).then((answer) => (say(answer), answer.ok));
        }}
        onStop={() => void bridge.request('session.stop', { sessionId }).then(say)}
        onContinue={() => void bridge.request('session.continue', { sessionId }).then(say)}
        onResume={() => void bridge.request('session.resume', { sessionId }).then(say)}
        onOption={(optionId, value) => void (optionId === CAREFUL ? bridge.request('session.setCareful', { sessionId, level: value as 'fast' | 'balanced' | 'thorough' }) : bridge.request('session.setOption', { sessionId, optionId, value })).then(say)}
      />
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
            <ChatView key={open} bridge={bridge} sessionId={open} embedded inside={inside} />
          )}
        </aside>
      ) : null}
    </div>
  );
}

/**
 * The job at a glance, under the chat's title: each go at a task and each run of the tests, in the
 * order they happened. A step opens that agent's chat beside this one; the tests open the job.
 */
export function JobStrip({ view, tries, onPick, chosen, extra }: { view: JobView; tries: string; onPick(node: JobView['nodes'][number]): void; /** The step whose chat (or the job) is being shown. */ chosen?(node: JobView['nodes'][number]): boolean; extra?: ReactNode }) {
  const steps = view.nodes;
  const last = Math.max(1, ...steps.map((node) => node.attempt));
  return (
    <div className="job-strip" role="group" aria-label="The job at a glance">
      {steps.map((node, index) => {
        const before = steps[index - 1];
        // (a later try starts where the line turns back)
        const back = !!before && node.attempt > before.attempt;
        return (
          <span key={node.id} className="job-step-wrap">
            {index ? back ? <span className="job-back" title="Sent back for another try">↩</span> : <span className="job-join" /> : null}
            <button type="button" aria-pressed={chosen?.(node) ?? undefined} className={`job-step${node.attempt < last && node.kind !== 'lead' ? ' was' : ''}${chosen?.(node) ? ' chosen' : ''}`} title={`${node.agent}: ${node.word}${node.attempt > 1 ? ` (try ${node.attempt})` : ''}`} onClick={() => onPick(node)}>
              {node.kind === 'lead' ? <span className="tl-mark say" aria-hidden="true" /> : <span className={`tl-mark st-${node.tone}`} aria-hidden="true" />}
              {node.agent}
            </button>
          </span>
        );
      })}
      {tries ? <span className="job-tries">{tries}</span> : null}
      {extra ? (
        <>
          <span className="spacer" />
          {extra}
        </>
      ) : null}
    </div>
  );
}

/** A place in a long chat worth jumping to: what you asked, each job, each problem, each summary. */
export interface OutlineEntry {
  turnId: string;
  status: Status;
  text: string;
}

/** The places in a chat worth jumping to, in order. */
export function outlineOf(blocks: TurnBlock[], loops: Map<string, LoopStory>): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  for (const block of blocks) {
    const turnId = block.turn?.id;
    if (!turnId) {
      continue;
    }
    if (block.opening && (block.opening.payload.source ?? 'user') === 'user') {
      entries.push({ turnId, status: 'idle', text: `You: ${String(block.opening.payload.text ?? '').split('\n')[0].slice(0, 60)}` });
    }
    for (const item of block.entries.filter((entry) => entry.kind === 'notice' && entry.payload.noticeKind === 'loop')) {
      const story = loops.get(String(item.payload.loopId));
      if (story) {
        entries.push({ turnId, status: statusOfLoop(story), text: story.title });
      }
    }
    if (block.turn?.state === 'failed') {
      entries.push({ turnId, status: 'prob', text: 'A reply that did not finish' });
    }
    if (block.summary) {
      entries.push({ turnId, status: 'done', text: 'Requested → Done' });
    }
  }
  return entries;
}

/** The outline of a long chat: a button that lists its places, and jumps to one. */
export function Outline({ entries, onJump }: { entries: OutlineEntry[]; onJump(turnId: string): void }) {
  if (entries.length < 4) {
    return null;
  }
  return (
    <details className="chat-outline">
      <summary title="Jump to a part of this chat">
        <Icon name="list-tree" /> Outline
      </summary>
      <div className="k-pop outline-pop">
        {entries.map((entry, index) => (
          <button type="button" key={`${entry.turnId}:${index}`} onClick={(event) => (onJump(entry.turnId), (event.currentTarget.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open'))}>
            <NextMark of={entry.status} />
            <span>{entry.text}</span>
          </button>
        ))}
      </div>
    </details>
  );
}

/**
 * Pinned above the message box: the one thing that matters now. Something asked of the user (with
 * the buttons to answer it), else who is working and for how long, else nothing.
 */
export function NowStrip({ agent, busy, working, needing, question, tries, onAnswer, onOpen, onStop, onRedirect, onStopSelf, now: fixed }: { agent: string; busy: boolean; working: WorkNode[]; needing: WorkNode[]; question: { id: string; title: string; options: { id: string; label: string }[] } | undefined; tries: string; onAnswer(questionId: string, optionId: string): void; onOpen(sessionId: string): void; onStop(sessionId: string): void; /** Into the message box, to give this chat's agent a new direction now. */ onRedirect?(): void; onStopSelf?(): void; now?: number }) {
  const live = useNow(fixed === undefined && working.length > 0);
  const now = fixed ?? live;
  if (question) {
    return (
      <div className="now-strip ask now-question" role="status">
        <span className="now-text">
          <b>{agent}</b> asked: {question.title.split('\n')[0] || 'a question'}
        </span>
        {question.options.length ? (
          <span className="now-answers">
            {question.options.map((option, index) => (
              <Button key={option.id} variant={index === 0 ? 'primary' : 'secondary'} size="lg" onClick={() => onAnswer(question.id, option.id)}>
                {option.label}
              </Button>
            ))}
          </span>
        ) : (
          <span className="hint">Answer it above.</span>
        )}
      </div>
    );
  }
  if (needing.length) {
    const first = needing[0];
    return (
      <div className="now-strip ask" role="status">
        <span className="now-text">
          <b>{first.agent}</b> is waiting for you{first.activity.startsWith('Waiting for you: ') ? `: ${first.activity.slice('Waiting for you: '.length)}` : ''}
        </span>
        <span className="spacer" />
        <Button onClick={() => onOpen(first.sessionId)}>
          Open {first.agent}'s chat
        </Button>
      </div>
    );
  }
  if (busy) {
    return (
      <div className="now-strip" role="status">
        <RelayMark />
        <span className="now-text">
          <b>{agent}</b> is working
        </span>
        {onRedirect || onStopSelf ? <span className="spacer" /> : null}
        {onRedirect ? (
          <Button title="Write what it should do instead; Interrupt gives it to it now" onClick={onRedirect}>
            <Icon name="debug-step-over" /> Redirect
          </Button>
        ) : null}
        {onStopSelf ? (
          <Button onClick={onStopSelf}>
            <Icon name="debug-stop" /> Stop
          </Button>
        ) : null}
      </div>
    );
  }
  if (working.length) {
    const first = working[0];
    return (
      <div className="now-strip" role="status">
        <RelayMark />
        <span className="now-text">
          <b>{working.map((node) => node.agent).join(' and ')}</b> {working.length === 1 ? 'is' : 'are'} working
        </span>
        <span className="hint">{[tries, first.since !== null && now ? elapsed(first.since, now) : '', working.length === 1 ? first.activity : ''].filter(Boolean).join(' · ')}</span>
        <span className="spacer" />
        <Button onClick={() => onOpen(first.sessionId)}>
          Open {first.agent}'s chat
        </Button>
        <Button onClick={() => onStop(first.sessionId)}>
          Stop
        </Button>
      </div>
    );
  }
  return null;
}

const CAREFUL = 'relay:careful';
/** How many replies a chat draws at first, and how many more each "Show earlier" adds. */
export const SHOWN = 150;
/** The latest `count` replies of a chat, in order. */
export const latest = <T,>(blocks: T[], count: number): T[] => (blocks.length > count ? blocks.slice(blocks.length - count) : blocks);
const HEAD_TONE: Record<string, string> = { starting: 'working', working: 'working', needs_user: 'waiting', failed: 'failed', interrupted: 'failed' };

const STATE_LABEL: Record<string, string> = {
  starting: 'Starting',
  idle: 'Idle',
  working: 'Working',
  needs_user: 'Waiting for you',
  stopped: 'Closed',
  failed: 'Problem',
  interrupted: 'Cut off',
};

/** The new-chat screen itself, drawn from what it is given: say what you want, pick who starts, go. */
export function StartForm(props: {
  agents: AgentInfo[];
  folders: { name: string; path: string }[];
  recent: Session[];
  agent: string;
  folder: string;
  text: string;
  /** For a plain chat with an AI tool: what that tool offers, and what was picked ('' is the tool's usual). */
  offers?: { models: { id: string; label: string }[]; efforts: string[] };
  model?: string;
  effort?: string;
  onModel?(model: string): void;
  onEffort?(effort: string): void;
  starting: boolean;
  problem: string | undefined;
  now: number;
  onAgent(name: string): void;
  onFolder(path: string): void;
  onText(text: string): void;
  onStart(): void;
  onOpen(sessionId: string): void;
  /** Files and pictures attached to the first message: what is attached, the button, and the box as somewhere to drop them. */
  attach?: { chips: ReactNode; onPick(): void; dragging: boolean; handlers: Record<string, (event: DragEvent<HTMLElement>) => void>; onPaste?(event: ClipboardEvent<HTMLTextAreaElement>): void; attachedAny?: boolean; busy?: boolean };
}) {
  const chosen = props.agents.find((candidate) => candidate.name === props.agent);
  const ready = !!props.agent && !!props.folder && !props.starting;
  return (
    <div className="start">
      <header className="start-hero">
        <RelayMark />
        <h1>What do you want to do?</h1>
      </header>
      {!props.folders.length ? <div className="problem">Open a folder first: a chat works in a folder.</div> : null}
      <div className={`k-compose${props.attach?.dragging ? ' dragging' : ''}`} {...(props.attach?.handlers ?? {})}>
        {props.attach?.dragging ? <div className="composer-drop">Drop to attach</div> : null}
        {props.attach?.chips}
        <textarea
          rows={4}
          autoFocus
          value={props.text}
          placeholder={chosen?.isDefault ? `Describe the work. ${chosen.name} plans it and brings in the right agents.` : chosen ? `Tell ${chosen.name} what you need.` : 'Describe the work.'}
          aria-label="What you want to do"
          onChange={(event) => props.onText(event.target.value)}
          onPaste={props.attach?.onPaste}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && ready && !props.attach?.busy) {
              event.preventDefault();
              props.onStart();
            }
          }}
        />
        <div className="start-bar">
          {props.attach ? <AttachButton onPick={props.attach.onPick} /> : null}
          {props.folders.length > 1 ? (
            <select value={props.folder} aria-label="Folder to work in" title="Folder to work in" onChange={(event) => props.onFolder(event.target.value)}>
              {props.folders.map((candidate) => (
                <option key={candidate.path} value={candidate.path}>
                  {candidate.name}
                </option>
              ))}
            </select>
          ) : null}
          {chosen?.plain ? (
            <>
              <select value={props.model ?? ''} aria-label="Model" title="Model" onChange={(event) => props.onModel?.(event.target.value)}>
                <option value="">Its usual model</option>
                {(props.offers?.models ?? []).map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label}
                  </option>
                ))}
              </select>
              <select value={props.effort ?? ''} aria-label="How hard it thinks" title="How hard it thinks" onChange={(event) => props.onEffort?.(event.target.value)}>
                <option value="">Its usual effort</option>
                {(props.offers?.efforts ?? []).map((effort) => (
                  <option key={effort} value={effort}>
                    {effort}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <span className="hint">{chosen ? `Starts with ${chosen.name}${chosen.runsOn ? `, on ${chosen.runsOn}` : ''}` : ''}</span>
          )}
          <span className="spacer" />
          <Button variant="primary" size="lg" disabled={!ready || !!props.attach?.busy} onClick={props.onStart}>
            {props.starting ? 'Starting…' : props.text.trim() || props.attach?.attachedAny ? 'Start' : 'Start without a message'}
          </Button>
        </div>
      </div>
      <Feedback said={props.problem ? { text: props.problem, bad: true } : undefined} />
      {(
        [
          ['Start with an agent', 'Each has its own job, instructions and model.', props.agents.filter((candidate) => !candidate.plain)],
          ['Or chat with an AI tool directly', 'A plain chat on one of your subscriptions. You pick the model.', props.agents.filter((candidate) => candidate.plain)],
        ] as const
      ).map(([title, hint, group]) =>
        group.length ? (
          <section key={title}>
            <h2>{title}</h2>
            <p className="hint start-hint">{hint}</p>
            <div className="start-agents" role="radiogroup" aria-label={title}>
              {group.map((candidate) => (
                <button type="button" key={candidate.name} role="radio" aria-checked={candidate.name === props.agent} className={`start-agent${candidate.name === props.agent ? ' selected' : ''}${candidate.plain ? ' plain' : ''}`} onClick={() => props.onAgent(candidate.name)}>
                  <span className="agent-face" aria-hidden="true">
                    <Icon name={candidate.icon ?? (candidate.plain ? 'plug' : 'person')} />
                  </span>
                  <span className="start-agent-text">
                    <span className="node-agent">{candidate.name}</span>
                    {candidate.description ? <span className="start-agent-desc">{candidate.description}</span> : null}
                    {candidate.runsOn ? <span className="start-agent-on">{candidate.runsOn}</span> : null}
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null,
      )}
      {props.recent.length ? (
        <section>
          <h2>Or carry on with a recent chat</h2>
          {props.recent.map((session) => (
            <button type="button" key={session.id} className="hist-row" onClick={() => props.onOpen(session.id)}>
              <Icon name="comment" />
              <span className="hist-title">{chatTitle(session) ?? 'Untitled chat'}</span>
              <span className="hint">
                {session.agentName} · {STATE_LABEL[session.state] ?? session.state}
              </span>
              <span className="spacer" />
              <span className="node-time">{ago(session.updatedAt, props.now)}</span>
            </button>
          ))}
        </section>
      ) : null}
    </div>
  );
}

/** A new chat: say what you want and who starts; the chat opens with that as its first message. */
function Start({ bridge, onStarted, onOpen }: { bridge: Bridge; onStarted(sessionId: string): void; onOpen?(sessionId: string): void }) {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [folders, setFolders] = useState<{ name: string; path: string }[]>([]);
  const [recent, setRecent] = useState<Session[]>([]);
  const [agent, setAgent] = useState('');
  const [folder, setFolder] = useState('');
  const [text, setText] = useState('');
  const [catalog, setCatalog] = useState<Record<string, { models: { id: string; label: string }[]; efforts: string[] }>>({});
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [images, setImages] = useState<{ mimeType: string; data: string }[]>([]);
  const attached = useAttachments(bridge, setImages, images.length);

  useEffect(() => {
    void bridge.request('agents.list', {}).then((answer) => {
      if (answer.ok) {
        // The one new chats start with first
        setAgents([...answer.value].sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false)));
        setAgent((current) => current || (answer.value.find((candidate) => candidate.isDefault) ?? answer.value[0])?.name || '');
      }
    });
    void bridge.host('host.folders', {}).then((answer) => {
      if (answer.ok) {
        setFolders(answer.value.folders);
        setFolder((current) => current || answer.value.folders[0]?.path || '');
      }
    });
    // (what each AI tool offers, for a plain chat's model and effort)
    const offers = () => void bridge.host('host.team.get', {}).then((answer) => answer.ok && setCatalog(answer.value.catalog));
    offers();
    const off = bridge.on(['team', 'subs'], offers);
    void bridge.request('sessions.list', {}).then((answer) => {
      if (answer.ok) {
        setRecent(answer.value.filter((session) => !session.parentSessionId).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5));
      }
    });
    return off;
  }, [bridge]);

  const start = async () => {
    setStarting(true);
    setProblem(undefined);
    const plain = agents.find((candidate) => candidate.name === agent)?.plain === true;
    const answer = await bridge.request('session.open', { agentName: agent, cwd: folder, ...(plain && model ? { model } : {}), ...(plain && effort ? { effort } : {}) });
    if (!answer.ok) {
      setStarting(false);
      setProblem(answer.error.issues[0] || 'The agent could not be started.');
      return;
    }
    if (text.trim() || images.length || attached.files.length) {
      const sent = await bridge.request('session.send', { sessionId: answer.value.id, text: text.trim(), images: images.length ? images : undefined, files: attached.files.length ? attached.files : undefined });
      if (!sent.ok) {
        // (the chat is open, but the message did not go: it stays here, with what was attached, to try again)
        await bridge.request('session.setDraft', { sessionId: answer.value.id, text: text.trim() });
        setStarting(false);
        setProblem(`The chat started, but the first message could not be sent: ${sent.error.issues[0] || sent.error.code}. It is kept in the chat's message box.`);
        onStarted(answer.value.id);
        return;
      }
    }
    setStarting(false);
    onStarted(answer.value.id);
  };

  return (
    <StartForm
      agents={agents}
      folders={folders}
      recent={recent}
      agent={agent}
      folder={folder}
      text={text}
      starting={starting}
      problem={problem}
      now={Date.now()}
      offers={catalog[agent]}
      model={model}
      effort={effort}
      onModel={setModel}
      onEffort={setEffort}
      onAgent={(name) => {
        // (another tool offers other models)
        setAgent(name);
        setModel('');
        setEffort('');
      }}
      onFolder={setFolder}
      attach={{
        chips: (
          <>
            {images.length ? (
              <div className="composer-images">
                {images.map((image, index) => (
                  <button type="button" key={index} className="composer-image" title="Remove this image" onClick={() => setImages(images.filter((_, other) => other !== index))}>
                    <img alt="Attached image" src={`data:${image.mimeType};base64,${image.data}`} />
                  </button>
                ))}
              </div>
            ) : null}
            <AttachedFiles attached={attached} />
          </>
        ),
        onPick: attached.pick,
        onPaste: attached.onPaste,
        attachedAny: images.length + attached.files.length > 0,
        busy: attached.busy,
        dragging: attached.dragging,
        handlers: attached.dragHandlers as unknown as Record<string, (event: DragEvent<HTMLElement>) => void>,
      }}
      onText={setText}
      onStart={() => void start()}
      onOpen={(id) => (onOpen ? onOpen(id) : void bridge.host('host.openChat', { sessionId: id }))}
    />
  );
}
