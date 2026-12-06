import type { UploadedFileRef } from '../../src/shared/contracts/items';

const CHUNK_TIMEOUT_MS = 90_000;
const MAX_CHUNK_RETRIES = 3;
const RETRY_DELAYS_MS = [500, 1500, 3000];

export interface StagedUploadInfo {
  uploadId: string;
  name: string;
  path: string;
  size: number;
  sha256: string;
  mimeType: string;
  createdAt: number;
}

/** Best-effort server delete for a staged or in-flight upload. */
export async function deleteStagedUpload(projectId: string, uploadId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}?projectId=${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
      headers: { 'X-Relay-Action': '1' },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Lists completed staged uploads for a project (`Settings › General`). */
export async function listStagedUploads(projectId: string): Promise<{ ok: boolean; files: StagedUploadInfo[]; totalBytes: number; error?: string }> {
  try {
    const res = await fetch(`/api/uploads?projectId=${encodeURIComponent(projectId)}`, { cache: 'no-store' });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; files?: StagedUploadInfo[]; totalBytes?: number; error?: string };
    if (!res.ok || !data.ok) {
      return { ok: false, files: [], totalBytes: 0, error: data.error || `HTTP ${res.status}` };
    }
    return { ok: true, files: data.files ?? [], totalBytes: data.totalBytes ?? 0 };
  } catch (err) {
    return { ok: false, files: [], totalBytes: 0, error: err instanceof Error ? err.message : 'Could not reach server.' };
  }
}

function sendChunkXhr(
  url: string,
  blob: Blob,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
): Promise<{ ok: boolean; status: number; error?: string; retryable: boolean }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (result: { ok: boolean; status: number; error?: string; retryable: boolean }) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      xhr.upload.onprogress = null;
      xhr.onload = null;
      xhr.onerror = null;
      xhr.ontimeout = null;
      xhr.onabort = null;
      resolve(result);
    };
    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      finish({ ok: false, status: 0, error: 'Cancelled', retryable: false });
    };
    if (signal.aborted) {
      finish({ ok: false, status: 0, error: 'Cancelled', retryable: false });
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    xhr.open('PUT', url, true);
    xhr.timeout = CHUNK_TIMEOUT_MS;
    xhr.setRequestHeader('X-Relay-Action', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(event.loaded);
      }
    };
    xhr.onload = () => {
      let body: { ok?: boolean; error?: string } = {};
      try {
        body = JSON.parse(xhr.responseText || '{}') as { ok?: boolean; error?: string };
      } catch {
        // non-JSON proxy error page
      }
      if (xhr.status >= 200 && xhr.status < 300 && body.ok !== false) {
        onProgress(blob.size);
        finish({ ok: true, status: xhr.status, retryable: false });
        return;
      }
      const retryable = xhr.status === 429 || xhr.status === 502 || xhr.status === 503 || xhr.status === 504;
      finish({ ok: false, status: xhr.status, error: body.error || `Upload failed (HTTP ${xhr.status}).`, retryable });
    };
    xhr.onerror = () => finish({ ok: false, status: 0, error: 'Network error during upload.', retryable: true });
    xhr.ontimeout = () => finish({ ok: false, status: 0, error: 'Upload chunk timed out.', retryable: true });
    xhr.onabort = () => finish({ ok: false, status: 0, error: 'Cancelled', retryable: false });
    xhr.send(blob);
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function uploadSingleFile(
  projectId: string,
  file: File,
  signal: AbortSignal,
  onUploadId: (uploadId: string) => void,
  onProgress: (loaded: number) => void,
): Promise<{ ok: true; file: UploadedFileRef } | { ok: false; error: string }> {
  let uploadId: string | undefined;
  try {
    const initRes = await fetch('/api/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
      body: JSON.stringify({ projectId, name: file.name || 'file', size: file.size, mimeType: file.type || 'application/octet-stream' }),
      signal,
    });
    const initData = (await initRes.json().catch(() => ({}))) as { ok?: boolean; uploadId?: string; chunkSize?: number; totalChunks?: number; error?: string };
    if (!initRes.ok || !initData.ok || !initData.uploadId) {
      return { ok: false, error: initData.error || `Could not start upload (HTTP ${initRes.status}).` };
    }
    uploadId = initData.uploadId;
    onUploadId(uploadId);

    const chunkSize = initData.chunkSize ?? 8 * 1024 * 1024;
    const totalChunks = initData.totalChunks ?? (file.size === 0 ? 0 : Math.ceil(file.size / chunkSize));

    for (let index = 0; index < totalChunks; index++) {
      if (signal.aborted) {
        return { ok: false, error: 'Cancelled' };
      }
      const start = index * chunkSize;
      const end = Math.min(file.size, start + chunkSize);
      const blob = file.slice(start, end);
      const chunkUrl = `/api/uploads/${encodeURIComponent(uploadId)}/chunk?projectId=${encodeURIComponent(projectId)}&index=${index}`;

      let chunkOk = false;
      let lastError = 'Upload chunk failed.';
      for (let attempt = 0; attempt < MAX_CHUNK_RETRIES; attempt++) {
        const res = await sendChunkXhr(chunkUrl, blob, signal, (chunkLoaded) => {
          onProgress(Math.min(file.size, start + chunkLoaded));
        });
        if (res.ok) {
          chunkOk = true;
          break;
        }
        lastError = res.error ?? lastError;
        if (!res.retryable || signal.aborted || attempt === MAX_CHUNK_RETRIES - 1) {
          break;
        }
        await sleep(RETRY_DELAYS_MS[attempt] ?? 2000, signal);
      }
      if (!chunkOk) {
        if (uploadId) {
          void deleteStagedUpload(projectId, uploadId);
        }
        return { ok: false, error: lastError };
      }
    }

    const doneRes = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}/complete?projectId=${encodeURIComponent(projectId)}`, {
      method: 'POST',
      headers: { 'X-Relay-Action': '1' },
      signal,
    });
    const doneData = (await doneRes.json().catch(() => ({}))) as { ok?: boolean; file?: UploadedFileRef; error?: string };
    if (!doneRes.ok || !doneData.ok || !doneData.file) {
      if (uploadId) {
        void deleteStagedUpload(projectId, uploadId);
      }
      return { ok: false, error: doneData.error || `Could not finish upload (HTTP ${doneRes.status}).` };
    }
    onProgress(file.size);
    return { ok: true, file: doneData.file };
  } catch (err) {
    if (uploadId) {
      void deleteStagedUpload(projectId, uploadId);
    }
    if (signal.aborted) {
      return { ok: false, error: 'Cancelled' };
    }
    return { ok: false, error: err instanceof Error ? err.message : 'Upload failed.' };
  }
}
