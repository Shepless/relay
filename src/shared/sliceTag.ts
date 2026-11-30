import type { PlanMilestone, PlanSlice } from './contracts/plan';
import { SIDE_REQUESTS } from './contracts/slices';

/** A slice's number: the digits its spec file starts with, or its place in its milestone. */
export function numberOf(slice: Pick<PlanSlice, 'specFile' | 'specPath'>, index: number): string {
  const name = (slice.specFile || slice.specPath).split('/').pop() ?? '';
  const digits = /^(\d{1,3})\b/.exec(name)?.[1] ?? /^(\d{1,3})/.exec(name)?.[1];
  return (digits ?? String(index + 1)).padStart(2, '0');
}

/** A milestone's short tag ("M5"; "Side" for Side Requests), as the plan gives it (`MilestoneTags`). */
export const tagOf = (milestone: Pick<PlanMilestone, 'id' | 'tag'>): string => milestone.tag ?? (milestone.id === SIDE_REQUESTS.id ? SIDE_REQUESTS.tag : milestone.id);

/** Where a slice is, as every list names it: "M1 · 19". */
export const whereOf = (milestone: Pick<PlanMilestone, 'id' | 'tag'>, slice: Pick<PlanSlice, 'specFile' | 'specPath'>, index: number): string => `${tagOf(milestone)} · ${numberOf(slice, index)}`;
