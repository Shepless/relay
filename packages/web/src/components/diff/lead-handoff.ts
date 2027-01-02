import { useCallback, useSyncExternalStore } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { isDraft, type Draft } from './diff-state';

const NONE: readonly Draft[] = [];
const memory = new Map<string, readonly Draft[]>();
const listeners = new Set<() => void>();
const storageKey = (projectId: string): string => `relay:lead-diff-handoff:${projectId}`;

function readStored(projectId: string): readonly Draft[] {
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey(projectId)) ?? 'null') as { drafts?: unknown } | null;
    return Array.isArray(stored?.drafts) ? stored.drafts.filter(isDraft) : NONE;
  } catch {
    return NONE; // unreadable storage or another version's payload: nothing waiting
  }
}

function writeStored(projectId: string, drafts: readonly Draft[]): void {
  try {
    if (drafts.length === 0) sessionStorage.removeItem(storageKey(projectId));
    else sessionStorage.setItem(storageKey(projectId), JSON.stringify({ drafts }));
  } catch {
    // storage full or blocked: the comments wait in memory for this tab's session
  }
}

/** The comments waiting for `projectId`'s Lead Chat, kept until sent or removed. A stable array between changes. */
export function pendingDiffComments(projectId: string): readonly Draft[] {
  const waiting = memory.get(projectId) ?? readStored(projectId);
  if (waiting.length > 0) memory.set(projectId, waiting);
  return waiting;
}

/** Keeps `drafts` for Lead Chat's composer (none empties the wait). */
export function setPendingDiffComments(projectId: string, drafts: readonly Draft[]): void {
  if (drafts.length === 0) memory.delete(projectId);
  else memory.set(projectId, drafts);
  writeStored(projectId, drafts);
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
