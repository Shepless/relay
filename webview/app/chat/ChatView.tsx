import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import type { AgentInfo } from '../../../src/shared/contracts/runtimeApi';
import type { Bridge } from '../bridge';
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
    ...helping,
    stop: (id) => void bridge.request('session.stop', { sessionId: id }).then(say),
    openJob: (runId) => void bridge.host('host.openRun', { runId }),
  };
  const options = (Array.isArray(session.runner?.options) ? session.runner.options : []) as RunnerOptionView[];

  return (
    <div className="chat">
      <header className="chat-head">
        <span className="chat-agent">{session.agentName}</span>
        <span className={`chat-state chat-state-${session.state}`}>{STATE_LABEL[session.state] ?? session.state}</span>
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
      </div>
      {!pending.tracked ? <div className="pending-note">This folder is not in git, so Relay cannot show or undo what the agent changes here.</div> : null}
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
        options={session.parentSessionId ? options : [...options, { id: CAREFUL, category: 'other', label: 'How careful work started from this chat is. Quick: built and tested. Balanced: and reviewed. Careful: and a second opinion from another model family.', current: String(session.runner?.careful ?? 'balanced'), values: [{ id: 'fast', label: 'Quick' }, { id: 'balanced', label: 'Balanced' }, { id: 'thorough', label: 'Careful' }] }]}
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

const STATE_LABEL: Record<string, string> = {
  starting: 'Starting',
  idle: 'Idle',
  working: 'Working',
  needs_user: 'Waiting for you',
  stopped: 'Closed',
  failed: 'Problem',
  interrupted: 'Cut off',
};

/** A new chat: pick the agent and the folder, then it opens. */
function Start({ bridge, onStarted }: { bridge: Bridge; onStarted(sessionId: string): void }) {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [folders, setFolders] = useState<{ name: string; path: string }[]>([]);
  const [agent, setAgent] = useState('');
  const [folder, setFolder] = useState('');
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  useEffect(() => {
    void bridge.request('agents.list', {}).then((answer) => {
      if (answer.ok) {
        setAgents(answer.value);
        setAgent((current) => current || (answer.value.find((candidate) => candidate.isDefault) ?? answer.value[0])?.name || '');
      }
    });
    void bridge.host('host.folders', {}).then((answer) => {
      if (answer.ok) {
        setFolders(answer.value.folders);
        setFolder((current) => current || answer.value.folders[0]?.path || '');
      }
    });
  }, [bridge]);

  const start = async () => {
    setStarting(true);
    setProblem(undefined);
    const answer = await bridge.request('session.open', { agentName: agent, cwd: folder });
    setStarting(false);
    if (answer.ok) {
      onStarted(answer.value.id);
    } else {
      setProblem(answer.error.issues[0] || 'The agent could not be started.');
    }
  };

  return (
    <div className="start">
      <h1>New chat</h1>
      {!folders.length ? <p className="empty">Open a folder first: a chat runs in a folder.</p> : null}
      <label>
        Agent
        <select value={agent} onChange={(event) => setAgent(event.target.value)}>
          {agents.map((candidate) => (
            <option key={candidate.name} value={candidate.name}>
              {candidate.name}
            </option>
          ))}
        </select>
      </label>
      {agents.find((candidate) => candidate.name === agent)?.description ? <p className="hint">{agents.find((candidate) => candidate.name === agent)?.description}</p> : null}
      {folders.length > 1 ? (
        <label>
          Folder
          <select value={folder} onChange={(event) => setFolder(event.target.value)}>
            {folders.map((candidate) => (
              <option key={candidate.path} value={candidate.path}>
                {candidate.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <button type="button" className="primary" disabled={!agent || !folder || starting} onClick={() => void start()}>
        {starting ? 'Starting…' : 'Start'}
      </button>
      {problem ? (
        <div className="problem" role="alert">
          {problem}
        </div>
      ) : null}
    </div>
  );
}
