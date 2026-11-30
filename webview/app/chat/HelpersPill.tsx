import { useEffect, useState, useSyncExternalStore } from 'react';
import type { WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Bridge } from '../bridge';
import { STATE } from '../ui';
import { HelperRow } from './Exchange';

/**
 * The helpers pill in the head of a chat, beside "Earlier chats" (the owner, 2026-11-30): how many helpers this
 * chat's agent started in it, while any is working or has finished without being opened. It opens a small list of
 * the same rows as the "Sent to N helpers" card; a row opens that helper's chat.
 */
export interface HelpersPill {
  count: number;
  /** Any of them still at work: the dot is the working blue. */
  working: boolean;
  /** All of them finished, and some not opened yet: "· done", the dot quiet. */
  done: boolean;
  shown: boolean;
}

/** A helper still at it: starting, working, or waiting on the owner. Anything else is finished. */
const AT_WORK: ReadonlySet<WorkNode['state']> = new Set(['starting', 'working', 'waiting']);

/** The one rule for the pill: whether it shows and what it says. No helpers, none. */
export function helpersPill(chat: { sessionId: string }, helpers: readonly WorkNode[], opened: ReadonlySet<string>): HelpersPill | null {
  const mine = helpers.filter((node) => node.sessionId !== chat.sessionId);
  if (!mine.length) {
    return null;
  }
  const working = mine.some((node) => AT_WORK.has(node.state));
  const unopened = mine.some((node) => !AT_WORK.has(node.state) && !opened.has(node.sessionId));
  return { count: mine.length, working, done: !working && unopened, shown: working || unopened };
}

/** What the pill says: "2 helpers", or "2 helpers · done". Never what they are doing now. */
export const pillSaid = (pill: HelpersPill): string => `${pill.count} ${pill.count === 1 ? 'helper' : 'helpers'}${pill.done ? ' · done' : ''}`;

// Which helpers' chats the owner has opened: kept in the window's own store (as the panels are), so it holds over a reload
const KEY = 'relay.helpers.opened';
let opened: ReadonlySet<string> | undefined;
const listeners = new Set<() => void>();

function openedNow(): ReadonlySet<string> {
  if (!opened) {
    opened = new Set();
    try {
      const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;
      if (Array.isArray(kept)) {
        opened = new Set(kept.filter((id): id is string => typeof id === 'string'));
      }
    } catch {
      // (nothing kept, or it cannot be read here: none opened)
    }
  }
  return opened;
}

/** A helper's chat was opened: it no longer keeps the pill up once it is finished. */
export function markOpened(sessionId: string): void {
  const now = openedNow();
  if (now.has(sessionId)) {
    return;
  }
  // (the newest 500 are plenty: a helper's chat opened long ago is long finished)
  opened = new Set([...now, sessionId].slice(-500));
  try {
    localStorage.setItem(KEY, JSON.stringify([...opened]));
  } catch {
    // (not kept here: it still holds while Relay is open)
  }
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener));

export function useOpenedHelpers(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, openedNow, openedNow);
}

/** The pill's rows: the card's, one a helper, each opening its chat and marking it opened. */
export function pillRows(helpers: readonly WorkNode[], open: (sessionId: string) => void): { key: string; agent: string; title: string; word: string; tone: string; onOpen(): void }[] {
  return helpers.map((node) => ({
    key: node.sessionId,
    agent: node.agent,
    title: node.headline ?? '',
    word: node.word ?? STATE[node.state].word,
    tone: node.tone ?? STATE[node.state].tone,
    onOpen: () => (markOpened(node.sessionId), open(node.sessionId)),
  }));
}

/** The pill itself, from what `helpersPill` decided; nothing when it is not shown. Its list is a kit pop under it. */
export function HelpersPillView({ pill, helpers, onOpen, startOpen = false }: { pill: HelpersPill | null; helpers: readonly WorkNode[]; onOpen(sessionId: string): void; startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  if (!pill?.shown) {
    return null;
  }
  return (
    <span className="k-menu k-hpill-wrap" onBlur={(event) => (event.currentTarget.contains(event.relatedTarget as Node | null) ? undefined : setOpen(false))}>
      <button type="button" className={`k-hpill${pill.working ? ' k-hpill-work' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`k-map-dot${pill.working ? ' k-map-dot-work' : ''}`} aria-hidden="true" />
        {pillSaid(pill)}
      </button>
      <span className="k-menu-list k-hpill-list" role="menu" hidden={!open}>
        {pillRows(helpers, (id) => (setOpen(false), onOpen(id))).map(({ key, ...row }) => (
          <HelperRow key={key} role="menuitem" {...row} />
        ))}
      </span>
    </span>
  );
}

/** The pill for one chat, read live: the helpers its agent started in it (the work under it), and which were opened. */
export function HelpersPillFor({ bridge, sessionId, onOpen }: { bridge: Pick<Bridge, 'request' | 'onChanges'>; sessionId: string; onOpen(sessionId: string): void }) {
  const [helpers, setHelpers] = useState<readonly WorkNode[]>([]);
  const opened = useOpenedHelpers();
  useEffect(() => {
    let live = true;
    let later = 0;
    const read = () => void bridge.request('session.work', { sessionId }).then((answer) => (live && answer.ok ? setHelpers(answer.value.root.children) : undefined));
    read();
    const off = bridge.onChanges((events) => {
      if (events.some((event) => event.table === 'dispatches' || event.table === 'tasks' || event.table === 'sessions')) {
        // (helpers stream as they work: a read every few hundred milliseconds is plenty for a count)
        later ||= window.setTimeout(() => ((later = 0), read()), 300);
      }
    });
    return () => ((live = false), off(), clearTimeout(later));
  }, [bridge, sessionId]);
  return <HelpersPillView pill={helpersPill({ sessionId }, helpers, opened)} helpers={helpers.filter((node) => node.sessionId !== sessionId)} onOpen={onOpen} />;
}
