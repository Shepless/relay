import { parseServerFrame, parseWorkerFrame, workerCaptureFile, type JobId, type ServerToEngine, type WorkerFrame } from '@relay-v3/contract';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { remoteCapture } from '../pipeline/remote-capture';
import { createRemoteJobs } from '../pipeline/remote-jobs';
import type { BrowserDriver } from '../visual-qa/types';
import { captureOnWorker } from './capture';

const root = mkdtempSync(join(tmpdir(), 'relay-capture-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const jobId = '55555555-5555-4555-8555-555555555555' as JobId;

/**
 * Main and a worker joined as the link joins them: each frame read back as the wire would, job files in one shared folder.
 * `before` runs once the worker has its screenshots, just ahead of main hearing of them.
 */
function joined(name: string, shot: Buffer, before: (end: (frame: WorkerFrame) => void) => void = () => undefined) {
  const at = join(root, name);
  const [worktree, scratch, jobDir, records] = ['worktree', 'scratch', 'job', 'records'].map((folder) => join(at, folder)) as [string, string, string, string];
  for (const folder of [worktree, scratch, jobDir, join(records, 'designs')]) mkdirSync(folder, { recursive: true });
  const loaded: string[] = [];
  const driver: BrowserDriver = {
    open: () => Promise.resolve({
      setViewport: () => Promise.resolve(), load: (source) => Promise.resolve(void loaded.push(source.kind === 'html' ? source.html : source.url)),
      evaluate: () => Promise.resolve([]), screenshot: () => Promise.resolve(shot), drainErrors: () => [{ kind: 'console_error', detail: 'x'.repeat(900) }], close: () => Promise.resolve(),
    }),
  };
  const files = {
    download: (file: string, to: string) => copyFile(join(jobDir, file), to),
    upload: (file: string, content: string) => writeFile(join(jobDir, file), content),
    uploadFile: (file: string, path: string) => copyFile(path, join(jobDir, file)),
  };
  const jobs = createRemoteJobs({
    repoDir: at, jobsDir: at,
    send: (message) => {
      if (message.type !== 'worker.job') return;
      const read = parseServerFrame(JSON.stringify(message.frame));
      if (!read.ok) throw new Error(read.reason);
      if (read.frame.type !== 'job.capture') return;
      const { captureId, request } = read.frame;
      void captureOnWorker({ captureId, request, dir: worktree, scratch, files, driver, signal: new AbortController().signal }).then(() => {
        before(hear);
        hear({ type: 'job.captured', jobId, captureId });
      });
    },
  });
  const hear = (frame: WorkerFrame): void => {
    const read = parseWorkerFrame(JSON.stringify(frame));
    if (!read.ok) throw new Error(read.reason);
    jobs.receive({ type: 'worker.job', jobId, frame: read.frame as Extract<ServerToEngine, { type: 'worker.job' }>['frame'] });
  };
  let finishing = false;
  const capture = remoteCapture({ link: jobs.open('lease', jobId, () => undefined), dir: jobDir, over: () => finishing });
  const kept = () => (existsSync(join(records, 'qa')) ? readdirSync(join(records, 'qa')) : []);
  return { capture, worktree, scratch, jobDir, records, loaded, kept, finish: () => { finishing = true; } };
}

test('remote-visual-qa-capture: the worker captures its own folder, or a design main sends it, and main keeps the screenshots', async () => {
  const main = joined('capture', PNG);
  writeFileSync(join(main.worktree, 'page.html'), '<main>built on the worker</main>');
  writeFileSync(join(main.records, 'designs/board.html'), '<main>saved on main</main>');
  const outDir = join(main.records, 'qa');

  const built = await main.capture({ target: 'page.html', root: '/main/repo', outDir, title: 'Home', viewports: ['mobile'], tints: ['dark'] }, false);
  expect(built).toEqual({
    ok: true, captures: [{ viewport: 'mobile', tint: 'dark', file: join(outDir, 'home-mobile-dark.png') }],
    issues: [{ kind: 'console_error', viewport: null, tint: null, selector: '', detail: 'x'.repeat(500) }],
  });
  expect(readFileSync(join(outDir, 'home-mobile-dark.png'))).toEqual(PNG);
  expect(await main.capture({ target: 'designs/board.html', root: main.records, outDir, viewports: ['desktop'] }, true)).toMatchObject({ ok: true });
  expect(main.loaded).toEqual(['<main>built on the worker</main>', '<main>saved on main</main>']);
  expect(main.kept().sort()).toEqual(['board-desktop.png', 'home-mobile-dark.png']);
  expect(readdirSync(main.scratch)).toEqual([]);

  expect(await main.capture({ target: 'nope.html', root: '/main/repo', outDir }, false)).toMatchObject({ ok: false, error: 'invalid_request' });
  expect(await main.capture({ target: 'designs/missing.html', root: main.records, outDir }, true)).toMatchObject({ ok: false, error: 'invalid_request' });
  expect(readdirSync(main.scratch)).toEqual([]);
});

test('remote-visual-qa-cutoff: nothing is kept once the step is finishing or its job has ended, nor anything that is no PNG', async () => {
  const request = (records: string) => ({ target: 'page.html', root: '/main/repo', outDir: join(records, 'qa'), viewports: ['mobile' as const] });
  const page = (worktree: string) => writeFileSync(join(worktree, 'page.html'), '<main>hi</main>');

  const ended = joined('ended', PNG, (hear) => hear({ type: 'job.done', jobId, status: 'succeeded', inputCommit: 'a'.repeat(40), resultCommit: null, exitCode: null }));
  page(ended.worktree);
  await expect(ended.capture(request(ended.records), false)).rejects.toThrow('The step has ended');
  // the screenshots did arrive; they are just not taken in
  expect(readdirSync(ended.jobDir)).toContain(workerCaptureFile(1, 'page-mobile.png'));
  expect(ended.kept()).toEqual([]);
  await expect(ended.capture(request(ended.records), false)).rejects.toThrow('The step has ended');

  const finishing = joined('finishing', PNG, () => finishing.finish());
  page(finishing.worktree);
  await expect(finishing.capture(request(finishing.records), false)).rejects.toThrow('The step has ended');
  expect(finishing.kept()).toEqual([]);

  const forged = joined('forged', Buffer.from('<svg/>'));
  page(forged.worktree);
  await expect(forged.capture(request(forged.records), false)).rejects.toThrow('not a PNG');
  expect(forged.kept()).toEqual([]);
});
