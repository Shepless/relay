import { recordKindOf, type RecordKind, type SliceAttachment } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';

/**
 * Slice `?1`'s own attachments, then its milestone's not overridden by one of its own: each branch seeks its owner's
 * unique index, and the anti-join probes the slice's. Ordered in code, so the compound needs no temp sort.
 */
const EFFECTIVE_ATTACHMENTS = `SELECT path, note, 'slice' AS source FROM record_attachments WHERE slice_id = ?1
  UNION ALL
  SELECT a.path, a.note, 'milestone' FROM slices AS s JOIN record_attachments AS a ON a.milestone_id = s.milestone_id
  WHERE s.id = ?1 AND NOT EXISTS (SELECT 1 FROM record_attachments AS own WHERE own.slice_id = ?1 AND own.path = a.path)`;
/**
 * The records slice `sliceId` is built and reviewed from: its own, then those it inherits from its milestone, each in
 * path order. A path attached to both appears once, as the slice's (its note wins). One indexed read.
 */
export function readEffectiveAttachments(conn: Pick<SqlConnection, 'prepare'>, sliceId: string): SliceAttachment[] {
  const rows = conn.prepare(EFFECTIVE_ATTACHMENTS).all(sliceId) as { path: string; note: string; source: SliceAttachment['source'] }[];
  return rows
    .map(({ path, note, source }) => ({ path, kind: kindOfStored(path), note, source }))
    .sort((a, b) => (a.source === b.source ? (a.path < b.path ? -1 : 1) : a.source === 'slice' ? -1 : 1));
}

/** The kind of a stored attachment's path; the table's CHECK keeps every stored path a record, so none lacks one. */
export function kindOfStored(path: string): RecordKind {
  const kind = recordKindOf(path);
  if (kind === undefined) throw new Error(`Stored attachment ${path} is not a record`);
  return kind;
}
