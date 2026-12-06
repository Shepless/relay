import { asksOfSlices } from '../../../src/shared/needs';
import type { SliceEntry } from './model';

/**
 * Each slice with the question its own chat is asking the owner, when there is one: such a slice needs them
 * (to answer), and says that, not "Failed" or "Build". The questions left over belong to no slice.
 */
export function withQuestions<Row extends NonNullable<SliceEntry['question']> & { chat?: { chatId?: string; runId?: string | null; asks?: boolean; specPath?: string } }>(entries: SliceEntry[], rows: Row[]): { entries: SliceEntry[]; rest: Row[] } {
  // (which slice a question belongs to is decided in one place: src/shared/needs.ts)
  const tied = asksOfSlices(entries.map((entry) => entry.slice), rows.map((row) => ({ key: row.key, chatId: row.chat?.chatId, runId: row.chat?.runId, asks: row.chat?.asks, specPath: row.chat?.specPath })));
  const next = entries.map((entry) => {
    const row = rows.find((candidate) => candidate.key === tied.get(entry.slice.specPath));
    return row ? { ...entry, group: 'needs' as const, question: row } : entry;
  });
  return { entries: next, rest: rows.filter((row) => ![...tied.values()].includes(row.key)) };
}

/** What Home lists under "Needs you", by key, as it is drawn: checked against the one list (src/shared/needs.ts) so the two can never drift apart unseen. */
export const listedKeys = (entries: SliceEntry[], others: { key: string }[]): string[] => [...entries.filter((entry) => entry.group === 'needs').map((entry) => `slice:${entry.slice.specPath}`), ...others.map((row) => row.key)];
