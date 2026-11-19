import { z } from 'zod';

/** One file a turn or a session changed, from git (brief, sections 10.1 and 11.2). */
export const fileChangeSchema = z.object({
  /** Relative to the session's folder, with forward slashes. */
  path: z.string(),
  status: z.enum(['added', 'modified', 'deleted']),
  /** Lines added and removed; null for a binary file. */
  added: z.number().nullable(),
  removed: z.number().nullable(),
});
export type FileChange = z.infer<typeof fileChangeSchema>;

/**
 * Where a path an agent mentioned lies. Only a path inside the session's folder can be an edit to
 * keep or undo; anything else is shown as a plain reference.
 */
export function relativeInside(folder: string, target: string): string | undefined {
  const norm = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = norm(folder);
  const full = norm(target);
  if (!/^([a-zA-Z]:)?\//.test(full)) {
    // Already relative: inside unless it climbs out
    const parts: string[] = [];
    for (const part of full.split('/')) {
      if (part === '..') {
        if (!parts.length) {
          return undefined;
        }
        parts.pop();
      } else if (part && part !== '.') {
        parts.push(part);
      }
    }
    return parts.length ? parts.join('/') : undefined;
  }
  return full.startsWith(`${base}/`) && !full.slice(base.length + 1).split('/').includes('..') ? full.slice(base.length + 1) : undefined;
}
