import { useCallback, useSyncExternalStore } from 'react';
import { navigate, projectHref } from '../../layouts/nav';

/** How long a handed-off draft waits for Lead Chat to open before it is dropped as stale. */
const DRAFT_HANDOFF_TTL_MS = 15 * 60_000;

interface PendingLeadDraft {
  readonly text: string;
  readonly savedAt: number;
}

const memory = new Map<string, PendingLeadDraft>();
const listeners = new Set<() => void>();
const storageKey = (projectId: string): string => `relay:lead-draft-handoff:${projectId}`;

function readStored(projectId: string): PendingLeadDraft | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(storageKey(projectId)) ?? 'null') as Partial<PendingLeadDraft> | null;
    if (typeof raw?.text !== 'string' || raw.text.trim() === '' || typeof raw.savedAt !== 'number') return null;
    return { text: raw.text, savedAt: raw.savedAt };
  } catch {
    return null;
  }
}

function writeStored(projectId: string, pending: PendingLeadDraft | null): void {
  try {
    if (pending === null) sessionStorage.removeItem(storageKey(projectId));
    else sessionStorage.setItem(storageKey(projectId), JSON.stringify(pending));
  } catch {
    // storage full or blocked: the draft waits in memory for this tab session
  }
}

/** Reads the waiting Lead Chat draft brief for `projectId`, dropping expired ones. */
export function pendingLeadDraft(projectId: string, now = Date.now()): string | null {
  const pending = memory.get(projectId) ?? readStored(projectId);
  if (pending === null) return null;
  if (now - pending.savedAt > DRAFT_HANDOFF_TTL_MS) {
    memory.delete(projectId);
    writeStored(projectId, null);
    return null;
  }
  if (!memory.has(projectId)) memory.set(projectId, pending);
  return pending.text;
}

/** Saves (or clears with null) the draft brief waiting for `projectId`'s Lead Chat composer. */
export function setPendingLeadDraft(projectId: string, text: string | null): void {
  const trimmed = text?.trim() ?? '';
  const pending = trimmed === '' ? null : { text: trimmed, savedAt: Date.now() };
  if (pending === null) memory.delete(projectId);
  else memory.set(projectId, pending);
  writeStored(projectId, pending);
  listeners.forEach((listener) => listener());
}

/** Clears and returns the waiting draft brief once Lead Chat takes it into the composer. */
function consumePendingLeadDraft(projectId: string, now = Date.now()): string | null {
  const text = pendingLeadDraft(projectId, now);
  if (text !== null) setPendingLeadDraft(projectId, null);
  return text;
}

/** Stores a plain-English brief for Lead Chat's composer and opens `#/p/<projectId>/lead` without auto-sending. */
export function enqueueLeadDraftHandoff(projectId: string, text: string): void {
  setPendingLeadDraft(projectId, text);
  navigate(projectHref(projectId, 'lead'));
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Subscribes Lead Chat to any waiting composer draft brief handed off from another screen. */
export function usePendingLeadDraft(projectId: string) {
  const draft = useSyncExternalStore(subscribe, () => pendingLeadDraft(projectId));
  const consume = useCallback(() => consumePendingLeadDraft(projectId), [projectId]);
  return { draft, consume };
}
