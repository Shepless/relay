import { WORKER_LIMITS, type JobId, type WorkerFrame } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { httpToolClient } from '../tools/bridge';
import { openToolForward } from './tool-forward';

const jobId = 'job-1' as JobId;

test('carries a large call and its answer in pieces, and refuses waiting and later calls once closed', async () => {
  const sent: Extract<WorkerFrame, { type: 'job.tool' }>[] = [];
  let arrived = (): void => undefined;
  const forward = await openToolForward(jobId, (frame) => {
    if (frame.type !== 'job.tool') return;
    sent.push(frame);
    if (frame.last) arrived();
  });
  const next = () => new Promise<void>((resolve) => { arrived = resolve; });
  const client = httpToolClient(forward.url, 'session-token');
  const signal = new AbortController().signal;
  const text = 'x'.repeat(WORKER_LIMITS.chunk * 2);

  let call = next();
  const answered = client.call('echo', { text }, signal);
  await call;
  expect(sent.length).toBeGreaterThan(1);
  expect(JSON.parse(sent.map((frame) => frame.chunk).join(''))).toEqual({ name: 'echo', arguments: { text } });
  expect(sent[0]).toMatchObject({ jobId, callId: 1, path: '/call', token: 'session-token' });
  const result = { type: 'job.tool.result', jobId, callId: 1, status: 200 } as const;
  forward.answer({ ...result, jobId: 'job-2' as JobId, chunk: 'not ours', last: true });
  forward.answer({ ...result, chunk: '{"ok":true,', last: false });
  forward.answer({ ...result, chunk: '"value":"done"}', last: true });
  expect(await answered).toEqual({ ok: true, value: 'done' });

  call = next();
  const waiting = client.call('echo', {}, signal);
  await call;
  forward.close();
  expect(await waiting).toMatchObject({ ok: false, error: expect.stringContaining('no longer valid') });
  const frames = sent.length;
  expect(await client.call('echo', {}, signal)).toMatchObject({ ok: false });
  expect(sent.length).toBe(frames);
});
