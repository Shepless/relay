import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import type { RuntimeResult, StreamDelta } from '../../../src/shared/contracts/runtimeApi';
import { sameValue } from '../../../src/shared/patch';

type Answer = RuntimeResult<'session.transcript'>;

/**
 * A chat as the window holds it while it is open: what the engine answered, with its items by id. While a reply
 * streams the window asks only for the items written since the newest it has (`newest`) and puts them onto this
 * (`mergeTranscript`): an item, a turn or the session that did not change stays the same object, so nothing made
 * from it is worked out or drawn again.
 */
export interface Kept {
  session: Session;
  turns: Turn[];
  /** In transcript order. */
  items: Item[];
  draft: string;
  byId: Map<string, Item>;
  /** When the newest item held was written: what the next reading asks from. */
  newest: number;
}

/**
 * What is held, with an answer put onto it. `whole`: the answer is the whole chat (the first reading, or one made
 * because of a doubt); otherwise it is only what was written since `held.newest`. Returns `held` itself when the
 * answer says nothing new, and undefined when what is held would not add up to the chat the engine has (its count of
 * items and the sum of their revisions, `total`): something was missed, and the caller reads the whole chat.
 */
export function mergeTranscript(held: Kept | undefined, answer: Answer, whole: boolean): Kept | undefined {
  if (!whole && (!held || held.session.id !== answer.session.id)) {
    return undefined;
  }
  const before = held && held.session.id === answer.session.id ? held : undefined;
  const byId = whole || !before ? new Map<string, Item>() : new Map(before.byId);
  let changed = whole && !!before && before.byId.size !== answer.items.length;
  let newest = whole || !before ? 0 : before.newest;
  for (const item of answer.items) {
    const had = before?.byId.get(item.itemId);
    if (had && had.revision === item.revision && had.updatedAt === item.updatedAt) {
      // (the one already held: the same object, so what is drawn from it is not drawn again)
      byId.set(item.itemId, had);
    } else if (had && !whole && had.revision > item.revision) {
      // (an answer that left before a newer one arrived: what is held is newer)
      continue;
    } else {
      byId.set(item.itemId, item);
      changed = true;
    }
    newest = Math.max(newest, item.updatedAt);
  }
  let revisions = 0;
  for (const item of byId.values()) {
    revisions += item.revision;
  }
  // (a whole answer is the chat: only a part put onto what was held can fail to add up)
  if (!whole && (byId.size !== answer.total.items || revisions !== answer.total.revisions)) {
    return undefined;
  }
  const items = !changed && before ? before.items : [...byId.values()].sort((a, b) => a.ordinal - b.ordinal);
  const turns = keptList(before?.turns, answer.turns);
  const session = before && sameValue(before.session, answer.session) ? before.session : answer.session;
  if (before && items === before.items && turns === before.turns && session === before.session && before.draft === answer.draft) {
    return before;
  }
  return { session, turns, items, draft: answer.draft, byId, newest };
}

/** The turns as answered, each one that says what it said being the object from before; the list itself too, when all are. */
function keptList(before: Turn[] | undefined, next: Turn[]): Turn[] {
  if (!before) {
    return next;
  }
  const was = new Map(before.map((turn) => [turn.id, turn]));
  const out = next.map((turn) => {
    const had = was.get(turn.id);
    return had && sameValue(had, turn) ? had : turn;
  });
  return out.length === before.length && out.every((turn, index) => turn === before[index]) ? before : out;
}

/** The text of an item as the live line has it: ahead of the store while a reply or a thought is written. */
export interface LiveText {
  kind: StreamDelta['kind'];
  text: string;
}

const textOf = (item: Item | undefined): string => (item && typeof item.payload.text === 'string' ? item.payload.text : '');

/**
 * Puts the words a delta carries onto what is live of its item. Only ever at the end: the delta follows on from the
 * live text, or from the stored text when the live line has nothing yet for it (a chat opened mid-reply). A delta that
 * follows on from neither (one was missed) is left: the store has the words a moment later. True when it was placed.
 */
export function placeDelta(live: Map<string, LiveText>, delta: StreamDelta, stored: Item | undefined): boolean {
  const had = live.get(delta.itemId)?.text;
  const kept = textOf(stored);
  const base = had !== undefined && had.length >= delta.offset ? had : kept.length >= delta.offset ? kept : undefined;
  if (base === undefined) {
    return false;
  }
  live.set(delta.itemId, { kind: delta.kind, text: base.slice(0, delta.offset) + delta.text });
  return true;
}

/** Lets go of what the store has caught up with: the live line is only ever ahead of it. */
export function liveCaughtUp(live: Map<string, LiveText>, kept: Kept): void {
  for (const [itemId, entry] of live) {
    const stored = kept.byId.get(itemId);
    if (stored && textOf(stored).length >= entry.text.length) {
      live.delete(itemId);
    }
  }
}

/**
 * The chat as it is drawn: what is held, with each item the live line is ahead on carrying the live text. Only those
 * items are new objects; every other one, and so everything drawn from it, is the one from before.
 */
export function withLive(kept: Kept, live: ReadonlyMap<string, LiveText>): Kept {
  if (!live.size) {
    return kept;
  }
  let changed = false;
  const items = kept.items.map((item) => {
    const entry = live.get(item.itemId);
    if (!entry || item.kind !== entry.kind || entry.text.length <= textOf(item).length) {
      return item;
    }
    changed = true;
    return { ...item, payload: { ...item.payload, text: entry.text } };
  });
  return changed ? { ...kept, items } : kept;
}
