/** The server reads at most 8 MiB per chunk; 4 MiB keeps each request well inside it. */
const CHUNK_BYTES = 4 * 1024 * 1024;

type Http = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Uploads one file into a project over the plain-HTTP upload routes (init, chunks in order, complete) and answers
 * the path it was stored under, the path a chat message attaches.
 */
export async function uploadFile(projectId: string, file: File, http: Http = fetch): Promise<string> {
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
  throw new Error(`The upload failed: ${(await response.text()) || response.statusText}`);
}
