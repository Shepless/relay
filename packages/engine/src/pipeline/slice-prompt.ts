// The one prompt every model step (and A/B replay) is given for a slice: its title and plan, the records attached to it
// or its milestone, and the step's own ask.
import type { RecordKind, SliceAttachment } from '@relay-v3/contract';
import { readEffectiveAttachments, type SqlConnection } from '@relay-v3/storage';
import { stat } from 'node:fs/promises';
import { projectFileLocation } from '../tools/records';
import type { JobInputs } from './job-inputs';

/** What attachments a step is told of: a builder's (build, repair, replan) or a reviewer's, or none (conflict resolution). */
type Audience = 'build' | 'review' | 'none';

const KIND_LABEL: Readonly<Record<RecordKind, string>> = { doc: 'Doc', design: 'Design', report: 'Spec', screenshot: 'Screenshot', upload: 'Upload' };
const INTRO: Readonly<Record<Exclude<Audience, 'none'>, string>> = {
  build: 'Work from these saved records (open them from disk; an HTML design is a mock-up to match):',
  review: 'These saved records are what the change is to match; check it against them (open them from disk):',
};

const isFile = (path: string): Promise<boolean> => stat(path).then((s) => s.isFile(), () => false);
/** A stored attachment's absolute path: its kind's folder decides (an upload is under `uploads/`, beside `records/`). */
const diskPath = (recordsDir: string, path: string): string => projectFileLocation(recordsDir, path)?.file ?? path;

/**
 * The "Attached records" section for slice `sliceId`: each effective attachment (its own, then its milestone's) as an
 * absolute path (under `recordsDir`, or its sibling `uploads/` for an upload) with its kind, source and note. A record gone from disk is marked, never a failure.
 * With `inputs` (a remote job) each is staged and named by the worker's path instead, and one gone from disk is a `MissingInputError`.
 * '' when it has none.
 */
export async function attachmentsSection(
  conn: SqlConnection, recordsDir: string, sliceId: string, audience: Exclude<Audience, 'none'>, inputs?: JobInputs,
): Promise<string> {
  const attachments = readEffectiveAttachments(conn, sliceId);
  if (attachments.length === 0) return '';
  const lines = await Promise.all(attachments.map(async (a) => {
    if (inputs) return describe(a, await inputs.add(a.path));
    const path = diskPath(recordsDir, a.path);
    return describe(a, path, await isFile(path));
  }));
  return `# Attached records\n\n${INTRO[audience]}\n${lines.join('\n')}\n\n`;
}

function describe({ kind, note, source }: SliceAttachment, path: string, present = true): string {
  return `- ${KIND_LABEL[kind]}: ${path} (from ${source})${present ? '' : ' (missing on disk)'}${note ? ` — ${note}` : ''}`;
}

/** Told to a step that runs in the safety box, so it does not try what the box cannot allow. */
const BOX_NOTE = 'You are working inside a safety box: `git stash` and creating extra branches are unavailable here; commit on the branch you are given.';

/** A revert's plan already lists its paths, so only other standalone tasks are told their files here. */
const QUICK_HINTS = "SELECT lanes_json AS hints FROM slices WHERE id = ? AND milestone_id IS NULL AND slice_kind <> 'revert'";

/** The files named with a standalone quick task, whose plain intent has nowhere else to say them; '' for any other slice. */
function fileHintsSection(conn: SqlConnection, sliceId: string): string {
  const row = conn.prepare(QUICK_HINTS).get(sliceId) as { hints: string } | undefined;
  const hints = JSON.parse(row?.hints ?? '[]') as string[];
  return hints.length === 0 ? '' : `Files named with this task (start there):\n${hints.map((hint) => `- ${hint}`).join('\n')}\n\n`;
}

/**
 * `# Slice: <title>`, the plan, the attached records, then `# Step` and `ask`. Without `recordsDir`, with `'none'`, or
 * when nothing is attached the text is exactly the plan-and-step prompt that never knew of attachments. `inputs` stages
 * the attached records for a remote job; paths the plan or `ask` name are rewritten with the whole prompt (`files/prompt`).
 */
export async function buildSliceTask(
  conn: SqlConnection, recordsDir: string | undefined,
  slice: { readonly id: string; readonly title: string; readonly plan: string }, audience: Audience, ask: string, inputs?: JobInputs, boxed = false,
): Promise<string> {
  const records = recordsDir !== undefined && audience !== 'none' ? await attachmentsSection(conn, recordsDir, slice.id, audience, inputs) : '';
  return `# Slice: ${slice.title}\n\n${slice.plan.trim()}\n\n${fileHintsSection(conn, slice.id)}${records}# Step\n\n${boxed ? `${BOX_NOTE}\n\n` : ''}${ask}`;
}
