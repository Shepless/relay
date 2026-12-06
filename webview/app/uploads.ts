import { useCallback, useEffect, useRef, useState } from 'react';
import type { UploadedFileRef } from '../../src/shared/contracts/items';
import { deleteStagedUpload, uploadSingleFile } from './uploadTransfer';
export { deleteStagedUpload, listStagedUploads, type StagedUploadInfo } from './uploadTransfer';

export const MAX_ATTACHED_FILES = 20;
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
