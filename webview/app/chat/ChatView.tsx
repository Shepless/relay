import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import type { AgentInfo } from '../../../src/shared/contracts/runtimeApi';
import type { Bridge } from '../bridge';
import { chatTitle } from '../../../src/shared/title';
import { Icon, RelayMark, TitleEdit } from '../ui';
import { Composer, type RunnerOptionView } from './Composer';
import { TurnView, type ItemActions, type WorkerView } from './Items';
import { buildTranscript, changeCounts, chatStatus } from './model';

interface Data {
  session: Session;
  turns: Turn[];
  items: Item[];
  draft: string;
}

/** One chat. Everything it shows is a query result; change events only tell it when to ask again. */
export function ChatView({ bridge, sessionId: initial }: { bridge: Bridge; sessionId: string | undefined }) {
  const [sessionId, setSessionId] = useState(initial);
  const [data, setData] = useState<Data | undefined>();
  const [missing, setMissing] = useState(false);
  const [pending, setPending] = useState<{ tracked: boolean; files: FileChange[] }>({ tracked: true, files: [] });
  const [workers, setWorkers] = useState<Map<string, WorkerView>>(new Map());
  const [work, setWork] = useState<Work | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [icons, setIcons] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    void bridge.request('agents.list', {}).then((answer) => answer.ok && setIcons(new Map(answer.value.flatMap((agent) => (agent.icon ? [[agent.name, agent.icon] as const] : [])))));
  }, [bridge]);
  const scroller = useRef<HTMLDivElement>(null);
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
      }
    }
  }, [bridge, sessionId]);

  useEffect(() => {
    void load();
    void loadPending();
    void loadWorkers();
    if (!sessionId) {
      return;
    }
    bridge.showing(sessionId);
    // Many events arrive while an answer streams; one query per frame answers them all
    let frame = 0;
    let turnChanged = false;
    let workerFrame = 0;
    return bridge.onChanges((events) => {
      // A worker's progress shows in this chat too: its rows carry its run or its own session, not this one
      if (events.some((event) => event.table === 'dispatches' || event.table === 'tasks' || (event.table === 'sessions' && event.sessionId !== sessionId) || (event.table === 'items' && event.sessionId !== sessionId))) {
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
    const loops = new Map((work?.loops ?? []).map((story) => [story.loopId, story]));
    // Only attempts whose card exists in this chat are folded into it
    const shown = new Set((data?.items ?? []).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'loop').map((item) => String(item.payload.loopId)));
    const inLoop = new Set((work?.loops ?? []).filter((story) => shown.has(story.loopId)).flatMap((story) => story.dispatchIds));
    return { nodes, loops, inLoop };
  }, [work, data]);

  const say = (answer: { ok: boolean; error?: { issues: string[]; code: string } }) => setProblem(answer.ok ? undefined : answer.error?.issues[0] || answer.error?.code);

  if (!sessionId) {
    return <Start bridge={bridge} onStarted={setSessionId} />;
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
  const actions: ItemActions = {
    cwd: session.cwd,
    openLink: (href) => {
      if (/^(https?|mailto):/i.test(href)) {
        void bridge.host('host.openExternal', { url: href });
      } else {
        const [, file, line] = /^(?:file:\/\/)?([^#]+?)(?:[#:]L?(\d+))?$/.exec(href) ?? [];
        if (file) {
          void bridge.host('host.openFile', { path: decodeURIComponent(file), cwd: session.cwd ?? undefined, line: line ? Number(line) : undefined });
        }
      }
    },
    openFile: (path, line) => void bridge.host('host.openFile', { path, cwd: session.cwd ?? undefined, line }),
    openDiff: (path) => void bridge.host('host.openDiff', { sessionId, path }),
    answer: (questionId, answer) => void bridge.request('session.answer', { sessionId, questionId, answer }).then(say),
    signIn: (methodId) => void bridge.request('session.signIn', { sessionId, methodId }).then(say),
    workers,
    openChat: (id) => void bridge.host('host.openChat', { sessionId: id }),
    agent: session.agentName,
    iconOf: (name) => icons.get(name),
    ...helping,
    stop: (id) => void bridge.request('session.stop', { sessionId: id }).then(say),
    openJob: (runId) => void bridge.host('host.openRun', { runId }),
    preview: (path) => void bridge.host('host.preview', { sessionId, path }),
  };
  const options = (Array.isArray(session.runner?.options) ? session.runner.options : []) as RunnerOptionView[];
  // The tool's own mode is Relay's to pick, from what the agent may do: it is not offered here
  const shownOptions = options.filter((option) => option.category !== 'permission_mode');

  return (
    <div className="chat">
      <header className="chat-head">
        <span className="agent-face" aria-hidden="true">
          <Icon name={icons.get(session.agentName) ?? 'person'} />
        </span>
        {!session.parentSessionId ? <TitleEdit title={chatTitle(session)} fallback="Untitled chat" onSave={(title) => void bridge.request('session.setTitle', { sessionId, title }).then(say)} /> : null}
        <span className="chat-agent">{session.agentName}</span>
        {session.runner?.access === 'read' ? (
          <span className="work-pill" title="This agent looks, runs commands and reports back. It cannot change files.">
            Read only
          </span>
        ) : session.runner?.access === 'ask' ? (
          <span className="work-pill" title="Each change this agent wants to make is a card for you to allow.">
            Asks first
          </span>
        ) : null}
        <span className="spacer" />
        {!session.parentSessionId ? (
          session.doneAt ? (
            <button type="button" className="btn sm" title="Put this chat back on the Dashboard" onClick={() => void bridge.request('session.setDone', { sessionId, done: false }).then(say)}>
              Done · Reopen
            </button>
          ) : !status.busy ? (
            <button type="button" className="btn sm" title="Nothing more to do here. It leaves the Dashboard and stays in History; a message to it opens it again." onClick={() => void bridge.request('session.setDone', { sessionId, done: true }).then(say)}>
              <Icon name="check" /> Mark as done
            </button>
          ) : null
        ) : null}
        {/* (closed, but its helpers are still at work: it is waiting, and wakes by itself) */}
        <span className={`pill tone-${session.state === 'stopped' && waitingOn.length ? 'working' : (HEAD_TONE[session.state] ?? 'idle')}`}>{session.state === 'stopped' && waitingOn.length ? `Waiting for ${waitingOn.join(' and ')}` : (STATE_LABEL[session.state] ?? session.state)}</span>
      </header>
      <div
        className="transcript"
        ref={scroller}
        onScroll={(event) => {
          const view = event.currentTarget;
          stick.current = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
        }}
      >
        {blocks.length ? blocks.map((block, index) => <TurnView key={block.turn?.id ?? `loose-${index}`} block={block} actions={actions} />) : <p className="empty">Say what you need.</p>}
        <NowLine agent={session.agentName} busy={status.busy} waitingOn={waitingOn} asking={status.openQuestions > 0} />
      </div>
      {!pending.tracked ? <div className="pending-note">This folder has too many files for Relay to keep track of, and it is not in git, so Relay cannot show or undo what the agent changes here.</div> : null}
      {pending.files.length ? (
        <div className="pending">
          <div className="pending-head">
            <span className="label">
              {pending.files.length} changed file{pending.files.length === 1 ? '' : 's'} to review
            </span>
            <button type="button" className="secondary" onClick={() => void bridge.request('session.keep', { sessionId }).then((answer) => (say(answer), loadPending()))}>
              Keep all
            </button>
          </div>
          {pending.files.map((file) => (
            <div key={file.path} className="pending-file">
              <button type="button" className="file-ref" onClick={() => actions.openDiff(file.path)} title="Open the diff">
                {file.path}
              </button>
              <span className="edit-counts">{file.status === 'modified' ? changeCounts(file) : `${file.status} ${changeCounts(file)}`}</span>
              <button type="button" className="link" onClick={() => void bridge.request('session.keep', { sessionId, path: file.path }).then((answer) => (say(answer), loadPending()))}>
                Keep
              </button>
              <button type="button" className="link" onClick={() => void bridge.request('session.undo', { sessionId, path: file.path }).then((answer) => (say(answer), loadPending()))}>
                Undo
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {problem ? (
        <div className="problem" role="alert">
          {problem}
        </div>
      ) : null}
      <Composer
        bridge={bridge}
        cwd={session.cwd}
        status={status}
        agent={session.agentName}
        waitingOn={waitingOn}
        options={session.parentSessionId ? shownOptions : [...shownOptions, { id: CAREFUL, category: 'other', label: 'How thoughtful work started from this chat is. Quick: built and tested. Balanced: and reviewed. Thoughtful: and a second opinion from another model family.', current: String(session.runner?.careful ?? 'balanced'), values: [{ id: 'fast', label: 'Quick' }, { id: 'balanced', label: 'Balanced' }, { id: 'thorough', label: 'Thoughtful' }] }]}
        initialDraft={data.draft}
        onDraft={(text) => void bridge.request('session.setDraft', { sessionId, text })}
        onSend={(text, images) => {
          stick.current = true;
          void bridge.request('session.send', { sessionId, text, images: images.length ? images : undefined }).then(say);
        }}
        onStop={() => void bridge.request('session.stop', { sessionId }).then(say)}
        onContinue={() => void bridge.request('session.continue', { sessionId }).then(say)}
        onResume={() => void bridge.request('session.resume', { sessionId }).then(say)}
        onOption={(optionId, value) => void (optionId === CAREFUL ? bridge.request('session.setCareful', { sessionId, level: value as 'fast' | 'balanced' | 'thorough' }) : bridge.request('session.setOption', { sessionId, optionId, value })).then(say)}
      />
    </div>
  );
}

const CAREFUL = 'relay:careful';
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

/**
 * The last line of a chat: what is happening right now. An agent at work, an agent waiting for the
 * agents it gave work to, or nothing when the chat is simply waiting for the user's next message.
 */
export function NowLine({ agent, busy, waitingOn, asking }: { agent: string; busy: boolean; waitingOn: string[]; asking: boolean }) {
  if (asking) {
    return null;
  }
  if (busy) {
    return (
      <div className="now-line" role="status">
        <RelayMark /> {agent} is working…
      </div>
    );
  }
  if (waitingOn.length) {
    return (
      <div className="now-line waiting" role="status">
        <RelayMark /> {agent} is waiting for {waitingOn.length === 1 ? waitingOn[0] : `${waitingOn.slice(0, -1).join(', ')} and ${waitingOn.at(-1)}`}. {waitingOn.length === 1 ? 'Its report' : 'Their reports'} will arrive here, and {agent} carries on then. You do not need to do anything.
      </div>
    );
  }
  return null;
}

/** How long ago, in a few plain words. */
const ago = (then: number, now: number) => {
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 60 * 24 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / (60 * 24))} d ago`;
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
      <div className="start-box">
        <textarea
          rows={4}
          autoFocus
          value={props.text}
          placeholder={chosen?.isDefault ? `Describe the work. ${chosen.name} plans it and brings in the right agents.` : chosen ? `Tell ${chosen.name} what you need.` : 'Describe the work.'}
          aria-label="What you want to do"
          onChange={(event) => props.onText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && ready) {
              event.preventDefault();
              props.onStart();
            }
          }}
        />
        <div className="start-bar">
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
          <button type="button" className="btn primary" disabled={!ready} onClick={props.onStart}>
            {props.starting ? 'Starting…' : props.text.trim() ? 'Start' : 'Start without a message'}
          </button>
        </div>
      </div>
      {props.problem ? (
        <div className="problem" role="alert">
          {props.problem}
        </div>
      ) : null}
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
function Start({ bridge, onStarted }: { bridge: Bridge; onStarted(sessionId: string): void }) {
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
    const off = bridge.onTeam(offers);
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
    if (text.trim()) {
      await bridge.request('session.send', { sessionId: answer.value.id, text: text.trim() });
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
      onText={setText}
      onStart={() => void start()}
      onOpen={(id) => void bridge.host('host.openChat', { sessionId: id })}
    />
  );
}
