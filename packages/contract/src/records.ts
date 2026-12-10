// A project's kept records (beside the roadmap, in `records/`) and the attachments that point milestones and slices
// at them. One flat folder per kind: a path names exactly one file directly inside it, so it can never climb out.

/** What a record is, from the folder it lives in: a mock-up (`designs/*.html`), a report (`reports/*.md`), or a Visual QA screenshot (`qa/*.png`). */
export type RecordKind = 'design' | 'report' | 'screenshot';

/** Longest note an attachment may carry, in characters (Unicode code points, as SQLite's `length()` counts them). */
export const ATTACHMENT_NOTE_MAX_CHARS = 280;

/**
 * `designs/<name>.html`, `reports/<name>.md` or `qa/<name>.png`: one file directly inside its folder, its name not
 * hidden (no leading dot) and free of separators and control characters. `..` is only ever part of a name, never a step.
 */
const RECORD_PATH = /^(designs|reports|qa)\/[^./\\\p{Cc}][^/\\\p{Cc}]{0,199}\.(html|md|png)$/u;
const FOLDERS: Readonly<Record<string, readonly [kind: RecordKind, extension: string]>> = {
  designs: ['design', 'html'],
  reports: ['report', 'md'],
  qa: ['screenshot', 'png'],
};

/** The folders records live in, directly under a project's `records/`. */
export const RECORD_FOLDERS = ['reports', 'designs', 'qa'] as const;
export const RECORD_FOLDER_KIND: Readonly<Record<(typeof RECORD_FOLDERS)[number], RecordKind>> = { reports: 'report', designs: 'design', qa: 'screenshot' };

/** Where `/api/file` serves a record (or, with a bare folder name, lists that folder): `path` is relative to the project's `records/`. */
export const recordUrlOf = (projectId: string, path: string): string =>
  `/api/file/${encodeURIComponent(projectId)}@records/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`;

/** The kind of record `path` names, or undefined when it names none (wrong folder or extension, nested, hidden, or climbing out). */
export function recordKindOf(path: string): RecordKind | undefined {
  const match = RECORD_PATH.exec(path);
  const folder = match ? FOLDERS[match[1] ?? ''] : undefined;
  return folder && folder[1] === match?.[2] ? folder[0] : undefined;
}

export const isRecordPath = (path: string): boolean => recordKindOf(path) !== undefined;

/** A record a slice's builders and reviewers work from: attached to the slice itself, or inherited from its milestone. */
export interface SliceAttachment {
  readonly path: string;
  readonly kind: RecordKind;
  /** What to take from it ('' when none). */
  readonly note: string;
  readonly source: 'slice' | 'milestone';
}

/** A title from a record's file name: "designs/m47-v2.html" is "M47 v2". */
export function recordTitleOf(path: string): string {
  const words = (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '').split(/[-_\s]+/).filter(Boolean).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1) || path; // a stem of only separators still needs a title
}
