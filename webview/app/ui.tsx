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
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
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
export function AgentNode({ node, from, now, actions, open: startOpen = false }: { node: WorkNode; from: string | undefined; now: number; actions: NodeActions; open?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const busy = node.state === 'working' || node.state === 'starting';
  return (
    <div className={`node tone-${STATE[node.state].tone}`} data-session={node.sessionId}>
      <button type="button" className="node-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <StateMark state={node.state} />
        <span className="node-agent">{from ? `${from} → ${node.agent}` : node.agent}</span>
        {node.headline ? <span className="node-headline">{node.headline}</span> : <span className="node-headline" />}
        <span className={`pill tone-${STATE[node.state].tone}`}>{STATE[node.state].word}</span>
        {busy && node.since ? <span className="node-time">{elapsed(node.since, now)}</span> : null}
      </button>
      <div className={`node-activity tone-${STATE[node.state].tone}`}>{node.activity}</div>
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
      {node.children.length ? (
        <div className="node-children">
          {node.children.map((child) => (
            <AgentNode key={child.sessionId} node={child} from={node.agent} now={now} actions={actions} />
          ))}
        </div>
      ) : null}
    </div>
  );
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
