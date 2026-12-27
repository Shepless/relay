import { problemPayload } from '@relay-v3/contract';
import { RpcFailure } from './rpc';

/** The server reads at most 8 MiB per chunk; 4 MiB keeps each request well inside it. */
const CHUNK_BYTES = 4 * 1024 * 1024;

type Http = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Uploads one file into a project over the plain-HTTP upload routes (init, chunks in order, complete) and answers
 * the path it was stored under, the path a chat message attaches.
 */
export async function uploadFile(projectId: string, file: File, http: Http = fetch): Promise<string> {
  try {
    return await upload(projectId, file, http);
  } catch (error) {
    if (error instanceof RpcFailure) throw error;
    // fetch rejects with a TypeError when the connection drops; anything else (a reply that is not JSON) is Relay's fault
    throw new RpcFailure('failed', String(error), { reason: error instanceof TypeError ? 'relay_unreachable' : 'something_went_wrong', detail: String(error) });
  }
}

async function upload(projectId: string, file: File, http: Http): Promise<string> {
  const { uploadId } = await json<{ uploadId: string }>(http, '/api/uploads/init', { projectId, name: file.name, bytes: file.size });
  for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
    await checked(await http(`/api/uploads/${encodeURIComponent(uploadId)}/chunk`, { method: 'PUT', body: file.slice(offset, offset + CHUNK_BYTES) }));
  }
  const { path } = await json<{ path: string }>(http, `/api/uploads/${encodeURIComponent(uploadId)}/complete`, {});
  return path;
}

async function json<T>(http: Http, url: string, body: object): Promise<T> {
  const response = await checked(await http(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return (await response.json()) as T;
}

async function checked(response: Response): Promise<Response> {
  if (response.ok) return response;
  throw await failureOf(response);
}

/** The refusal an upload reply carries: its JSON `reason`/`detail` or `message` when it has them, else its text as technical detail. */
async function failureOf(response: Response): Promise<RpcFailure> {
  const text = (await response.text()) || response.statusText;
  const said: unknown = (() => { try { return JSON.parse(text); } catch { return undefined; } })();
  const record = typeof said === 'object' && said !== null ? (said as Record<string, unknown>) : {};
  // only the problem's own keys: the reply may carry others (`error`, `message`) and the payload schema is strict
  const reason = problemPayload.safeParse(Object.fromEntries(['reason', 'params', 'detail'].filter((key) => record[key] !== undefined).map((key) => [key, record[key]])));
  const message = typeof record['message'] === 'string' ? record['message'] : typeof record['error'] === 'string' ? record['error'] : text;
  return new RpcFailure(response.status === 404 ? 'notFound' : response.status >= 500 ? 'failed' : 'invalid', message, reason.ok ? reason.value : undefined);
}
