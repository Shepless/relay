// A job's files as its worker moves them: streamed over HTTP to and from the server's folder for that job, each checked
// against its SHA-256. The credential rides a header, and a redirect is refused so it goes nowhere else.
import { WORKER_FILE_HEADERS, type JobId } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { PairedWorker } from './credential';
import { serverUrl, type Lookup } from './link';

export interface JobFilesOptions {
  readonly pairing: PairedWorker;
  readonly fetch?: typeof fetch | undefined;
  readonly lookup?: Lookup | undefined;
}

export function jobFiles({ pairing, fetch: fetchFn = fetch, lookup }: JobFilesOptions, jobId: JobId, signal: AbortSignal) {
  const request = async (name: string, init: RequestInit): Promise<Response> => {
    const url = await serverUrl(pairing.server, `/api/worker/jobs/${jobId}/files/${name}`, lookup);
    const headers = { ...init.headers, [WORKER_FILE_HEADERS.worker]: pairing.workerId, authorization: `Bearer ${pairing.credential}` };
    const answer = await fetchFn(url, { ...init, headers, redirect: 'error', signal });
    if (!answer.ok) throw new Error(`The server refused the job file ${name} (HTTP ${answer.status})`);
    return answer;
  };
  const put = async (name: string, body: Buffer | Blob, sha256: string): Promise<void> => {
    await request(name, { method: 'PUT', body, headers: { [WORKER_FILE_HEADERS.sha256]: sha256 } });
  };
  return {
    async uploadFile(name: string, path: string): Promise<void> {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
      await put(name, await openAsBlob(path), hash.digest('hex'));
    },
    async download(name: string, to: string): Promise<void> {
      const answer = await request(name, {});
      if (!answer.body) throw new Error(`The job file ${name} came without a body`);
      const hash = createHash('sha256');
      await pipeline(
        Readable.fromWeb(answer.body),
        async function* (source: AsyncIterable<Uint8Array>) {
          for await (const chunk of source) {
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(to, { flags: 'wx', mode: 0o600 }),
        { signal },
      );
      if (hash.digest('hex') !== answer.headers.get(WORKER_FILE_HEADERS.sha256)) throw new Error(`The job file ${name} arrived damaged`);
    },
    async upload(name: string, content: string): Promise<void> {
      const body = Buffer.from(content);
      await put(name, body, createHash('sha256').update(body).digest('hex'));
    },
  };
}
