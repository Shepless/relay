import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectEntry } from '../projectList';
import {
  createProjectHandoverArchive,
  detectHandoverEnvFiles,
  exportProjectHandover,
  measurePathBytes,
  type HandoverArchiveFormat,
  type ProjectHandoverBundle,
} from '../../server/handover';
import { parseGitHubCloneTarget } from '../../server/projectsFs';

const execFileAsync = promisify(execFile);

/** 16 MiB raw binary chunk size — safely below Cloudflare Proxy's 100 MiB request limit. */
export const HANDOVER_CHUNK_BYTES = 16 * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 120_000;
const FINALIZE_TIMEOUT_MS = 60_000;
const IMPORT_JOB_TIMEOUT_MS = 10 * 60_000;

export interface LocalGitHandoverInfo {
  ok: boolean;
  error?: string;
  remoteUrl: string | null;
  branch: string | null;
  uncommittedCount: number;
  unpushedCount: number;
  hasUpstream: boolean;
  envFiles: string[];
}

export interface MoveProgressEvent {
  phase: 'push' | 'auth' | 'stop' | 'pack' | 'upload' | 'server' | 'finish';
  label: string;
  detail?: string;
  percent: number;
}

export interface MovePreflightData {
  ok: boolean;
  error?: string;
  projectName: string;
  remoteUrl: string | null;
  branch: string | null;
  uncommittedCount: number;
  unpushedCount: number;
  hasUpstream: boolean;
  busy: boolean;
  envFiles: string[];
  sizes: {
    dbBytes: number;
    recordsBytes: number;
    blobsBytes: number;
  };
  defaultServerUrl: string;
  discoveredServers: { name: string; url: string }[];
}

export interface MoveStartOptions {
  serverUrl: string;
  pushCommits: boolean;
  includeEnvFiles: boolean;
  includeBlobs: boolean;
  removeLocalAfter: boolean;
}

