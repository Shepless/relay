import { sliceStatusOf, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import type { ViewValue } from '../transport/ws';
import { cardGroups, cardMode, scopeIds, statusWords, stepTitle, type Changes } from './roadmap-card-model';

type Scope = ViewValue<'roadmapScope'>;
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as SliceId;
const M1 = '11111111-0000-4000-8000-000000000001' as MilestoneId;
const live = (n: number, milestoneId: MilestoneId | null): Scope['slices'][number] => ({
  sliceId: sid(n), milestoneId, position: n, title: `Slice ${n}`, state: 'planned', hold: null, nextRetryAt: null,
  workflowSlug: 'feature', currentStep: null, outcome: '', steps: [], checks: { met: 0, total: 0 },
  timing: { createdAt: 0, startedAt: null, endedAt: null, mergeMs: null, currentStepStartedAt: null },
});

test('quick tasks name no milestone: none is subscribed to, and they group last with no milestone code', () => {
  const changes: Changes = {
    milestones: [],
    slices: [
      { sliceId: sid(1), milestoneId: null, op: 'created', title: 'Slice 1' },
      { sliceId: sid(2), milestoneId: M1, op: 'created', title: 'Slice 2' },
    ],
  };
  expect(scopeIds(changes).milestoneIds).toEqual([M1]);
  expect(cardMode({ milestones: [], slices: changes.slices.slice(0, 1) })).toBe('slice');

  const groups = cardGroups(changes, { milestones: [], slices: [live(1, null), live(2, M1)] }, true);

  expect(groups.map((g) => [g.milestoneId, g.title, g.mark, g.rows.map((row) => row.code)])).toEqual([
    [M1, '', null, ['— · 2']],
    [null, 'Quick tasks', null, [null]],
  ]);
});

test('step and status words come from the shared owner labels', () => {
  expect(['resolve_conflict', 'check_repair', 'post_rebase_repair', 'rebase_repair'].map((name) => stepTitle(name, 'repair', undefined)))
    .toEqual(['Conflict resolution', 'Check repair', 'Post-rebase repair', 'Merge repair']);
  expect([stepTitle('merge', 'merge', undefined), stepTitle('merge', 'merge', true), stepTitle('fix-review', 'agent', undefined)])
    .toEqual(['Check & deliver', 'Deliver', 'Fix review']);

  const hold = (code: 'waiting_owner' | 'owner_requested' | 'merge_failed' | 'needs_decision', reason = 'why') =>
    sliceStatusOf({ state: 'active', hold: { code, reason, since: 1 }, nextRetryAt: null });
  const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
  expect(statusWords(building, { phase: 'queued', count: 2 })).toBe('Queued behind 2 slices');
  expect(statusWords(building)).toBe('Running');
  expect(statusWords(sliceStatusOf({ ...live(1, M1), state: 'completed' }))).toBe('Complete locally');
  expect([
    statusWords(hold('owner_requested', 'Confirm these checks before merging: Empty state copy')),
    statusWords(hold('owner_requested', 'Checks not ruled: copy (Empty state copy)')),
    statusWords(hold('owner_requested', 'Please look at this')),
    statusWords(hold('waiting_owner')),
  ]).toEqual(['Needs your sign-off', 'Needs your sign-off', 'Needs sign-off', 'Ready for review']);
  expect([
    statusWords(hold('merge_failed', 'The build still fails its tests after 2 automatic repairs. Fix it on the slice’s branch, then retry the merge.')),
    statusWords(hold('merge_failed', 'The build fails its tests once it’s brought up to date with the main branch. Fix it on the slice’s branch, then retry the merge.')),
    statusWords(hold('merge_failed', "The build still fails the project's checks after 2 automatic repairs. Fix it on the slice’s branch, then retry the merge.")),
    statusWords(hold('merge_failed', 'The build fails the project’s checks once it’s brought up to date with the main branch.')),
    statusWords(hold('merge_failed', 'This slice clashes with newer work on the main branch.')),
    statusWords(hold('merge_failed', 'The slice couldn’t be merged. Open the build to see why, then retry the merge.')),
  ]).toEqual(['Checks still failing', 'Checks still failing', 'Checks still failing', 'Checks still failing', 'Merge conflict', 'Merge conflict']);
  expect(statusWords(hold('needs_decision'))).toBe('Needs decision');
});
