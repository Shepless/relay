import { useSyncExternalStore } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { draftHandoff } from './draft-handoff';

/** What an Architecture issue proposes to protect: the module, and the list it was checked against. */
export interface OwnerDraft {
  readonly ownerId: string | null;
  readonly job: string;
  readonly path: string;
  readonly pattern: string | null;
  readonly base: string;
  readonly ownersRev: number;
}

function parse(stored: unknown): OwnerDraft | null {
  const draft = stored as Partial<OwnerDraft> | null | undefined;
  const text = (value: unknown) => typeof value === 'string';
  if (!draft || !text(draft.job) || !text(draft.path) || !text(draft.base) || typeof draft.ownersRev !== 'number') return null;
  if (![draft.ownerId, draft.pattern].every((value) => value === null || text(value))) return null;
  return draft as OwnerDraft;
}

const drafts = draftHandoff('owner-draft-handoff', parse);
const keyOf = (projectId: string, issueId: string) => `${projectId}:${issueId}`;

/** Opens Project settings → Standards & modules with this issue's proposal waiting for the module editor. Nothing is saved. */
export function enqueueOwnerDraft(projectId: string, issueId: string, draft: OwnerDraft): void {
  drafts.write(keyOf(projectId, issueId), draft);
  navigate(projectHref(projectId, 'settings', { tab: 'standards', protect: issueId }));
}

/** The proposal waiting for the module editor from issue `issueId`, and how to drop it once the owner has decided. */
export function useOwnerDraft(projectId: string, issueId: string | null) {
  const draft = useSyncExternalStore(drafts.subscribe, () => (issueId === null ? null : drafts.read(keyOf(projectId, issueId))));
  const clear = () => {
    if (issueId !== null) drafts.write(keyOf(projectId, issueId), null);
  };
  return { draft, clear };
}