export interface MoveToServerResult {
  ok: boolean;
  canceled?: boolean;
  removedLocal?: boolean;
  serverProjectUrl?: string;
  message: string;
}

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${mb.toFixed(0)} MB` : `${mb.toFixed(1)} MB`;
}

function combineSignals(userSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timerSignal = AbortSignal.timeout(timeoutMs);
  return userSignal ? AbortSignal.any([userSignal, timerSignal]) : timerSignal;
}

function isAbortError(err: unknown, userSignal?: AbortSignal): boolean {
  if (userSignal?.aborted) {
    return true;
  }
  return err instanceof Error && err.name === 'AbortError';
}

/** Measures `relay.db`, `records/`, and `blobs/` sizes for preflight preview. */
export function measureProjectHandoverSizes(pHome: string): { dbBytes: number; recordsBytes: number; blobsBytes: number } {
  const db = measurePathBytes(path.join(pHome, 'relay.db')) + measurePathBytes(path.join(pHome, 'relay.db-wal'));
  const records = measurePathBytes(path.join(pHome, 'records'));
  const blobs = measurePathBytes(path.join(pHome, 'blobs'));
  return { dbBytes: db, recordsBytes: records, blobsBytes: blobs };
}

/**
 * Inspects a local git repository before moving it to a remote Relay Server:
 * verifies a GitHub `origin` remote, checks dirty files and unpushed commits,
 * and detects allowlisted `.env` / `.env.local` files.
 */
export async function inspectLocalGitForHandover(
  projectRoot: string,
  env: Record<string, string> = {},
): Promise<LocalGitHandoverInfo> {
  const execOpts = { cwd: projectRoot, timeout: 10_000, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' } };
  const envFiles = detectHandoverEnvFiles(projectRoot);

  let remoteUrl: string | null = null;
  try {
    const r = await execFileAsync('git', ['remote', 'get-url', 'origin'], execOpts);
    remoteUrl = r.stdout.trim() || null;
  } catch {
    return {
      ok: false,
      error: 'This folder has no git "origin" remote. Push it to GitHub first so the Relay Server can clone it.',
      remoteUrl: null,
      branch: null,
      uncommittedCount: 0,
      unpushedCount: 0,
      hasUpstream: false,
      envFiles,
    };
  }

  const parsedRemote = parseGitHubCloneTarget(remoteUrl ?? '');
  if (!parsedRemote.ok) {
    return {
      ok: false,
      error: parsedRemote.error,
      remoteUrl,
      branch: null,
      uncommittedCount: 0,
      unpushedCount: 0,
      hasUpstream: false,
      envFiles,
    };
  }

  let branch: string | null = null;
  try {
    const b = await execFileAsync('git', ['branch', '--show-current'], execOpts);
    branch = b.stdout.trim() || null;
  } catch {
    branch = null;
  }

  let uncommittedCount = 0;
  try {
    const st = await execFileAsync('git', ['status', '--porcelain'], execOpts);
    uncommittedCount = st.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean).length;
  } catch {
    uncommittedCount = 0;
  }

  let hasUpstream = false;
  let unpushedCount = 0;
  try {
    await execFileAsync('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], execOpts);
    hasUpstream = true;
    const rev = await execFileAsync('git', ['rev-list', '--count', '@{u}..HEAD'], execOpts);
    unpushedCount = Number.parseInt(rev.stdout.trim(), 10) || 0;
  } catch {
    hasUpstream = false;
    try {
      const cnt = await execFileAsync('git', ['rev-list', '--count', 'HEAD'], execOpts);
      unpushedCount = Number.parseInt(cnt.stdout.trim(), 10) || 0;
    } catch {
      unpushedCount = 0;
    }
  }

  return {
    ok: true,
    remoteUrl,
    branch,
    uncommittedCount,
    unpushedCount,
    hasUpstream,
    envFiles,
  };
}

/** Pushes the current local branch to `origin` before handover. */
export async function pushLocalBranchForHandover(
  projectRoot: string,
  branch: string | null,
  hasUpstream: boolean,
  env: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const execOpts = { cwd: projectRoot, timeout: 60_000, signal, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' } };
  const args = hasUpstream ? ['push'] : branch ? ['push', '-u', 'origin', branch] : ['push'];
  try {
    await execFileAsync('git', args, execOpts);
    return { ok: true };
  } catch (err) {
    if (isAbortError(err, signal)) {
      return { ok: false, error: 'Canceled.' };
    }
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: (e.stderr || e.message || 'git push failed').trim() };
  }
}

export type HandoverFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Checks whether the current fetch session can reach `/api/server/status` without a Cloudflare Access redirect. */
export async function probeRemoteServerAuth(serverUrl: string, fetchFn: HandoverFetchFn): Promise<boolean> {
  try {
    const res = await fetchFn(`${serverUrl}/api/server/status`, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 200) {
      return false;
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return false;
    }
    const body = (await res.json()) as { ok?: unknown };
    return body?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Packs `relay.db` (WAL-checkpointed), full `records/`, and optionally `blobs/` into a fast-gzipped
 * `.tar.gz` archive and uploads it to `POST <serverUrl>/api/projects/import-chunk` in fixed-size
 * raw binary chunks while emitting live progress events.
 */
export async function uploadProjectArchiveChunked(
  serverUrl: string,
  projectHomeDir: string,
  fetchFn: HandoverFetchFn,
  opts?: {
    chunkBytes?: number;
    includeBlobs?: boolean;
    signal?: AbortSignal;
    onProgress?: (ev: MoveProgressEvent) => void;
  },
): Promise<{ ok: true; uploadId: string | null; chunks: number; compressedBytes: number } | { ok: false; error: string; canceled?: boolean }> {
  const chunkBytes = opts?.chunkBytes ?? HANDOVER_CHUNK_BYTES;
  const uploadId = crypto.randomBytes(16).toString('hex');
  const tmpArchive = path.join(os.tmpdir(), `relay-handover-${uploadId}.tar.gz`);
  try {
    opts?.onProgress?.({
      phase: 'pack',
      label: 'Packing project archive…',
      detail: opts?.includeBlobs === false ? 'Compressing database, roadmap, slices, and records' : 'Compressing database, roadmap, slices, records, and attachments',
      percent: 14,
    });
    const hasFiles = await createProjectHandoverArchive(projectHomeDir, tmpArchive, {
      includeBlobs: opts?.includeBlobs,
      signal: opts?.signal,
    });
    if (!hasFiles) {
      return { ok: true, uploadId: null, chunks: 0, compressedBytes: 0 };
    }
    const totalSize = fs.statSync(tmpArchive).size;
    if (totalSize === 0) {
      return { ok: false, error: 'Compressed project archive was empty.' };
    }
    const totalChunks = Math.max(1, Math.ceil(totalSize / chunkBytes));
    const fd = fs.openSync(tmpArchive, 'r');
    let index = 0;
    try {
      let offset = 0;
      const buf = Buffer.allocUnsafe(Math.min(chunkBytes, totalSize));
      while (offset < totalSize) {
        if (opts?.signal?.aborted) {
          return { ok: false, canceled: true, error: 'Canceled.' };
        }
        const toRead = Math.min(buf.length, totalSize - offset);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
        if (bytesRead <= 0) {
          break;
        }
        const uploadPct = 22 + Math.round((offset / totalSize) * 48);
        opts?.onProgress?.({
          phase: 'upload',
          label: `Uploading chunk ${index + 1} of ${totalChunks}…`,
          detail: `${formatMb(offset)} of ${formatMb(totalSize)} compressed`,
          percent: uploadPct,
        });
        const slice = new Uint8Array(buf.subarray(0, bytesRead));
        const res = await fetchFn(
          `${serverUrl}/api/projects/import-chunk?uploadId=${encodeURIComponent(uploadId)}&index=${index}`,
          {
            method: 'POST',
            redirect: 'manual',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Relay-Action': '1',
            },
            body: slice,
            signal: combineSignals(opts?.signal, CHUNK_TIMEOUT_MS),
          },
        );
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          let msg = '';
          try {
            const parsed = JSON.parse(text) as { error?: string; message?: string };
            msg = parsed.error || parsed.message || '';
          } catch {
            msg = '';
          }
          return {
            ok: false,
            error:
              msg ||
              (res.status === 404
                ? 'Server does not support chunked uploads yet. Update Relay Server to the latest build first.'
                : res.status === 302 || res.status === 401 || res.status === 403
                  ? 'Server authentication expired. Try again to re-sign in.'
                  : `Chunk ${index + 1} upload failed (HTTP ${res.status}).`),
          };
        }
        offset += bytesRead;
        index += 1;
      }
      opts?.onProgress?.({
        phase: 'upload',
        label: 'Upload complete',
        detail: `${formatMb(totalSize)} transferred in ${index} chunk${index === 1 ? '' : 's'}`,
        percent: 72,
      });
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, uploadId, chunks: index, compressedBytes: totalSize };
  } catch (err) {
    if (isAbortError(err, opts?.signal)) {
      return { ok: false, canceled: true, error: 'Canceled.' };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      fs.rmSync(tmpArchive, { force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Triggers `POST <serverUrl>/api/projects/import` with `async: true` so large repos/archives never
 * hit Cloudflare's 100s response timeout, polling `GET /api/projects/import-status?jobId=...` for
 * live server-side stage updates (also supports legacy synchronous `200` responses).
 */
export async function uploadHandoverBundle(
  serverUrl: string,
  bundle: ProjectHandoverBundle,
  fetchFn: HandoverFetchFn,
  dbUploadId?: string,
  archiveFormat: HandoverArchiveFormat = 'db-gz',
  opts?: { signal?: AbortSignal; onProgress?: (ev: MoveProgressEvent) => void; pollIntervalMs?: number },
): Promise<{ ok: true; project: { id: string; name: string }; url: string } | { ok: false; error: string; canceled?: boolean }> {
  try {
    opts?.onProgress?.({
      phase: 'server',
      label: 'Starting import on server…',
      percent: 74,
    });
    const res = await fetchFn(`${serverUrl}/api/projects/import`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Action': '1',
      },
      body: JSON.stringify({ bundle, async: true, ...(dbUploadId ? { dbUploadId, archiveFormat } : {}) }),
      signal: combineSignals(opts?.signal, FINALIZE_TIMEOUT_MS),
    });
    const text = await res.text();
    type UploadResp = {
      ok?: boolean;
      jobId?: string;
      error?: string;
      message?: string;
      project?: { id: string; name: string };
      url?: string;
    };
    let parsed: UploadResp | null = null;
    try {
      parsed = JSON.parse(text) as UploadResp;
    } catch {
      parsed = null;
    }

    // Async 202 Accepted job -> poll /api/projects/import-status until done or error
    if (res.status === 202 && parsed?.ok && parsed.jobId) {
      const deadline = Date.now() + IMPORT_JOB_TIMEOUT_MS;
      const pollMs = opts?.pollIntervalMs ?? 500;
      while (Date.now() < deadline) {
        if (opts?.signal?.aborted) {
          return { ok: false, canceled: true, error: 'Canceled.' };
        }
        await new Promise((r) => setTimeout(r, pollMs));
        const stRes = await fetchFn(
          `${serverUrl}/api/projects/import-status?jobId=${encodeURIComponent(parsed.jobId)}`,
          {
            method: 'GET',
            redirect: 'manual',
            headers: { Accept: 'application/json' },
            signal: combineSignals(opts?.signal, 15_000),
          },
        );
        if (!stRes.ok) {
          return { ok: false, error: `Lost import status on server (HTTP ${stRes.status}).` };
        }
        type JobResp = {
          ok?: boolean;
          job?: {
            state: 'running' | 'done' | 'error';
            stage: string;
            label: string;
            percent: number;
            project?: { id: string; name: string };
            url?: string;
            error?: string;
          };
        };
        const stBody = (await stRes.json()) as JobResp;
        const job = stBody?.job;
        if (!job) {
          return { ok: false, error: 'Malformed server import status response.' };
        }
        if (job.state === 'done' && job.project && job.url) {
          opts?.onProgress?.({ phase: 'finish', label: 'Project is live on server', percent: 100 });
          return { ok: true, project: job.project, url: job.url };
        }
        if (job.state === 'error') {
          return { ok: false, error: job.error || job.label || 'Server import failed.' };
        }
        const mappedPct = 74 + Math.round((Math.max(0, Math.min(100, job.percent)) / 100) * 24);
        opts?.onProgress?.({
          phase: 'server',
          label: `Server: ${job.label}`,
          percent: mappedPct,
        });
      }
      return { ok: false, error: 'Server import timed out after 10 minutes.' };
    }

    if (!res.ok || !parsed?.ok || !parsed.project || !parsed.url) {
      const reason =
        parsed?.error ||
        parsed?.message ||
        (res.status === 302 || res.status === 401 || res.status === 403
          ? 'Server authentication expired. Try again to re-sign in.'
          : `Server returned HTTP ${res.status}.`);
      return { ok: false, error: reason };
    }
    opts?.onProgress?.({ phase: 'finish', label: 'Project is live on server', percent: 100 });
    return { ok: true, project: parsed.project, url: parsed.url };
  } catch (err) {
    if (isAbortError(err, opts?.signal)) {
      return { ok: false, canceled: true, error: 'Canceled.' };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Full end-to-end atomic export & upload helper used by Electron main process.
 * Streams `project.tar.gz` in 16 MiB chunks, tracks async server import progress, and always
 * restarts the local engine cleanly on cancellation or failure.
 */
export async function executeAtomicHandover(opts: {
  entry: ProjectEntry;
  projectHomeDir: string;
  serverUrl: string;
  includeEnvFiles: boolean;
  includeBlobs?: boolean;
  stopLocalEngine(): Promise<void>;
  restartLocalEngine(): void;
  fetchFn: HandoverFetchFn;
  chunkBytes?: number;
  signal?: AbortSignal;
  onProgress?: (ev: MoveProgressEvent) => void;
  pollIntervalMs?: number;
}): Promise<{ ok: true; project: { id: string; name: string }; url: string } | { ok: false; error: string; canceled?: boolean }> {
  opts.onProgress?.({
    phase: 'stop',
    label: 'Stopping local engine & flushing database…',
    percent: 8,
  });
  await opts.stopLocalEngine();
  try {
    if (opts.signal?.aborted) {
      opts.restartLocalEngine();
      return { ok: false, canceled: true, error: 'Canceled.' };
    }
    const staged = await uploadProjectArchiveChunked(opts.serverUrl, opts.projectHomeDir, opts.fetchFn, {
      chunkBytes: opts.chunkBytes,
      includeBlobs: opts.includeBlobs,
      signal: opts.signal,
      onProgress: opts.onProgress,
    });
    if (!staged.ok) {
      opts.restartLocalEngine();
      return staged;
    }
    const dbUploadId = staged.uploadId ?? undefined;
    const bundle = await exportProjectHandover(opts.entry, opts.projectHomeDir, {
      includeEnvFiles: opts.includeEnvFiles,
      omitDb: Boolean(dbUploadId),
    });
    const uploaded = await uploadHandoverBundle(opts.serverUrl, bundle, opts.fetchFn, dbUploadId, 'project-tar-gz', {
      signal: opts.signal,
      onProgress: opts.onProgress,
      pollIntervalMs: opts.pollIntervalMs,
    });
    if (!uploaded.ok) {
      opts.restartLocalEngine();
      return uploaded;
    }
    return uploaded;
  } catch (err) {
    opts.restartLocalEngine();
    if (isAbortError(err, opts.signal)) {
      return { ok: false, canceled: true, error: 'Canceled.' };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
