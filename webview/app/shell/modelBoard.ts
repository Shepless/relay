import { sliceWaits, type NeedKind } from '../../../src/shared/needs';
import type { SliceEntry } from './model';

/** The Board's columns (the owner, 2026-11-27; "In review" went on 2026-11-29, when nothing was left to wait for the owner before a merge): where a slice is, from planned to merged. */
export type BoardColumn = 'todo' | 'progress' | 'failed' | 'done';
export const BOARD_COLUMNS: { id: BoardColumn; name: string; says: string; empty: string }[] = [
  { id: 'todo', name: 'To do', says: 'planned', empty: 'Nothing waiting to be built.' },
  { id: 'progress', name: 'In progress', says: 'Relay moves these', empty: 'Nothing is being worked on.' },
  { id: 'failed', name: 'Failed', says: 'Relay could not finish', empty: 'Nothing failed.' },
  { id: 'done', name: 'Done', says: 'merged', empty: 'Nothing merged yet.' },
];

/**
 * Which column of the Board a slice is in, read from where it stands (its phase). Planned, and stopped by the owner:
 * To do. Being built, tested, checked or merged: In progress. It could not be finished, and that is not settled yet:
 * Failed. Merged: Done.
 */
export function boardColumnOf(entry: Pick<SliceEntry, 'slice' | 'phase' | 'group'>): BoardColumn {
  switch (entry.phase) {
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    case 'plan':
    case 'stopped':
      return 'todo';
    default:
      return 'progress';
  }
}

/**
 * What "Start all" at the top of the Board's To do column starts (the owner, 2026-11-30): every planned slice among
 * those given (the column as it is shown: one milestone's, when the Board shows one) that a drag to In progress would
 * build (`boardMove`): its plan is written, and it is not already queued. Never one the owner stopped: that one is
 * theirs to start again. In the order they can be built: a slice after those it needs, else in the plan's order.
 * Empty when nothing is planned, or all of it is queued already: then there is no button.
 */
export function startAllOf(entries: SliceEntry[]): SliceEntry[] {
  const planned = entries.filter((entry) => entry.phase === 'plan' && boardColumnOf(entry) === 'todo' && 'do' in boardMove(entry, 'progress'));
  const byPath = new Map(planned.map((entry) => [entry.slice.specPath, entry]));
  const ordered: SliceEntry[] = [];
  const placed = new Set<string>();
  const place = (entry: SliceEntry, seen: ReadonlySet<string>) => {
    const { specPath } = entry.slice;
    // (a loop in what needs what is not followed for ever)
    if (placed.has(specPath) || seen.has(specPath)) {
      return;
    }
    for (const need of entry.slice.needs) {
      const before = byPath.get(need);
      if (before) {
        place(before, new Set([...seen, specPath]));
      }
    }
    placed.add(specPath);
    ordered.push(entry);
  };
  planned.forEach((entry) => place(entry, new Set()));
  return ordered;
}

/** What the owner has to do about a slice, by kind, each with its own colour wherever it is shown. Null: nothing. */
export type ActionKind = NeedKind;
/**
 * A milestone's short name as the screens show it: the tag the plan gives it ("M5", and "Side" for Side Requests),
 * which the engine gave once and keeps (`MilestoneTags`). No screen works one out. (A plan made before tags were
 * given has none: its id is shown, as it was.)
 */

export const ACTION_WORD: Record<ActionKind, string> = { question: 'Question', failed: 'Failed', limit: 'Usage limit', release: 'Release' };

/** Which kind of action a slice needs, read from the one rule of what waits for the owner (its group): a question, or a failure. */
export function actionOf(entry: Pick<SliceEntry, 'slice' | 'phase' | 'group' | 'question'>): 'question' | 'failed' | null {
  if (entry.question && entry.phase !== 'done') {
    return 'question';
  }
  if (entry.group !== 'needs') {
    return null;
  }
  // (a slice its check and its builder could not settle asks the owner to choose: a question, as needKindOf says)
  return sliceWaits(entry.slice) === 'settle' ? 'question' : 'failed';
}

/** What dropping a slice's card on a column does: one of the owner's own actions, or nothing, with why. */
export type BoardMove = { do: 'build' | 'stop' | 'retry' } | { no: string | null };

/**
 * A drag on the Board is a real action or it is refused, said once here (the owner, 2026-11-27): To do → In progress
 * builds it (now, or by itself as soon as it can: Build when ready); In progress → To do stops it, keeping its work;
 * Failed → In progress tries it again. Relay alone moves a slice into Failed and Done, and Done is never left.
 */
export function boardMove(entry: Pick<SliceEntry, 'slice' | 'phase' | 'group'>, to: BoardColumn): BoardMove {
  const from = boardColumnOf(entry);
  if (from === to) {
    return { no: null };
  }
  if (entry.phase === 'merging') {
    return { no: 'It is being merged now: it moves to Done when that finishes.' };
  }
  if (from === 'done') {
    return { no: 'It is in your project. To take it back out, open it and press Revert.' };
  }
  if (to === 'done') {
    return { no: 'Done means merged: Relay moves a slice there once it is in your project.' };
  }
  if (to === 'failed') {
    return { no: 'Relay puts a slice there when it could not finish it.' };
  }
  if (from === 'failed') {
    return to === 'progress' ? { do: 'retry' } : { no: 'Drag it to In progress to try again, or open it to fix it with Lead.' };
  }
  if (from === 'todo' && to === 'progress') {
    if (!entry.slice.hasSpec) {
      return { no: 'Its plan is not written yet. Lead writes it; then it can be built.' };
    }
    if (entry.slice.queued) {
      return { no: entry.slice.blockedOn.length ? `Already queued: it starts by itself when ${entry.slice.blockedOn.join(' and ')} ${entry.slice.blockedOn.length > 1 ? 'are' : 'is'} in.` : 'Already queued: it starts by itself when a build slot frees.' };
    }
    return { do: 'build' };
  }
  if (from === 'progress' && to === 'todo') {
    return { do: 'stop' };
  }
  return { no: 'That is not something Relay can do.' };
}
