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
  type HandoverArchiveFormat,
  type ProjectHandoverBundle,
} from '../../server/handover';
import { parseGitHubCloneTarget } from '../../server/projectsFs';

const execFileAsync = promisify(execFile);

/** 16 MiB raw binary chunk size — safely below Cloudflare Proxy's 100 MiB request limit. */
export const HANDOVER_CHUNK_BYTES = 16 * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 120_000;
const FINALIZE_TIMEOUT_MS = 300_000;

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

export interface MoveToServerResult {
  ok: boolean;
  canceled?: boolean;
  removedLocal?: boolean;
  serverProjectUrl?: string;
  message: string;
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
): Promise<{ ok: true } | { ok: false; error: string }> {
  const execOpts = { cwd: projectRoot, timeout: 60_000, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' } };
  const args = hasUpstream ? ['push'] : branch ? ['push', '-u', 'origin', branch] : ['push'];
  try {
    await execFileAsync('git', args, execOpts);
    return { ok: true };
  } catch (err) {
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
 * Packs `relay.db` (WAL-checkpointed), full `records/` (roadmap, milestones, slices, knowledge,
 * agents, designs, reports, settings, rules, run.json), and `blobs/` into a `.tar.gz` archive
 * and uploads it to `POST <serverUrl>/api/projects/import-chunk` in fixed-size raw binary chunks.
 */
export async function uploadProjectArchiveChunked(
  serverUrl: string,
  projectHomeDir: string,
  fetchFn: HandoverFetchFn,
  chunkBytes = HANDOVER_CHUNK_BYTES,
): Promise<{ ok: true; uploadId: string | null; chunks: number; compressedBytes: number } | { ok: false; error: string }> {
  const uploadId = crypto.randomBytes(16).toString('hex');
  const tmpArchive = path.join(os.tmpdir(), `relay-handover-${uploadId}.tar.gz`);
  try {
    const hasFiles = await createProjectHandoverArchive(projectHomeDir, tmpArchive);
    if (!hasFiles) {
      return { ok: true, uploadId: null, chunks: 0, compressedBytes: 0 };
    }
    const totalSize = fs.statSync(tmpArchive).size;
    if (totalSize === 0) {
      return { ok: false, error: 'Compressed project archive was empty.' };
    }
    const fd = fs.openSync(tmpArchive, 'r');
    let index = 0;
    try {
      let offset = 0;
      const buf = Buffer.allocUnsafe(Math.min(chunkBytes, totalSize));
      while (offset < totalSize) {
        const toRead = Math.min(buf.length, totalSize - offset);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
        if (bytesRead <= 0) {
          break;
        }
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
            signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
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
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, uploadId, chunks: index, compressedBytes: totalSize };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      fs.rmSync(tmpArchive, { force: true });
    } catch {
      // ignore
    }
  }
}

/** Uploads an exported project handover bundle (plus optional staged `dbUploadId` & `archiveFormat`) to `POST <serverUrl>/api/projects/import`. */
export async function uploadHandoverBundle(
  serverUrl: string,
  bundle: ProjectHandoverBundle,
  fetchFn: HandoverFetchFn,
  dbUploadId?: string,
  archiveFormat: HandoverArchiveFormat = 'db-gz',
): Promise<{ ok: true; project: { id: string; name: string }; url: string } | { ok: false; error: string }> {
  try {
    const res = await fetchFn(`${serverUrl}/api/projects/import`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Action': '1',
      },
      body: JSON.stringify({ bundle, ...(dbUploadId ? { dbUploadId, archiveFormat } : {}) }),
      signal: AbortSignal.timeout(FINALIZE_TIMEOUT_MS),
    });
    const text = await res.text();
    type UploadResp = { ok?: boolean; error?: string; message?: string; project?: { id: string; name: string }; url?: string };
    let parsed: UploadResp | null = null;
    try {
      parsed = JSON.parse(text) as UploadResp;
    } catch {
      parsed = null;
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
    return { ok: true, project: parsed.project, url: parsed.url };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Full end-to-end atomic export & upload helper used by Electron main process.
 * Streams `relay.db` gzipped in 16 MiB chunks so arbitrarily large project databases pass cleanly
 * through Cloudflare Proxy (100 MiB limit), then finalizes metadata + git clone + `.env` files.
 * Always restarts the local engine if anything fails before completion.
 */
export async function executeAtomicHandover(opts: {
  entry: ProjectEntry;
  projectHomeDir: string;
  serverUrl: string;
  includeEnvFiles: boolean;
  stopLocalEngine(): Promise<void>;
  restartLocalEngine(): void;
  fetchFn: HandoverFetchFn;
  chunkBytes?: number;
}): Promise<{ ok: true; project: { id: string; name: string }; url: string } | { ok: false; error: string }> {
  await opts.stopLocalEngine();
  try {
    const staged = await uploadProjectArchiveChunked(opts.serverUrl, opts.projectHomeDir, opts.fetchFn, opts.chunkBytes);
    if (!staged.ok) {
      opts.restartLocalEngine();
      return staged;
    }
    const dbUploadId = staged.uploadId ?? undefined;
    const bundle = await exportProjectHandover(opts.entry, opts.projectHomeDir, {
      includeEnvFiles: opts.includeEnvFiles,
      omitDb: Boolean(dbUploadId),
    });
    const uploaded = await uploadHandoverBundle(opts.serverUrl, bundle, opts.fetchFn, dbUploadId, 'project-tar-gz');
    if (!uploaded.ok) {
      opts.restartLocalEngine();
      return uploaded;
    }
    return uploaded;
  } catch (err) {
    opts.restartLocalEngine();
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
