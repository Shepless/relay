import { z } from 'zod';

export const VIEWER_KINDS = ['markdown', 'html', 'image', 'pdf', 'text', 'csv', 'json', 'video', 'audio', 'other', 'missing'] as const;

/** A file as the Relay Viewer shows it: what kind it is, its text when it is read as text, and where it is. */
export const viewerFileSchema = z.object({
  /** Where it is on disk (for a missing file: what was asked for). */
  path: z.string(),
  name: z.string(),
  kind: z.enum(VIEWER_KINDS),
  size: z.number(),
  /** Its text, for kinds read as text (markdown, text, csv, json); null for the rest, or when too large. */
  text: z.string().nullable(),
  /** The language a text file is written in, from its extension, when known. */
  language: z.string().nullable(),
  /** Too large to show as text: shown from the top, cut. */
  cut: z.boolean(),
  /** Where it is, in plain words, when not simply in the project (a job's copy, Relay's own storage). */
  where: z.string().nullable(),
  /** The chat it was opened from changed it: its changes can be shown. */
  changed: z.boolean(),
  /** For a missing file: the places that were looked in. */
  looked: z.array(z.string()),
});
export type ViewerFile = z.infer<typeof viewerFileSchema>;
