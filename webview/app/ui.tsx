import { useEffect, useState, type ReactNode } from 'react';
import type { LoopStory, WorkNode, WorkState } from '../../src/shared/contracts/dashboard';
import { Markdown } from './Markdown';

/** A VS Code codicon, as decoration: the words beside it carry the meaning. */
export function Icon({ name }: { name: string }) {
  return <span className={`codicon codicon-${name}`} aria-hidden="true" />;
}

/** The Relay mark, turning while an agent works. */
export function RelayMark() {
  return (
    <span className="relay-mark" aria-hidden="true">
      <svg viewBox="0 0 16 16">
        <path className="a1" d="M11.02 3.52A5.4 5.4 0 0 1 13.39 7.62" />
        <path className="a2" d="M10.37 12.85A5.4 5.4 0 0 1 5.63 12.85" />
        <path className="a3" d="M2.61 7.62A5.4 5.4 0 0 1 4.98 3.52" />
      </svg>
    </span>
  );
}

/** The one vocabulary for an agent's state: always a word, with the same icon and colour everywhere. */
export const STATE: Record<WorkState, { word: string; icon: string; tone: string }> = {
  starting: { word: 'Starting', icon: 'loading', tone: 'working' },
  working: { word: 'Working', icon: 'loading', tone: 'working' },
  waiting: { word: 'Waiting for you', icon: 'bell', tone: 'waiting' },
  done: { word: 'Done', icon: 'pass-filled', tone: 'done' },
  idle: { word: 'Idle', icon: 'circle-large-outline', tone: 'idle' },
  failed: { word: 'Problem', icon: 'error', tone: 'failed' },
  stopped: { word: 'Stopped', icon: 'circle-slash', tone: 'idle' },
  cut_off: { word: 'Cut off', icon: 'debug-disconnect', tone: 'failed' },
  unknown: { word: 'Lost track', icon: 'question', tone: 'waiting' },
};

export function StateMark({ state }: { state: WorkState }) {
  return <span className={`node-status tone-${STATE[state].tone}`}>{state === 'working' || state === 'starting' ? <RelayMark /> : <Icon name={STATE[state].icon} />}</span>;
}

/** The time now, read again every second while anything on screen is timing. */
export function useNow(active: boolean, everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs]);
  return now;
}

export function elapsed(since: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - since) / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s` : `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
}

export interface NodeActions {
  openChat(sessionId: string): void;
  stop?(sessionId: string): void;
  openLink?(href: string): void;
}

/**
 * One agent in a tree of work: who gave it the work, what the work is, its state in words, and one
 * line on what it is doing now. Its result and reasons open on click; the agents helping it are
 * nested under it with a line down the left. Drawn the same in the chat and on the Dashboard.
 */
