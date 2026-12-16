// A project's kept records (beside the roadmap, in `records/`) and the attachments that point milestones and slices
// at them. One flat folder per kind: a path names exactly one file directly inside it, so it can never climb out.

/**
 * What a project file is, from the folder it lives in: a Living Doc (`docs/*.md`), a report (`reports/*.md`), a mock-up
 * (`designs/*.html`), a Visual QA screenshot (`qa/*.png` or `qa/*.jpg`) or a file the owner uploaded (`uploads/*`, any type).
 */
export type RecordKind = 'doc' | 'report' | 'design' | 'screenshot' | 'upload';

/** Longest note an attachment may carry, in characters (Unicode code points, as SQLite's `length()` counts them). */
export const ATTACHMENT_NOTE_MAX_CHARS = 280;

/**
 * One file directly inside a kind's folder, its name not hidden (no leading dot) and free of separators and control
 * characters. `..` is only ever part of a name, never a step.
 */
const RECORD_PATH = /^(docs|designs|reports|qa|uploads)\/[^./\\\p{Cc}][^/\\\p{Cc}]{0,199}$/u;
/** Each folder's kind and the extensions its files may have (an upload may be any type). */
const FOLDERS: Readonly<Record<string, readonly [kind: RecordKind, extensions: readonly string[] | null]>> = {
  docs: ['doc', ['md']],
  designs: ['design', ['html']],
  reports: ['report', ['md']],
  // a screenshot is saved in the format it was captured in: Visual QA's PNGs, a browser annotation's JPEG
  qa: ['screenshot', ['png', 'jpg']],
  uploads: ['upload', null],
};
/** An upload's `.relay-media` companion is storage's own, never a file an owner or agent works from. */
const MEDIA_SIDECAR = '.relay-media';
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|avif)$/i;

/** The folders records live in, directly under a project's data folder: all but `uploads` are inside `records/`. */
export const RECORD_FOLDERS = ['docs', 'reports', 'designs', 'qa', 'uploads'] as const;
export const RECORD_FOLDER_KIND: Readonly<Record<(typeof RECORD_FOLDERS)[number], RecordKind>> = { docs: 'doc', reports: 'report', designs: 'design', qa: 'screenshot', uploads: 'upload' };

/**
 * Where `/api/file` serves a file (or, with a bare folder name, lists that folder): `path` is relative to the project's
 * `records/`, except `uploads/*`, which stay in the project's `uploads/` folder (`<id>@uploads/<name>`).
 */
export function recordUrlOf(projectId: string, path: string): string {
  const parts = path.split('/').filter(Boolean);
  const root = parts[0] === 'uploads' ? 'uploads' : 'records';
  return ['/api/file/' + encodeURIComponent(projectId) + '@' + root, ...(root === 'uploads' ? parts.slice(1) : parts).map(encodeURIComponent)].join('/');
}

/** The kind of record `path` names, or undefined when it names none (wrong folder or extension, nested, hidden, or climbing out). */
export function recordKindOf(path: string): RecordKind | undefined {
  const match = RECORD_PATH.exec(path);
  const folder = match ? FOLDERS[match[1] ?? ''] : undefined;
  if (!folder) return undefined;
  const [kind, extensions] = folder;
  if (extensions === null) return path.endsWith(MEDIA_SIDECAR) ? undefined : kind;
  return extensions.some((extension) => path.endsWith(`.${extension}`)) ? kind : undefined;
}

export const isRecordPath = (path: string): boolean => recordKindOf(path) !== undefined;

/** Whether `path` is a record that is a picture a browser can show: a screenshot, or an upload with an image extension. */
export const isImageRecordPath = (path: string): boolean => {
  const kind = recordKindOf(path);
  return (kind === 'screenshot' || kind === 'upload') && IMAGE_EXTENSION.test(path);
};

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
