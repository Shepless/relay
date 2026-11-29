import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { WorkNode, WorkState } from '../../src/shared/contracts/dashboard';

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

/**
 * The time for what says "4 min ago" on Relay's own pages: read again every 20 seconds, here, and handed only to
 * the pages that print a time (`useClock`). The window around them is not drawn again when it ticks.
 */
const Clock = createContext<number | undefined>(undefined);
export function ClockProvider({ children }: { children: ReactNode }) {
  const now = useNow(true, 20_000);
  return <Clock.Provider value={now}>{children}</Clock.Provider>;
}
/** The time now, for a page that prints times: the one it is given (a fixed one, in a test or a mock-up), else the shared clock's. */
export function useClock(given?: number): number {
  const shared = useContext(Clock);
  return given ?? shared ?? Date.now();
}

export function elapsed(since: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - since) / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s` : `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
}

/** True when anything in the tree is timing, so the clock should tick. */
export function timing(node: WorkNode): boolean {
  return ((node.state === 'working' || node.state === 'starting') && node.since !== null) || node.children.some(timing);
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
        className="k-btn k-btn-quiet k-btn-icon title-pencil"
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
