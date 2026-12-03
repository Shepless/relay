import { useCallback, useEffect, useRef, useState } from 'react';
import type { UploadedFileRef } from '../../src/shared/contracts/items';

export const MAX_ATTACHED_FILES = 20;
const CHUNK_TIMEOUT_MS = 90_000;
const MAX_CHUNK_RETRIES = 3;
const RETRY_DELAYS_MS = [500, 1500, 3000];
const MAX_CONCURRENT_FILES = 2;

export interface UploadEntry {
  localId: string;
  name: string;
  size: number;
  loaded: number;
  status: 'queued' | 'uploading' | 'ready' | 'error';
  error?: string;
  uploadId?: string;
  file?: UploadedFileRef;
}

export interface StagedUploadInfo {
  uploadId: string;
  name: string;
  path: string;
  size: number;
  sha256: string;
  mimeType: string;
  createdAt: number;
}

export function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Computes a safe DOM `<input type="file" accept="...">` value.
 * Omits `accept` whenever unset or when tokens include dotfiles (`.env`, `.secrets`) or unknown/extensionless names
 * so macOS Finder and iOS Safari never grey out files the user needs to pick.
 */
export function safeAcceptAttr(accept?: string): string | undefined {
  if (!accept?.trim()) {
    return undefined;
  }
  const tokens = accept
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  if (!tokens.length) {
    return undefined;
  }
  const standardMimeOrExt = /^([a-z0-9.+-]+\/(\*|[a-z0-9.+-]+)|\.(png|jpe?g|gif|webp|svg|pdf|txt|md|json|csv|xml|ya?ml|zip|tar|gz|mp4|mov|mp3|wav))$/i;
  if (tokens.some((token) => !standardMimeOrExt.test(token))) {
    return undefined;
  }
  return tokens.join(',');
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

async function uploadSingleFile(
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

/** Extracts regular files from a drag-and-drop DataTransfer, noting if any directory entries were skipped. */
export function extractDroppedFiles(dataTransfer: DataTransfer): { files: File[]; skippedDirs: number } {
  const files: File[] = [];
  let skippedDirs = 0;
  if (dataTransfer.items?.length) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== 'file') {
        continue;
      }
      const webkitEntry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (webkitEntry?.isDirectory) {
        skippedDirs += 1;
        continue;
      }
      const f = item.getAsFile();
      if (f) {
        files.push(f);
      }
    }
    return { files, skippedDirs };
  }
  return { files: Array.from(dataTransfer.files ?? []), skippedDirs: 0 };
}

/**
 * Reusable chunked streaming file upload hook shared by Question cards, Decks, Composer, and Start.
 * - Unmount aborts + deletes ONLY in-flight uploads (preserving `ready` uploads for `Deck` `KEPT` state).
 * - Changing `projectId` aborts in-flight uploads and resets state cleanly.
 */
