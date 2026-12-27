// Visual QA on the worker: the shared runner, run against the run's warm folder, its screenshots and report sent back as
// job files. The main computer decides what of it is kept.
import { WORKER_CAPTURE_LIMITS, workerCaptureFile, type WorkerCaptureReport, type WorkerCaptureRequest } from '@relay-v3/contract';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { runVisualQa } from '../visual-qa/runner';
import type { BrowserDriver, VisualQaRequest } from '../visual-qa/types';
import type { jobFiles } from './job-files';

interface WorkerCapture {
  readonly captureId: number;
  readonly request: WorkerCaptureRequest;
  /** The run's working folder, which a project file must be inside. */
  readonly dir: string;
  /** A folder outside it for this capture's own files, so none is ever committed. */
  readonly scratch: string;
  readonly files: Pick<ReturnType<typeof jobFiles>, 'download' | 'upload' | 'uploadFile'>;
  readonly signal: AbortSignal;
  readonly driver?: BrowserDriver;
}

const clipped = (text: string): string => text.slice(0, WORKER_CAPTURE_LIMITS.detail);

export async function captureOnWorker({ captureId, request, dir, scratch, files, signal, driver }: WorkerCapture): Promise<void> {
  const work = join(scratch, `capture-${captureId}`);
  await mkdir(work, { recursive: true, mode: 0o700 });
  try {
    const { design, ...asked } = request;
    const target = design === undefined ? asked.target : basename(asked.target);
    if (design !== undefined) await files.download(design, join(work, target));
    // the runner checks every value itself, so the loose strings of the wire are safe to hand it
    const result = await runVisualQa(
      { ...(asked as Omit<VisualQaRequest, 'root' | 'outDir'>), target, root: design === undefined ? dir : work, outDir: join(work, 'out'), signal },
      driver,
    );
    let report: WorkerCaptureReport;
    if (result.ok) {
      const captures = [];
      for (const { viewport, tint, file } of result.captures) {
        const name = basename(file);
        await files.uploadFile(workerCaptureFile(captureId, name), file);
        captures.push({ viewport, tint, file: name });
      }
      const issues = result.issues.slice(0, WORKER_CAPTURE_LIMITS.issues)
        .map((issue) => ({ ...issue, selector: clipped(issue.selector), detail: clipped(issue.detail) }));
      report = { captures, issues };
    } else {
      report = { error: { code: result.error, detail: clipped(result.detail) }, captures: [], issues: [] };
    }
    await files.upload(workerCaptureFile(captureId, 'report.json'), JSON.stringify(report));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
