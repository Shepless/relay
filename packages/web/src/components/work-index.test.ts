import { sliceStatusOf, type MilestoneId, type SliceId, type ViewPatch } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { cueOf, indexOf, milestoneProgress, pullIndex, statusText, type Milestone } from './work-index';

const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
const held = (code: 'owner_requested' | 'merge_failed', reason: string) => sliceStatusOf({ state: 'active', hold: { code, reason, since: 1 }, nextRetryAt: null });
const step = { text: 'merge', tone: 'step' } as const;

test('a merging row says a slot wait first, then its live merge phase, the sign-off pause or failing checks, otherwise the status with its step', () => {
  expect(statusText(building, step)).toBe('Running · merge');
  expect(statusText(building, step, { mergeActivity: { phase: 'batch_checking', count: 3 } })).toBe('Batch-checking 3 slices');
  expect(statusText(building, step, { mergeActivity: { phase: 'queued', count: 2 } })).toBe('Queued behind 2 slices');
  expect(statusText(building, step, { mergeActivity: { phase: 'checking' }, waitingFor: 'test_slot' })).toBe('Waiting for test slot');
  expect(statusText(held('owner_requested', 'Confirm these checks before merging: Empty state copy'), null)).toBe('Needs your sign-off');
  expect(statusText(held('merge_failed', 'The build still fails its tests after 2 repairs.'), null)).toBe('Checks still failing');
});

test('compact-pr-card-line keeps local completion separate from a linked PR and qualifies incomplete evidence', () => {
  const sliceId = 's1' as SliceId;
  const milestoneId = 'm1' as MilestoneId;
  const repo = 'team/app';
  const slice: Milestone['slices'][number] = {
    sliceId, title: 'Filters', state: 'completed', hold: null, nextRetryAt: null, currentStep: null,
    workflowSlug: 'feature', releaseId: null, deps: [], prNumber: 12, prUrl: 'https://github.com/team/app/pull/12', prState: 'open',
  };
  const index = indexOf({ milestones: [{ milestoneId, title: 'Guide', code: 'M1', purpose: '', status: 'active', slices: [slice] }] });
  const entry = index.entries.get(sliceId)!;
  const row = {
    repo, prNumber: 12, prKind: 'slice', localId: sliceId, headSha: null, state: 'OPEN', stale: false,
    checks: 'FAILURE', review: 'CHANGES_REQUESTED', openThreads: 2, threadsPartial: false, checksPartial: false, activityPartial: false,
    conflicting: true, ciFailed: true, reviewActivity: true, evidenceRevision: 'r1',
  } as const;
  const view = { status: 'ready', rev: 1, value: { repo, partial: true, pulls: [row] } } as const;
  const lookup = pullIndex(view);
  expect(milestoneProgress(entry.milestone).label).toBe('1/1 complete');
  expect(statusText(entry.status, cueOf(entry, index, lookup))).toBe('Complete locally');
  const unlinked = { ...slice, prNumber: null, prUrl: null, prState: null };
  const child = { ...entry, slice: unlinked, milestone: { ...entry.milestone, prNumber: 13 } };
  expect(cueOf(child, index, lookup)).toMatchObject({ link: 'Milestone PR #13' });
  expect(cueOf({ ...child, slice: { ...unlinked, relatedPrNumber: 14 } }, index, lookup)).toMatchObject({ link: 'Related fix · #14' });
  expect(lookup(slice)).toEqual({ words: 'Open · Checks failed · Changes requested · Conflict · 2 open threads', state: 'open' });
  expect(lookup({ milestoneId, prNumber: 12 }).words).toBe('Partial · Status unknown');
  expect(pullIndex({ ...view, value: { repo, partial: false, pulls: [] } })(slice).words).toBe('Unknown');
  expect(pullIndex({ ...view, value: { repo: null, partial: false, pulls: [] } })(slice).words).toBe('Tracking off');
  const milestone = { milestoneId, prNumber: 12 };
  const linked = {
    ...row, prKind: 'milestone', localId: milestoneId, stale: true, ciFailed: false, reviewActivity: false,
    conflicting: null, checks: 'PENDING', review: 'REVIEW_REQUIRED', openThreads: 1, threadsPartial: true,
  } as const;
  const owner = pullIndex({ ...view, value: { ...view.value, pulls: [linked] } });
  expect(owner(milestone).words).toBe('Stale · Open · Checks pending · Review required · Conflict unknown · 1+ open threads · Partial');
  const pushed = { ...slice, relatedPrNumber: 12 };
  expect(cueOf({ ...entry, slice: pushed }, index, owner)).toMatchObject({ link: `Related fix · ${owner(milestone).words}`, state: 'open' });
  expect(owner({ ...pushed, prUrl: 'https://github.com/other/app/pull/12' }).words).toBe('Related fix · Partial · Status unknown');
  const passing = { ...row, checks: 'SUCCESS', review: 'APPROVED', conflicting: false, ciFailed: false, openThreads: 0 } as const;
  const read = (pull: Extract<ViewPatch['view'], { name: 'pullSummary' }>['value']['pulls'][number]) => pullIndex({ ...view, value: { ...view.value, pulls: [pull] } })(slice);
  expect(read(passing).words).toBe('Open · Checks passed · Approved · No conflicts · 0 open threads');
  expect(read({ ...passing, checks: 'NONE', review: null, reviewActivity: false, openThreads: null, activityPartial: true }).words)
    .toBe('Open · No checks · Review unknown · No conflicts · Threads unknown · Partial');
  expect(read({ ...row, checks: null, review: null, checksPartial: true }).words)
    .toBe('Open · Checks failed · Review activity · Conflict · 2 open threads · Partial');
  expect(lookup({ ...slice, prState: 'merged' })).toEqual({ words: 'Merged', state: 'merged' });
  expect(read({ ...row, state: 'CLOSED' })).toEqual({ words: 'Closed', state: 'closed' });
  expect(read({ ...row, state: 'MERGED' })).toEqual({ words: 'Merged', state: 'merged' });
});