export function useFileUploads(projectId: string | undefined, initialReady?: UploadedFileRef[]) {
  const [entries, setEntries] = useState<UploadEntry[]>(() =>
    (initialReady ?? []).map((file, idx) => ({
      localId: `init-${idx}-${file.uploadId ?? file.path}`,
      name: file.name,
      size: file.size ?? 0,
      loaded: file.size ?? 0,
      status: 'ready' as const,
      uploadId: file.uploadId,
      file,
    })),
  );
  const [notice, setNotice] = useState<string | null>(null);
  const rawFilesRef = useRef(new Map<string, File>());
  const controllersRef = useRef(new Map<string, AbortController>());
  const inFlightIdsRef = useRef(new Map<string, { projectId: string; uploadId?: string }>());
  const queueRef = useRef<string[]>([]);
  const runningRef = useRef(0);
  const seqRef = useRef(0);
  const projectRef = useRef(projectId);

  const abortAllInFlight = useCallback(() => {
    queueRef.current = [];
    for (const [localId, ac] of controllersRef.current) {
      ac.abort();
      const meta = inFlightIdsRef.current.get(localId);
      if (meta?.uploadId) {
        void deleteStagedUpload(meta.projectId, meta.uploadId);
      }
    }
    controllersRef.current.clear();
    inFlightIdsRef.current.clear();
    rawFilesRef.current.clear();
    runningRef.current = 0;
  }, []);

  // Abort ONLY in-flight uploads on unmount (never delete `ready` uploads so Deck KEPT survives drawer close)
  useEffect(() => () => abortAllInFlight(), [abortAllInFlight]);

  // Reset cleanly on projectId change so Project A files never leak into Project B
  useEffect(() => {
    if (projectRef.current !== projectId) {
      projectRef.current = projectId;
      abortAllInFlight();
      setEntries([]);
      setNotice(null);
    }
  }, [projectId, abortAllInFlight]);

  const pump = useCallback(() => {
    const pid = projectRef.current;
    if (!pid) {
      return;
    }
    while (runningRef.current < MAX_CONCURRENT_FILES && queueRef.current.length > 0) {
      const localId = queueRef.current.shift()!;
      const raw = rawFilesRef.current.get(localId);
      if (!raw) {
        continue;
      }
      const ac = new AbortController();
      controllersRef.current.set(localId, ac);
      inFlightIdsRef.current.set(localId, { projectId: pid });
      runningRef.current += 1;

      setEntries((prev) => prev.map((e) => (e.localId === localId ? { ...e, status: 'uploading', error: undefined, loaded: 0 } : e)));

      void uploadSingleFile(
        pid,
        raw,
        ac.signal,
        (uploadId) => {
          const info = inFlightIdsRef.current.get(localId);
          if (info) {
            info.uploadId = uploadId;
          }
          setEntries((prev) => prev.map((e) => (e.localId === localId ? { ...e, uploadId } : e)));
        },
        (loaded) => {
          setEntries((prev) => prev.map((e) => (e.localId === localId && e.status === 'uploading' ? { ...e, loaded } : e)));
        },
      ).then((res) => {
        controllersRef.current.delete(localId);
        inFlightIdsRef.current.delete(localId);
        runningRef.current = Math.max(0, runningRef.current - 1);
        if (ac.signal.aborted) {
          rawFilesRef.current.delete(localId);
          pump();
          return;
        }
        if (res.ok) {
          // Drop browser File handle once uploaded so memory/file descriptors are GC'd
          rawFilesRef.current.delete(localId);
          setEntries((prev) => prev.map((e) => (e.localId === localId ? { ...e, status: 'ready', loaded: e.size, uploadId: res.file.uploadId, file: res.file, error: undefined } : e)));
        } else {
          setEntries((prev) => prev.map((e) => (e.localId === localId ? { ...e, status: 'error', error: res.error } : e)));
        }
        pump();
      });
    }
  }, []);

  const addFiles = useCallback(
    (incoming: File[], skippedDirs = 0) => {
      if (!projectRef.current) {
        setNotice('No active project selected for upload.');
        return;
      }
      if (skippedDirs > 0) {
        setNotice(`Skipped ${skippedDirs} folder${skippedDirs === 1 ? '' : 's'} — select files inside folders instead.`);
      } else {
        setNotice(null);
      }
      if (!incoming.length) {
        return;
      }
      setEntries((prev) => {
        const room = Math.max(0, MAX_ATTACHED_FILES - prev.length);
        if (room === 0) {
          setNotice(`At most ${MAX_ATTACHED_FILES} files can be attached at once.`);
          return prev;
        }
        const accepted = incoming.slice(0, room);
        if (incoming.length > room) {
          setNotice(`Only the first ${room} file${room === 1 ? '' : 's'} were added (max ${MAX_ATTACHED_FILES}).`);
        }
        const added: UploadEntry[] = accepted.map((file) => {
          seqRef.current += 1;
          const localId = `up-${Date.now()}-${seqRef.current}`;
          rawFilesRef.current.set(localId, file);
          queueRef.current.push(localId);
          return { localId, name: file.name || 'file', size: file.size, loaded: 0, status: 'queued' };
        });
        queueMicrotask(pump);
        return [...prev, ...added];
      });
    },
    [pump],
  );

  const retry = useCallback(
    (localId: string) => {
      if (!rawFilesRef.current.has(localId)) {
        return;
      }
      setEntries((prev) => prev.map((e) => (e.localId === localId ? { ...e, status: 'queued', error: undefined, loaded: 0 } : e)));
      queueRef.current.push(localId);
      pump();
    },
    [pump],
  );

  const remove = useCallback((localId: string, deleteFromServer = true) => {
    queueRef.current = queueRef.current.filter((id) => id !== localId);
    const ac = controllersRef.current.get(localId);
    if (ac) {
      ac.abort();
      controllersRef.current.delete(localId);
    }
    const inFlight = inFlightIdsRef.current.get(localId);
    if (inFlight?.uploadId && deleteFromServer) {
      void deleteStagedUpload(inFlight.projectId, inFlight.uploadId);
    }
    inFlightIdsRef.current.delete(localId);
    rawFilesRef.current.delete(localId);
    setEntries((prev) => {
      const target = prev.find((e) => e.localId === localId);
      if (deleteFromServer && target?.uploadId && projectRef.current && !inFlight) {
        void deleteStagedUpload(projectRef.current, target.uploadId);
      }
      return prev.filter((e) => e.localId !== localId);
    });
  }, []);

  /** Clears local UI state after a message/answer has been sent WITHOUT deleting server files. */
  const clearAfterSend = useCallback(() => {
    abortAllInFlight();
    setEntries([]);
    setNotice(null);
  }, [abortAllInFlight]);

  /** Replaces staged ready files (e.g., when restoring failed send or stepping in a Deck). */
  const syncReady = useCallback(
    (files: UploadedFileRef[]) => {
      abortAllInFlight();
      setEntries(
        files.map((file, idx) => ({
          localId: `sync-${idx}-${file.uploadId ?? file.path}`,
          name: file.name,
          size: file.size ?? 0,
          loaded: file.size ?? 0,
          status: 'ready',
          uploadId: file.uploadId,
          file,
        })),
      );
      setNotice(null);
    },
    [abortAllInFlight],
  );

  const readyFiles = entries.flatMap((e) => (e.status === 'ready' && e.file ? [e.file] : []));
  const uploadingEntries = entries.filter((e) => e.status === 'uploading' || e.status === 'queued');
  const uploading = uploadingEntries.length > 0;
  const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  const loadedBytes = entries.reduce((sum, e) => sum + (e.status === 'ready' ? e.size : e.loaded), 0);
  const percent = totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : uploading ? 0 : 100;

  return {
    entries,
    readyFiles,
    uploading,
    percent,
    notice,
    addFiles,
    retry,
    remove,
    clearAfterSend,
    syncReady,
  };
}
