import { useCallback, useSyncExternalStore } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { draftHandoff } from './draft-handoff';

const drafts = draftHandoff('lead-draft-handoff', (stored) => (typeof stored === 'string' && stored.trim() !== '' ? stored : null));

/** Reads the waiting Lead Chat draft brief for `projectId`, dropping expired ones. */
export const pendingLeadDraft = (projectId: string, now?: number): string | null => drafts.read(projectId, now);

/** Saves (or clears with null) the draft brief waiting for `projectId`'s Lead Chat composer. */
export const setPendingLeadDraft = (projectId: string, text: string | null): void => drafts.write(projectId, text?.trim() || null);

/** Clears and returns the waiting draft brief once Lead Chat takes it into the composer. */
function consumePendingLeadDraft(projectId: string): string | null {
  const text = pendingLeadDraft(projectId);
  if (text !== null) setPendingLeadDraft(projectId, null);
  return text;
}

/** Stores a plain-English brief for Lead Chat's composer and opens `#/p/<projectId>/lead` without auto-sending. */
export function enqueueLeadDraftHandoff(projectId: string, text: string): void {
  setPendingLeadDraft(projectId, text);
  navigate(projectHref(projectId, 'lead'));
}

/** Subscribes Lead Chat to any waiting composer draft brief handed off from another screen. */
export function usePendingLeadDraft(projectId: string) {
  const draft = useSyncExternalStore(drafts.subscribe, () => pendingLeadDraft(projectId));
  const consume = useCallback(() => consumePendingLeadDraft(projectId), [projectId]);
  return { draft, consume };
}
