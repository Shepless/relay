import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProjectEntry } from '../projectList';
import { detectHandoverEnvFiles, exportProjectHandover, type ProjectHandoverBundle } from '../../server/handover';
import { parseGitHubCloneTarget } from '../../server/projectsFs';

const execFileAsync = promisify(execFile);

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

/** Uploads an exported project handover bundle to `POST <serverUrl>/api/projects/import`. */
export async function uploadHandoverBundle(
  serverUrl: string,
  bundle: ProjectHandoverBundle,
  fetchFn: HandoverFetchFn,
): Promise<{ ok: true; project: { id: string; name: string }; url: string } | { ok: false; error: string }> {
  try {
    const res = await fetchFn(`${serverUrl}/api/projects/import`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Action': '1',
      },
      body: JSON.stringify({ bundle }),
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
}): Promise<{ ok: true; project: { id: string; name: string }; url: string } | { ok: false; error: string }> {
  await opts.stopLocalEngine();
  try {
    const bundle = await exportProjectHandover(opts.entry, opts.projectHomeDir, {
      includeEnvFiles: opts.includeEnvFiles,
    });
    const uploaded = await uploadHandoverBundle(opts.serverUrl, bundle, opts.fetchFn);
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
