import { CHAT_WORD, chatStanding } from '../../../src/shared/needs';
import { Button, IconButton } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { Menu, memoryPercent, type DetailTarget } from '../kit';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Feedback, useFeedback } from '../feedback';
import type { Bridge } from '../bridge';
import { chatTitle } from '../../../src/shared/title';
import { JobGraph } from '../board/JobGraph';
import { Icon, TitleEdit } from '../ui';
import { Composer, toolChoices, type RunnerOptionView } from './Composer';
import { TurnView, type WorkerView } from './Items';
import type { Helping } from './model';
import { ExchangeView, type ExchangeActions } from './Exchange';
import type { Kept } from './transcript';
import { chatCacheOf } from './chatCaches';
import { chatActions, useChatHistory } from './useChatHistory';
import { useChatScroll } from './useChatScroll';
import { useChatDraft } from './useChatDraft';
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
  const { icons, team, shown, setShown, liveAt, blocks, status, loopTitles, exchanges, helping, acts, exchangeActions } = useChatHistory({ bridge, sessionId, embedded, inside, projectId, data, setData, setMissing, work, workers, setHelp, cachedInitial });
  // Questions already answered from here: a second click on the same answer is not sent again
  const answered = useRef(new Set<string>());

  // Two chats side by side need room: in a narrow window the one beside takes the place of this one
  useEffect(() => {
    if (embedded || !frame.current || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => setNarrow((entries[0]?.contentRect.width ?? 0) < 860));
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [embedded, sessionId, !data]);
  const { scroller, stick, onScroll, jumpTo } = useChatScroll({ bridge, sessionId, data, liveAt });
  const draft = useChatDraft({ bridge, sessionId, stick });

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
  const actions = chatActions({ bridge, sessionId, session, inside, embedded, projectId, job, workers, icons, helping, answered, say, setPutBack, setPane, openFile, openJobFull });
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
                        draft.forget(sessionId);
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
            onJump={jumpTo}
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
        onScroll={onScroll}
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
        initialDraft={draft.initialDraft(data.draft)}
        put={putBack}
        onDraftChange={draft.onDraftChange}
        onDraft={draft.onDraft}
        onSend={(text, images, files) => {
          draft.sending();
          const sent = bridge.request('session.send', { sessionId, text, images: images.length ? images : undefined, files: files.length ? files : undefined });
          return sent.then((answer) => (say(answer), answer.ok));
        }}
        onInterrupt={(text, images, files) => {
          draft.sending();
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