export function AgentNode({ node, from, now, actions, open: startOpen = false, loops = [] }: { node: WorkNode; from: string | undefined; now: number; actions: NodeActions; open?: boolean; loops?: LoopStory[] }) {
  const [open, setOpen] = useState(startOpen);
  const busy = node.state === 'working' || node.state === 'starting';
  // An agent that has finished its own reply while agents it gave work to are still at it is not "idle":
  // it is waiting for them, and that is what its row says
  const waitingOn = busy || node.state === 'waiting' ? [] : activeUnder(node);
  const pill = waitingOn.length ? { tone: 'working', word: `Waiting for ${waitingOn.length === 1 ? waitingOn[0] : `${waitingOn.length} agents`}` } : STATE[node.state];
  return (
    <div className={`node tone-${STATE[node.state].tone}`} data-session={node.sessionId}>
      <button type="button" className="node-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        {waitingOn.length ? (
          <span className="node-status tone-working">
            <Icon name="watch" />
          </span>
        ) : (
          <StateMark state={node.state} />
        )}
        <span className="node-agent">{from ? `${from} → ${node.agent}` : node.agent}</span>
        {node.headline ? <span className="node-headline">{node.headline}</span> : <span className="node-headline" />}
        <span className={`pill tone-${pill.tone}`}>{pill.word}</span>
        {busy && node.since ? <span className="node-time">{elapsed(node.since, now)}</span> : null}
      </button>
      <div className={`node-activity tone-${STATE[node.state].tone}`}>{waitingOn.length ? `${node.agent} carries on when ${waitingOn.length === 1 ? `${waitingOn[0]} reports` : 'they report'} back.` : node.activity}</div>
      {open ? (
        <div className="node-detail">
          {node.reasons.length ? (
            <div className="work-pills">
              {node.reasons.map((reason) => (
                <span key={reason} className="work-pill">
                  {reason}
                </span>
              ))}
            </div>
          ) : null}
          {node.result ? <Markdown text={node.result} onLink={actions.openLink} /> : <span className="hint">No result yet.</span>}
          <div className="node-actions">
            <button type="button" className="btn sm" onClick={() => actions.openChat(node.sessionId)}>
              <Icon name="comment" /> Open its chat
            </button>
            {busy && actions.stop ? (
              <button type="button" className="btn sm danger" onClick={() => actions.stop?.(node.sessionId)}>
                <Icon name="debug-stop" /> Stop
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {node.children.length || loops.some((story) => story.state === 'running') ? (
        <div className="node-children">
          {grouped(node.children, loops).map((part) =>
            part.story ? (
              // A build, check and review sits in the tree where its agents are, with them inside it
              <LoopCard key={part.story.loopId} story={part.story}>
                {part.nodes.map((child) => (
                  <AgentNode key={child.sessionId} node={child} from={node.agent} now={now} actions={actions} />
                ))}
              </LoopCard>
            ) : (
              part.nodes.map((child) => <AgentNode key={child.sessionId} node={child} from={node.agent} now={now} actions={actions} />)
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

/** The agents under a node that are at work or need the user, each once. */
export function activeUnder(node: WorkNode): string[] {
  const names: string[] = [];
  const walk = (child: WorkNode) => {
    if ((child.state === 'working' || child.state === 'starting' || child.state === 'waiting') && !names.includes(child.agent)) {
      names.push(child.agent);
    }
    child.children.forEach(walk);
  };
  node.children.forEach(walk);
  return names;
}

/**
 * An agent's helpers in the order they were started, with the helpers of each build, check and
 * review gathered into it. One still starting, with no helper yet, is shown too; a finished one
 * whose helpers are not here is not.
 */
export function grouped(children: WorkNode[], loops: LoopStory[]): { story: LoopStory | undefined; nodes: WorkNode[] }[] {
  const parts: { story: LoopStory | undefined; nodes: WorkNode[] }[] = [];
  const placed = new Set<string>();
  for (const child of children) {
    const story = child.dispatchId ? loops.find((candidate) => candidate.dispatchIds.includes(child.dispatchId as string)) : undefined;
    if (!story) {
      const last = parts.at(-1);
      if (last && !last.story) {
        last.nodes.push(child);
      } else {
        parts.push({ story: undefined, nodes: [child] });
      }
    } else if (placed.has(story.loopId)) {
      parts.find((part) => part.story?.loopId === story.loopId)?.nodes.push(child);
    } else {
      placed.add(story.loopId);
      parts.push({ story, nodes: [child] });
    }
  }
  for (const story of loops.filter((candidate) => candidate.state === 'running' && !placed.has(candidate.loopId))) {
    parts.push({ story, nodes: [] });
  }
  return parts;
}

/** True when anything in the tree is timing, so the clock should tick. */
export function timing(node: WorkNode): boolean {
  return ((node.state === 'working' || node.state === 'starting') && node.since !== null) || node.children.some(timing);
}

const LOOP_STATE: Record<LoopStory['state'], string> = { running: 'under way', approved: 'approved', changes_needed: 'changes needed', failed: 'did not finish', stopped: 'stopped', interrupted: 'cut off' };

/** A build, check and review as one card: its state, then one line per try. */
export function LoopCard({ story, onOpenJob, children }: { story: LoopStory; onOpenJob?(): void; children?: ReactNode }) {
  const tone = story.state === 'approved' ? 'done' : story.state === 'running' ? 'working' : 'failed';
  return (
    <details className={`loop tone-${tone}`} open={story.state === 'running'}>
      <summary>
        <Icon name="sync" />
        <span className="loop-title">Build, check and review: {story.title}</span>
        <span className={`pill tone-${tone}`}>
          {LOOP_STATE[story.state]}
          {story.state === 'running' ? `, try ${story.tries} of ${story.maxTries}` : story.state === 'approved' ? ` on try ${story.tries}` : ` after ${story.tries} ${story.tries === 1 ? 'try' : 'tries'}`}
        </span>
      </summary>
      <div className="loop-body">
        {story.lines.map((line) => (
          <div key={line.attempt} className="loop-line">
            <span className="node-round">Try {line.attempt}</span>
            <span>{line.text}</span>
          </div>
        ))}
        {!story.lines.length ? <span className="hint">Starting…</span> : null}
        {children}
        {onOpenJob ? (
          <button type="button" className="link" onClick={onOpenJob}>
            Open the job
          </button>
        ) : null}
      </div>
    </details>
  );
}

/**
 * A chat's title, with a pencil to change it. Typing a name and pressing Enter saves it; an empty
 * name goes back to what was first asked in the chat.
 */
export function TitleEdit({ title, fallback, onSave }: { title: string | undefined; fallback: string; onSave(title: string): void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  if (editing) {
    const done = (save: boolean) => {
      setEditing(false);
      if (save && text.trim() !== (title ?? '')) {
        onSave(text.trim());
      }
    };
    return (
      <input
        className="title-input"
        type="text"
        autoFocus
        value={text}
        maxLength={80}
        placeholder="Name this chat"
        aria-label="Name this chat"
        onChange={(event) => setText(event.target.value)}
        onBlur={() => done(true)}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') {
            done(true);
          } else if (event.key === 'Escape') {
            done(false);
          }
        }}
      />
    );
  }
  return (
    <>
      <span className={`chat-title${title ? '' : ' unnamed'}`} title={title ?? fallback}>
        {title ?? fallback}
      </span>
      <span
        role="button"
        tabIndex={0}
        className="icon-btn title-pencil"
        title="Name this chat"
        aria-label="Name this chat"
        onClick={(event) => {
          event.stopPropagation();
          setText(title ?? '');
          setEditing(true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            setText(title ?? '');
            setEditing(true);
          }
        }}
      >
        <Icon name="edit" />
      </span>
    </>
  );
}

/** How long ago, in a few plain words. */
export const ago = (then: number, now: number) => {
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 60 * 24 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / (60 * 24))} d ago`;
};

/** A link's address made readable; one that is not valid escaping (a bare %) is kept as written, never an error. */
export function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
