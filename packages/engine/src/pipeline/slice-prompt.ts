// The one prompt every model step (and A/B replay) is given for a slice: its title and plan, the records attached to it
// or its milestone, and the step's own ask.
import type { RecordKind, SliceAttachment } from '@relay-v3/contract';
import { RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/** What attachments a step is told of: a builder's (build, repair, replan) or a reviewer's, or none (conflict resolution). */
type Audience = 'build' | 'review' | 'none';

const KIND_LABEL: Readonly<Record<RecordKind, string>> = { design: 'Design', report: 'Spec', screenshot: 'Screenshot' };
const INTRO: Readonly<Record<Exclude<Audience, 'none'>, string>> = {
  build: 'Work from these saved records (open them from disk; an HTML design is a mock-up to match):',
  review: 'These saved records are what the change is to match; check it against them (open them from disk):',
};

const isFile = (path: string): Promise<boolean> => stat(path).then((s) => s.isFile(), () => false);

/**
 * The "Attached records" section for slice `sliceId`: each effective attachment (its own, then its milestone's) as an
 * absolute path under `recordsDir` with its kind, source and note. A record gone from disk is marked, never a failure.
 * '' when it has none.
 */
export async function attachmentsSection(conn: SqlConnection, recordsDir: string, sliceId: string, audience: Exclude<Audience, 'none'>): Promise<string> {
  const attachments = new RoadmapStore(conn).effectiveAttachments(sliceId);
  if (attachments.length === 0) return '';
  const present = await Promise.all(attachments.map(({ path }) => isFile(join(recordsDir, path))));
  const lines = attachments.map((a, i) => describe(recordsDir, a, present[i] === true));
  return `# Attached records\n\n${INTRO[audience]}\n${lines.join('\n')}\n\n`;
}

function describe(recordsDir: string, { path, kind, note, source }: SliceAttachment, present: boolean): string {
  return `- ${KIND_LABEL[kind]}: ${join(recordsDir, path)} (from ${source})${present ? '' : ' (missing on disk)'}${note ? ` — ${note}` : ''}`;
}

/**
 * `# Slice: <title>`, the plan, the attached records, then `# Step` and `ask`. Without `recordsDir`, with `'none'`, or
 * when nothing is attached the text is exactly the plan-and-step prompt that never knew of attachments.
 */
export async function buildSliceTask(
  conn: SqlConnection, recordsDir: string | undefined,
  slice: { readonly id: string; readonly title: string; readonly plan: string }, audience: Audience, ask: string,
): Promise<string> {
  const records = recordsDir !== undefined && audience !== 'none' ? await attachmentsSection(conn, recordsDir, slice.id, audience) : '';
  return `# Slice: ${slice.title}\n\n${slice.plan.trim()}\n\n${records}# Step\n\n${ask}`;
}
