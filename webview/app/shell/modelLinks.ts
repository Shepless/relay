import type { SliceEntry } from './model';

/**
 * How slices are linked (stage 5): the done slice one changes (Request changes makes it, `follows:`) or takes back
 * out (Revert, `reverts:`), and, from the other side, those that follow or revert it. Each shown as a quiet link on
 * the line under both pages' bar.
 */
export type SliceLinkKind = 'follows' | 'reverts' | 'followedBy' | 'revertedBy';
export const LINK_WORD: Record<SliceLinkKind, string> = { follows: 'Follows', reverts: 'Reverts', followedBy: 'Followed by', revertedBy: 'Reverted by' };
export function linksOf(entry: Pick<SliceEntry, 'slice'>, entries: SliceEntry[]): { kind: SliceLinkKind; entry: SliceEntry }[] {
  const { slice } = entry;
  const to = (kind: 'follows' | 'reverts', specPath: string | null | undefined) => entries.filter((one) => !!specPath && one.slice.specPath === specPath).map((one) => ({ kind, entry: one }));
  return [
    ...to('follows', slice.follows),
    ...to('reverts', slice.reverts),
    ...entries.filter((one) => one.slice.follows === slice.specPath).map((one) => ({ kind: 'followedBy' as const, entry: one })),
    ...entries.filter((one) => one.slice.reverts === slice.specPath).map((one) => ({ kind: 'revertedBy' as const, entry: one })),
  ];
}
