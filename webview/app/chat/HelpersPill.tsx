import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Bridge } from '../bridge';
import { STATE } from '../ui';
import { HelperRow } from './Exchange';

/**
 * The helpers pill in the head of a chat, beside "Earlier chats" (the owner, 2026-11-30): the helpers this chat's
 * agent started in it that are working, and the finished ones not opened yet. It opens a slim list of the same rows
 * as the "Sent to N helpers" card; a row opens that helper's chat. A finished one, once opened, leaves it (it stays
 * in Earlier chats).
 */
export interface HelpersPill {
  /** Still at it: first in the list, and the dot is the working blue. */
  atWork: readonly WorkNode[];
  /** Finished and not opened yet: "N new", folded into one line in the list. */
  fresh: readonly WorkNode[];
  shown: boolean;
}

/** A helper still at it: starting, working, or waiting on the owner. Anything else is finished. */
const AT_WORK: ReadonlySet<WorkNode['state']> = new Set(['starting', 'working', 'waiting']);

/** At most this many helper rows in the list; the rest are "+N more in Earlier chats". */
export const PILL_ROWS = 6;

/** The one rule for the pill: whether it shows, what it says, and what its list holds. No helpers, none. */
export function helpersPill(chat: { sessionId: string }, helpers: readonly WorkNode[], opened: ReadonlySet<string>): HelpersPill | null {
  const mine = helpers.filter((node) => node.sessionId !== chat.sessionId);
  if (!mine.length) {
    return null;
  }
  const atWork = mine.filter((node) => AT_WORK.has(node.state));
  const fresh = mine.filter((node) => !AT_WORK.has(node.state) && !opened.has(node.sessionId));
  return { atWork, fresh, shown: atWork.length > 0 || fresh.length > 0 };
}

/** What the pill says: "2 working · 6 new", a part left out when its count is 0. Never what they are doing now. */
export const pillSaid = (pill: HelpersPill): string => [pill.atWork.length ? `${pill.atWork.length} working` : '', pill.fresh.length ? `${pill.fresh.length} new` : ''].filter(Boolean).join(' · ');

/**
 * The list under the pill, from `helpersPill`: the working ones, then the new ones folded into one line
 * ("N done · new ›") until it is unfolded in place; at most `PILL_ROWS` helper rows, the rest "+N more in Earlier chats".
 */
export function pillList(pill: HelpersPill, unfolded: boolean): { rows: readonly WorkNode[]; fold: string | null; more: number } {
  const listed = unfolded ? [...pill.atWork, ...pill.fresh] : pill.atWork;
  return {
    rows: listed.slice(0, PILL_ROWS),
    fold: pill.fresh.length && !unfolded ? `${pill.fresh.length} done · new ›` : null,
    more: Math.max(0, listed.length - PILL_ROWS),
  };
}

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
export const markOpened = (sessionId: string): void => markAllOpened([sessionId]);

/** "Mark all seen": each of these counts as opened, kept in one write. */
export function markAllOpened(sessionIds: readonly string[]): void {
  const now = openedNow();
  const added = sessionIds.filter((id) => !now.has(id));
  if (!added.length) {
    return;
  }
  // (the newest 500 are plenty: a helper's chat opened long ago is long finished)
  opened = new Set([...now, ...added].slice(-500));
  try {
    localStorage.setItem(KEY, JSON.stringify([...opened]));
  } catch {
    // (not kept here: it still holds while Relay is open)
  }
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener));

/** The helpers' chats the owner has opened, as kept now. */
export const openedHelpers = (): ReadonlySet<string> => openedNow();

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
export function HelpersPillView({ pill, onOpen, startOpen = false, startUnfolded = false }: { pill: HelpersPill | null; onOpen(sessionId: string): void; startOpen?: boolean; startUnfolded?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [unfolded, setUnfolded] = useState(startUnfolded);
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) {
      return;
    }
    const away = (event: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('keydown', key);
    };
  }, [open]);
  if (!pill?.shown) {
    return null;
  }
  const working = pill.atWork.length > 0;
  const list = pillList(pill, unfolded);
  return (
    <span ref={wrap} className="k-menu k-hpill-wrap" onBlur={(event) => (event.currentTarget.contains(event.relatedTarget as Node | null) ? undefined : setOpen(false))}>
      <button type="button" className={`k-hpill${working ? ' k-hpill-work' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`k-map-dot${working ? ' k-map-dot-work' : ''}`} aria-hidden="true" />
        {pillSaid(pill)}
      </button>
      <span className="k-menu-list k-hpill-list" role="menu" hidden={!open}>
        {pillRows(list.rows, (id) => (setOpen(false), onOpen(id))).map(({ key, ...row }) => (
          <HelperRow key={key} role="menuitem" {...row} />
        ))}
        {list.fold ? (
          <button type="button" role="menuitem" className="k-menu-item" aria-expanded="false" onClick={() => setUnfolded(true)}>
            {list.fold}
          </button>
        ) : null}
        {list.more ? <span className="k-menu-item k-hpill-more">+{list.more} more in Earlier chats</span> : null}
        {pill.fresh.length ? (
          <button type="button" role="menuitem" className="k-menu-item" onClick={() => markAllOpened(pill.fresh.map((node) => node.sessionId))}>
            Mark all seen
          </button>
        ) : null}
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
  return <HelpersPillView pill={helpersPill({ sessionId }, helpers, opened)} onOpen={onOpen} />;
}
