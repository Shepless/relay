// Main's side of a `visual_qa` run on a worker: asks the job for it, then keeps only what checks out as screenshots, and
// only while the step's turn is still under way.
import { workerCaptureFile, workerCaptureReport, type WorkerCaptureReport } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertSavedRecord } from '../tools/records';
import type { QaIssue, VisualQaResult } from '../visual-qa/types';
import type { AgentLink, RemoteCapture } from './remote-jobs';

const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_PNG_BYTES = 32 * 1024 * 1024;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The names the runner gives its screenshots; anything else never reaches the records. */
const PNG_NAME = /^[a-z0-9][a-z0-9_-]{0,110}\.png$/i;

const ENDED = 'The step has ended: its screenshots are not kept';

/** A file the worker sent, refused when it is missing or larger than `limit`. */
async function sent(file: string, limit: number): Promise<Buffer> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size > limit) throw new Error('The worker did not send its screenshots whole');
  return readFile(file);
}

interface RemoteCaptureInput {
  readonly link: Pick<AgentLink, 'capture'>;
  /** The job's folder on this computer. */
  readonly dir: string;
  /** Whether the turn is past taking evidence: finishing, stopped or its worker lost. */
  readonly over: () => boolean;
}

export function remoteCapture({ link, dir, over }: RemoteCaptureInput): RemoteCapture {
  /** Screenshots are written beside their names first and moved into place together, only if the step still runs. */
  const keep = async (captureId: number, report: WorkerCaptureReport, outDir: string): Promise<VisualQaResult> => {
    await mkdir(outDir, { recursive: true });
    const parts: { from: string; to: string }[] = [];
    const captures = [];
    try {
      for (const { viewport, tint, file } of report.captures) {
        if (!PNG_NAME.test(file)) throw new Error('The worker named a screenshot wrongly');
        const png = await sent(join(dir, workerCaptureFile(captureId, file)), MAX_PNG_BYTES);
        if (!png.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) throw new Error('The worker sent a screenshot that is not a PNG');
        const part = { from: join(outDir, `.${randomUUID()}.part`), to: join(outDir, file) };
        parts.push(part);
        await writeFile(part.from, png, { flag: 'wx' });
        captures.push({ viewport, tint, file: part.to });
      }
      if (over()) throw new Error(ENDED);
      for (const { from, to } of parts) renameSync(from, to); // in the same turn as the check above
      return { ok: true, captures, issues: report.issues as QaIssue[] };
    } finally {
      await Promise.all(parts.map(({ from }) => rm(from, { force: true })));
    }
  };

  return async (request, design) => {
    if (over()) throw new Error(ENDED);
    const { target, root, outDir, ...options } = request;
    let held: string | undefined;
    if (design) {
      try {
        await assertSavedRecord(root, target);
      } catch (error) {
        return { ok: false, error: 'invalid_request', detail: error instanceof Error ? error.message : String(error) };
      }
      held = `design-${randomUUID()}.html`;
      await copyFile(join(root, target), join(dir, held));
    }
    const captureId = await link.capture({ ...options, target, ...(held === undefined ? {} : { design: held }) });
    const file = await sent(join(dir, workerCaptureFile(captureId, 'report.json')), MAX_REPORT_BYTES);
    const report = workerCaptureReport.parse(JSON.parse(file.toString('utf8')));
    return report.error ? { ok: false, error: report.error.code, detail: report.error.detail } : keep(captureId, report, outDir);
  };
}
