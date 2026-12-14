import { useCallback, useSyncExternalStore } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { isDraft, type Draft } from './diff-state';

/** How long comments wait for the owner to open Lead Chat before they are dropped as stale. */
export const HANDOFF_TTL_MS = 15 * 60_000;

interface PendingLeadDiffHandoff {
  readonly drafts: readonly Draft[];
  readonly savedAt: number;
}

const NONE: readonly Draft[] = [];
const memory = new Map<string, PendingLeadDiffHandoff>();
const listeners = new Set<() => void>();
const storageKey = (projectId: string): string => `relay:lead-diff-handoff:${projectId}`;

function readStored(projectId: string): PendingLeadDiffHandoff | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey(projectId)) ?? 'null') as Partial<PendingLeadDiffHandoff> | null;
    if (typeof stored?.savedAt !== 'number' || !Array.isArray(stored.drafts)) return null;
    return { savedAt: stored.savedAt, drafts: stored.drafts.filter(isDraft) };
  } catch {
    return null; // unreadable storage or another version's payload: nothing waiting
  }
}

function writeStored(projectId: string, pending: PendingLeadDiffHandoff | null): void {
  try {
    if (pending === null) sessionStorage.removeItem(storageKey(projectId));
    else sessionStorage.setItem(storageKey(projectId), JSON.stringify(pending));
  } catch {
    // storage full or blocked: the comments wait in memory for this tab's session
  }
}

/** The comments waiting for `projectId`'s Lead Chat; stale ones are dropped. A stable array between changes. */
export function pendingDiffComments(projectId: string, now = Date.now()): readonly Draft[] {
  const pending = memory.get(projectId) ?? readStored(projectId);
  if (pending === null) return NONE;
  if (now - pending.savedAt > HANDOFF_TTL_MS) {
    memory.delete(projectId);
    writeStored(projectId, null);
    return NONE;
  }
  if (!memory.has(projectId)) memory.set(projectId, pending);
  return pending.drafts;
}

/** Keeps `drafts` for Lead Chat's composer (none empties the wait). */
export function setPendingDiffComments(projectId: string, drafts: readonly Draft[]): void {
  const pending = drafts.length === 0 ? null : { drafts, savedAt: Date.now() };
  if (pending === null) memory.delete(projectId);
  else memory.set(projectId, pending);
  writeStored(projectId, pending);
  listeners.forEach((listener) => listener());
}

/** Queues the comments as chips in Lead Chat's composer and opens it. Nothing is sent: the owner presses Send there. Chips already waiting stay; a comment already among them is not added twice. */
export function enqueueLeadDiffHandoff(projectId: string, drafts: readonly Draft[]): void {
  const waiting = pendingDiffComments(projectId);
  const known = new Set(waiting.map((chip) => chip.id));
  setPendingDiffComments(projectId, [...waiting, ...drafts.filter((draft) => !known.has(draft.id))]);
  navigate(projectHref(projectId, 'lead'));
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The chips waiting in this project's composer, with their removal. */
export function usePendingDiffComments(projectId: string) {
  const chips = useSyncExternalStore(subscribe, () => pendingDiffComments(projectId));
  const remove = useCallback((id: string) => setPendingDiffComments(projectId, pendingDiffComments(projectId).filter((chip) => chip.id !== id)), [projectId]);
  const clear = useCallback(() => setPendingDiffComments(projectId, NONE), [projectId]);
  return { chips, remove, clear };
}
