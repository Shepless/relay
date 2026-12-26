import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import type { ViewValue } from '../transport/ws';
import { cardGroups, cardMode, scopeIds, type Changes } from './roadmap-card-model';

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
