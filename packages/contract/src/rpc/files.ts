import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, name, procedure, recordPath, runId, timestamp, triggerId } from './common';

/** The most files `files.delete` takes in one call. */
export const FILES_DELETE_MAX = 200;

/** What a project file is, by its folder (`RecordKind`). */
export const FILE_KINDS = ['doc', 'report', 'design', 'screenshot', 'upload'] as const;
const fileKind = oneOf(FILE_KINDS);

/**
 * The groups of files a manual clean-up offers, in the order the Clean up sheet lists them. A file is in at most one,
 * and a Living Doc or a file attached to a milestone or slice that is not archived is in none.
 */
export const CLEANUP_BUCKETS = ['unlinkedScreenshots', 'unlinkedUploads14d', 'unlinkedReportsDesigns', 'archivedMilestoneFiles'] as const;
const cleanupBucket = oneOf(CLEANUP_BUCKETS);
const bucketStat = object({ count, bytes: count });

/**
 * A milestone or slice a file is attached to. `code` is the milestone's ("M72") or the slice's place in it ("M72/04"),
 * null when the milestone has none; the `milestone*` fields are the owner milestone's own, a milestone's for itself.
 * A standalone quick task has no milestone: those fields and `code` are null, and `milestoneArchived` is false.
 */
const fileAttachmentRef = object({
  target: oneOf(['milestone', 'slice']),
  id: name,
  code: nullable(name),
  title: string(),
  milestoneId: nullable(name),
  milestoneCode: nullable(name),
  milestoneTitle: nullable(string()),
  milestoneStatus: nullable(oneOf(['scoped', 'active', 'shipped'])),
  milestoneArchived: boolean(),
  milestonePosition: nullable(count),
  note: string(),
});

/** What made a file: a trigger's run, a Playbook run the owner or Lead started, or Visual QA (a screenshot nothing else kept). */
const fileOrigin = discriminated(
  'kind',
  object({ kind: literal('trigger'), triggerId, triggerName: string(), schedule: nullable(string()), runId }),
  object({ kind: literal('playbook'), runId, workflowTitle: string() }),
  object({ kind: literal('visual_qa') }),
);

/**
 * One project file: `title` is a Living Doc's own, else made from its name; `summary` and `alwaysInclude` are a Living
 * Doc's alone (null and false for any other kind).
 */
const projectFile = object({
  path: recordPath,
  kind: fileKind,
  name,
  title: string(),
  summary: nullable(string()),
  alwaysInclude: boolean(),
  bytes: count,
  mtimeMs: timestamp,
  attachments: array(fileAttachmentRef),
  origin: nullable(fileOrigin),
});

/** A Living Doc as written: its frontmatter fields, as the doc keeps them. */
const docFields = { title: string(), summary: string(), alwaysInclude: boolean() };

export const FILES_PROCEDURES = {
  /** The project's files of every kind (or of one), with what each is attached to and what made it; `retentionDays` is the auto-clean window (null: off). */
  'files.list': procedure(
    object({ kind: optional(fileKind) }),
    object({ files: array(projectFile), retentionDays: nullable(count) }),
  ),
  /** One Living Doc, whole. */
  'files.readDoc': procedure(object({ path: recordPath }), object({ path: recordPath, ...docFields, body: string(), bytes: count, mtimeMs: timestamp })),
  /** Writes a Living Doc: `path` changes (or names) one, none adds one named from its title. */
  'files.saveDoc': procedure(
    object({ path: optional(recordPath), title: name, summary: string(), alwaysInclude: boolean(), body: string() }),
    object({ path: recordPath, ...docFields, bytes: count, mtimeMs: timestamp }),
  ),
  /** Deletes 1 to `FILES_DELETE_MAX` distinct files and detaches them from every milestone and slice they were attached to. */
  'files.delete': procedure(
    object({ paths: array(recordPath) }),
    object({ deleted: array(recordPath), detached: count, freedBytes: count }),
  ),
  /**
   * `preview`: what each bucket holds now. `run`: deletes every file in the chosen buckets (judged afresh, never by an
   * earlier preview) and answers the buckets as they stand after, with how many files went and the bytes they freed.
   */
  'files.cleanup': procedure(
    discriminated('op', object({ op: literal('preview') }), object({ op: literal('run'), buckets: array(cleanupBucket) })),
    object({
      buckets: object({
        unlinkedScreenshots: bucketStat, unlinkedUploads14d: bucketStat, unlinkedReportsDesigns: bucketStat, archivedMilestoneFiles: bucketStat,
      }),
      retentionDays: nullable(count),
      deleted: optional(count),
      freedBytes: optional(count),
    }),
  ),
  /** The auto-clean window in days (null: off); `set` takes null or a whole number of at least 1. */
  'files.settings': procedure(
    discriminated('op', object({ op: literal('get') }), object({ op: literal('set'), retentionDays: nullable(count) })),
    object({ retentionDays: nullable(count) }),
  ),
} as const;
