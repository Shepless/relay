import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectEntry } from '../app/projectList';
import { readJsonBody, writeJson } from './httpAssets';
import {
  appendHandoverChunk,
  exportProjectHandover,
  importProjectHandover,
  isValidHandoverUploadId,
  MAX_HANDOVER_CHUNK_BYTES,
  stagedHandoverPath,
  type ProjectHandoverBundle,
} from './handover';
import { browseProjectsDir, createJailedFolder, parseGitHubCloneTarget, readTailLines } from './projectsFs';
import type { UploadManager } from './uploads';
import type { PushSubscriptionRecord, WebPushManager } from './webPush';

const execFileAsync = promisify(execFile);

interface HandoverImportJob {
  id: string;
  state: 'running' | 'done' | 'error';
  stage: string;
  label: string;
  percent: number;
  createdAt: number;
  project?: ProjectEntry;
  url?: string;
  error?: string;
}

const handoverJobs = new Map<string, HandoverImportJob>();
function pruneHandoverJobs(): void {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, job] of handoverJobs) {
    if (job.state !== 'running' && job.createdAt < cutoff) {
      handoverJobs.delete(id);
    }
  }
}

export interface ApiRoutesContext {
  homeDir: string;
  projectsRoot(): string;
  listProjects(): ProjectEntry[];
  projectHome(id: string): string;
  projectIdFor(dir: string): string;
  health(): Record<string, unknown>;
  serverStatus(): Promise<Record<string, unknown>>;
  serverOps(forceCli?: boolean): Promise<Record<string, unknown>>;
  triggerUpdaterApply(): Promise<{ ok: boolean; status: number; message: string; rolledBack?: boolean }>;
  triggerUpdaterRestart(): Promise<{ ok: boolean; status: number; message: string }>;
  triggerUpdaterBackup(): Promise<{ ok: boolean; status: number; message: string }>;
  pruneDockerBuildCache(): Promise<{ ok: boolean; reclaimed?: string; message: string }>;
  stopProjectEngine(id: string): Promise<boolean>;
  restartProjectEngine(id: string): Promise<{ ok: boolean; message: string }>;
  previewStatus(): { previewHost: string | null; activeProjectId: string | null; projects: { id: string; name: string; url: string }[] };
  selectActivePreview(id: string): { ok: boolean; activeProjectId: string | null; message: string };
  isUpdateInProgress(): boolean;
  setUpdateInProgress(busy: boolean): void;
  addProjectFolder(folder: string): { ok: true; entry: ProjectEntry } | { ok: false; problem: string };
  listProjectStoreBackups(id: string): { id: string; fromVersion: number; toVersion: number; at: number }[];
  restoreProjectStoreBackup(id: string, backupId: string): Promise<{ ok: boolean; message: string }>;
  getServerLogs(limit: number): string[];
  uploads: UploadManager;
  webPush: WebPushManager;
  log(level: 'info' | 'warn', message: string, facts?: Record<string, unknown>): void;
}

/** Handles all `/api/*` JSON routes (except `/api/file/*` & `/api/page/*`). Returns `true` if handled. */
export async function handleApiRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: ApiRoutesContext,
): Promise<boolean> {
  if (url.pathname === '/api/health') {
    const snapshot = ctx.health();
    writeJson(res, snapshot.ok ? 200 : 503, snapshot);
    return true;
  }

  if (url.pathname === '/api/server/status' && req.method === 'GET') {
    writeJson(res, 200, await ctx.serverStatus());
    return true;
  }

  if (url.pathname === '/api/server/ops' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    writeJson(res, 200, await ctx.serverOps(force));
    return true;
  }

  if (url.pathname === '/api/server/backup' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, message: 'Missing X-Relay-Action header.' });
      return true;
    }
    const result = await ctx.triggerUpdaterBackup();
    writeJson(res, result.status, result);
    return true;
  }

  if (url.pathname === '/api/server/docker-prune' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, message: 'Missing X-Relay-Action header.' });
      return true;
    }
    const result = await ctx.pruneDockerBuildCache();
    writeJson(res, result.ok ? 200 : 500, result);
    return true;
  }

  if (url.pathname === '/api/projects/restart-engine' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, message: 'Missing X-Relay-Action header.' });
      return true;
    }
    const body = await readJsonBody(req);
    const pid = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
    if (!pid) {
      writeJson(res, 400, { ok: false, message: 'Missing projectId.' });
      return true;
    }
    const result = await ctx.restartProjectEngine(pid);
    writeJson(res, result.ok ? 200 : 400, result);
    return true;
  }

  if (url.pathname === '/api/preview/status' && req.method === 'GET') {
    writeJson(res, 200, { ok: true, ...ctx.previewStatus() });
    return true;
  }

  if (url.pathname === '/api/preview/select' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, message: 'Missing X-Relay-Action header.' });
      return true;
    }
    const body = await readJsonBody(req);
    const pid = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
    if (!pid) {
      writeJson(res, 400, { ok: false, message: 'Missing projectId.' });
      return true;
    }
    const result = ctx.selectActivePreview(pid);
    writeJson(res, result.ok ? 200 : 400, result);
    return true;
  }

  if (url.pathname === '/api/logs' && req.method === 'GET') {
    const source = url.searchParams.get('source') === 'project' ? 'project' : 'server';
    const requestedLines = Number(url.searchParams.get('lines') ?? '200');
    const limit = Number.isFinite(requestedLines) ? Math.max(10, Math.min(500, Math.floor(requestedLines))) : 200;
    if (source === 'server') {
      writeJson(res, 200, { ok: true, source: 'server', lines: ctx.getServerLogs(limit) });
      return true;
    }
    const pid = (url.searchParams.get('projectId') ?? '').trim();
    const listed = ctx.listProjects();
    const target = pid ? listed.find((p) => p.id === pid) : listed[0];
    const logFile = target
      ? path.join(ctx.projectHome(target.id), 'relay.log')
      : path.join(ctx.homeDir, 'global', 'relay.log');
    const lines = readTailLines(logFile, limit);
    writeJson(res, 200, { ok: true, source: 'project', projectId: target?.id ?? null, projectName: target?.name ?? 'global', lines });
    return true;
  }

  if (url.pathname === '/api/projects/export' && req.method === 'GET') {
    const pid = (url.searchParams.get('projectId') ?? '').trim();
    const entry = ctx.listProjects().find((p) => p.id === pid);
    if (!entry) {
      writeJson(res, 404, { ok: false, error: 'Project not found.' });
      return true;
    }
    const bundle = await exportProjectHandover(entry, ctx.projectHome(entry.id));
    writeJson(res, 200, { ok: true, bundle });
    return true;
  }

  if (url.pathname === '/api/projects/import-chunk' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const uploadId = (url.searchParams.get('uploadId') ?? '').trim();
    const index = Number.parseInt(url.searchParams.get('index') ?? '', 10);
    if (!isValidHandoverUploadId(uploadId) || !Number.isInteger(index) || index < 0 || index > 2048) {
      writeJson(res, 400, { ok: false, error: 'Invalid uploadId or chunk index.' });
      return true;
    }
    const raw = await new Promise<Buffer | null>((resolve) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_HANDOVER_CHUNK_BYTES) {
          tooLarge = true;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(tooLarge ? null : Buffer.concat(chunks)));
      req.on('error', () => resolve(null));
    });
    if (!raw || raw.length === 0) {
      writeJson(res, 413, { ok: false, error: 'Empty or oversized handover chunk (max 24 MiB per chunk).' });
      return true;
    }
    const staged = appendHandoverChunk(ctx.homeDir, uploadId, index, raw);
    if (!staged.ok) {
      writeJson(res, 400, { ok: false, error: staged.error });
      return true;
    }
    writeJson(res, 200, { ok: true, uploadId, index, totalBytes: staged.totalBytes });
    return true;
  }

  if (url.pathname === '/api/projects/import-status' && req.method === 'GET') {
    const jobId = (url.searchParams.get('jobId') ?? '').trim();
    const job = jobId ? handoverJobs.get(jobId) : undefined;
    if (!job) {
      writeJson(res, 404, { ok: false, error: 'Import job not found.' });
      return true;
    }
    writeJson(res, 200, { ok: true, job });
    return true;
  }

  if (url.pathname === '/api/projects/import' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const body = await readJsonBody(req, 64 * 1024 * 1024);
    const bundle = body?.bundle as ProjectHandoverBundle | undefined;
    if (!bundle || bundle.version !== 1 || !bundle.project) {
      writeJson(res, 400, { ok: false, error: 'Invalid project handover bundle.' });
      return true;
    }
    const rawUploadId = typeof body?.dbUploadId === 'string' ? body.dbUploadId.trim() : '';
    if (rawUploadId && !isValidHandoverUploadId(rawUploadId)) {
      writeJson(res, 400, { ok: false, error: 'Invalid dbUploadId.' });
      return true;
    }
    const stagedDbGzPath = rawUploadId ? stagedHandoverPath(ctx.homeDir, rawUploadId) : undefined;
    const archiveFormat = body?.archiveFormat === 'project-tar-gz' ? 'project-tar-gz' : 'db-gz';
    const folderName = typeof body?.folderName === 'string' ? body.folderName : undefined;

    const runImport = async (
      onProgress?: (stage: string, label: string, percent: number) => void,
    ): Promise<{ ok: true; project: ProjectEntry; url: string } | { ok: false; error: string }> => {
      let stoppedExistingId: string | null = null;
      const imported = await importProjectHandover({
        bundle,
        projectsRoot: ctx.projectsRoot(),
        targetRelayHome: ctx.homeDir,
        stagedDbGzPath,
        archiveFormat,
        folderName,
        resolveProjectHome: (dir) => ctx.projectHome(ctx.projectIdFor(dir)),
        onProgress,
        beforeWriteDb: async (dir) => {
          const pid = ctx.projectIdFor(dir);
          if (await ctx.stopProjectEngine(pid)) {
            stoppedExistingId = pid;
          }
        },
      });
      if (!imported.ok) {
        if (stoppedExistingId) {
          await ctx.restartProjectEngine(stoppedExistingId).catch(() => undefined);
        }
        return { ok: false, error: imported.error };
      }
      onProgress?.('starting', 'Starting project engine on server…', 94);
      const added = ctx.addProjectFolder(imported.targetDir);
      if (!added.ok) {
        if (stoppedExistingId) {
          await ctx.restartProjectEngine(stoppedExistingId).catch(() => undefined);
        }
        return { ok: false, error: added.problem };
      }
      if (stoppedExistingId) {
        await ctx.restartProjectEngine(added.entry.id).catch(() => undefined);
      }
      return { ok: true, project: added.entry, url: `/p/${encodeURIComponent(added.entry.id)}` };
    };

    if (body?.async === true) {
      pruneHandoverJobs();
      const jobId = crypto.randomBytes(16).toString('hex');
      const job: HandoverImportJob = {
        id: jobId,
        state: 'running',
        stage: 'queued',
        label: 'Starting import on server…',
        percent: 5,
        createdAt: Date.now(),
      };
      handoverJobs.set(jobId, job);
      void runImport((stage, label, percent) => {
        job.stage = stage;
        job.label = label;
        job.percent = percent;
      })
        .then((result) => {
          if (result.ok) {
            job.state = 'done';
            job.stage = 'done';
            job.label = 'Project is live on server.';
            job.percent = 100;
            job.project = result.project;
            job.url = result.url;
          } else {
            job.state = 'error';
            job.stage = 'error';
            job.label = result.error;
            job.error = result.error;
          }
        })
        .catch((err: unknown) => {
          job.state = 'error';
          job.stage = 'error';
          job.error = err instanceof Error ? err.message : String(err);
          job.label = job.error;
        });
      writeJson(res, 202, { ok: true, jobId });
      return true;
    }

    const result = await runImport();
    if (!result.ok) {
      writeJson(res, 400, { ok: false, error: result.error });
      return true;
    }
    writeJson(res, 200, { ok: true, project: result.project, url: result.url });
    return true;
  }

  if (url.pathname === '/api/projects/backups' && req.method === 'GET') {
    const pid = (url.searchParams.get('projectId') ?? '').trim();
    if (!pid) {
      writeJson(res, 400, { ok: false, error: 'Missing projectId.' });
      return true;
    }
    writeJson(res, 200, { ok: true, backups: ctx.listProjectStoreBackups(pid) });
    return true;
  }

  if (url.pathname === '/api/projects/restore-backup' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const body = await readJsonBody(req);
    const pid = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
    const backupId = typeof body?.backupId === 'string' ? body.backupId.trim() : '';
    if (!pid || !backupId) {
      writeJson(res, 400, { ok: false, error: 'Missing projectId or backupId.' });
      return true;
    }
    const restored = await ctx.restoreProjectStoreBackup(pid, backupId);
    writeJson(res, restored.ok ? 200 : 400, restored);
    return true;
  }

  if (url.pathname === '/api/projects/browse' && req.method === 'GET') {
    const rel = url.searchParams.get('path') ?? '';
    const addedRoots = new Set(ctx.listProjects().map((p) => p.root));
    const browsed = browseProjectsDir(ctx.projectsRoot(), rel, addedRoots);
    if (!browsed.ok) {
      writeJson(res, 400, { ok: false, error: browsed.error });
      return true;
    }
    writeJson(res, 200, { ok: true, ...browsed.result });
    return true;
  }

  if (url.pathname === '/api/projects/mkdir' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const body = await readJsonBody(req);
    const parentRel = typeof body?.parentRel === 'string' ? body.parentRel : '';
    const name = typeof body?.name === 'string' ? body.name : '';
    const created = createJailedFolder(ctx.projectsRoot(), parentRel, name);
    if (!created.ok) {
      writeJson(res, 400, { ok: false, error: created.error });
      return true;
    }
    writeJson(res, 200, { ok: true, fullPath: created.fullPath, relPath: created.relPath });
    return true;
  }

  if (url.pathname === '/api/projects/clone' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const body = await readJsonBody(req);
    const repoInput = typeof body?.url === 'string' ? body.url : '';
    const folderName = typeof body?.folderName === 'string' ? body.folderName : '';
    const parsedTarget = parseGitHubCloneTarget(repoInput, folderName);
    if (!parsedTarget.ok) {
      writeJson(res, 400, { ok: false, error: parsedTarget.error });
      return true;
    }
    const rootDir = ctx.projectsRoot();
    const targetDir = path.join(rootDir, parsedTarget.folderName);
    if (fs.existsSync(targetDir)) {
      writeJson(res, 409, {
        ok: false,
        error: `Folder "${parsedTarget.folderName}" already exists in Development. Pick another name or add it from Browse.`,
      });
      return true;
    }
    ctx.log('info', 'cloning GitHub repository', { url: parsedTarget.cloneUrl, target: targetDir });
    try {
      await execFileAsync('git', ['clone', '--', parsedTarget.cloneUrl, targetDir], {
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch (err) {
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      const stderr = typeof (err as { stderr?: unknown })?.stderr === 'string' ? (err as { stderr: string }).stderr.trim() : '';
      const msg = stderr || (err instanceof Error ? err.message : 'git clone failed.');
      ctx.log('warn', 'git clone failed', { url: parsedTarget.cloneUrl, message: msg.slice(0, 300) });
      writeJson(res, 500, { ok: false, error: msg.slice(0, 400) });
      return true;
    }
    const added = ctx.addProjectFolder(targetDir);
    if (!added.ok) {
      writeJson(res, 400, { ok: false, error: added.problem });
      return true;
    }
    writeJson(res, 200, { ok: true, project: added.entry, url: `/p/${encodeURIComponent(added.entry.id)}` });
    return true;
  }

  if ((url.pathname === '/api/server/update' || url.pathname === '/api/server/restart') && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, message: 'Missing X-Relay-Action header.' });
      return true;
    }
    if (ctx.isUpdateInProgress()) {
      writeJson(res, 409, { ok: false, message: 'An update or restart is already in progress.' });
      return true;
    }
    ctx.setUpdateInProgress(true);
    try {
      const result = url.pathname === '/api/server/restart' ? await ctx.triggerUpdaterRestart() : await ctx.triggerUpdaterApply();
      writeJson(res, result.status, result);
    } finally {
      ctx.setUpdateInProgress(false);
    }
    return true;
  }

  if (url.pathname === '/api/uploads/init' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const body = await readJsonBody(req);
    if (!body) {
      writeJson(res, 400, { ok: false, error: 'Invalid JSON body.' });
      return true;
    }
    const result = ctx.uploads.init({
      projectId: typeof body.projectId === 'string' ? body.projectId : '',
      name: typeof body.name === 'string' ? body.name : '',
      size: typeof body.size === 'number' ? body.size : -1,
      mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
    });
    if (!result.ok) {
      if (result.retryAfter) {
        res.setHeader('Retry-After', String(result.retryAfter));
      }
      writeJson(res, result.status, { ok: false, error: result.error });
      return true;
    }
    writeJson(res, result.status ?? 201, { ok: true, ...result.value });
    return true;
  }

  const uploadChunkMatch = /^\/api\/uploads\/([^/]+)\/chunk$/.exec(url.pathname);
  if (uploadChunkMatch && req.method === 'PUT') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const uploadId = decodeURIComponent(uploadChunkMatch[1]);
    const projectId = (url.searchParams.get('projectId') ?? '').trim();
    const index = Number.parseInt(url.searchParams.get('index') ?? '', 10);
    const result = await ctx.uploads.writeChunk(uploadId, projectId, index, req);
    if (!result.ok) {
      if (result.retryAfter) {
        res.setHeader('Retry-After', String(result.retryAfter));
      }
      if (result.status === 413) {
        res.setHeader('Connection', 'close');
      }
      writeJson(res, result.status, { ok: false, error: result.error });
      return true;
    }
    writeJson(res, 200, { ok: true, ...result.value });
    return true;
  }

  const uploadCompleteMatch = /^\/api\/uploads\/([^/]+)\/complete$/.exec(url.pathname);
  if (uploadCompleteMatch && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const uploadId = decodeURIComponent(uploadCompleteMatch[1]);
    const projectId = (url.searchParams.get('projectId') ?? '').trim();
    const result = await ctx.uploads.complete(uploadId, projectId);
    if (!result.ok) {
      writeJson(res, result.status, { ok: false, error: result.error });
      return true;
    }
    writeJson(res, 200, { ok: true, file: result.value });
    return true;
  }

  const uploadDeleteMatch = /^\/api\/uploads\/([^/]+)$/.exec(url.pathname);
  if (uploadDeleteMatch && req.method === 'DELETE') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, error: 'Missing X-Relay-Action header.' });
      return true;
    }
    const uploadId = decodeURIComponent(uploadDeleteMatch[1]);
    const projectId = (url.searchParams.get('projectId') ?? '').trim();
    const result = ctx.uploads.remove(uploadId, projectId);
    if (!result.ok) {
      writeJson(res, result.status, { ok: false, error: result.error });
      return true;
    }
    writeJson(res, 200, { ok: true, ...result.value });
    return true;
  }

  if (url.pathname === '/api/uploads' && req.method === 'GET') {
    const projectId = (url.searchParams.get('projectId') ?? '').trim();
    const result = ctx.uploads.list(projectId);
    if (!result.ok) {
      writeJson(res, result.status, { ok: false, error: result.error });
      return true;
    }
    writeJson(res, 200, { ok: true, ...result.value });
    return true;
  }

  if (url.pathname === '/api/push/key' && req.method === 'GET') {
    writeJson(res, 200, { ok: true, publicKey: ctx.webPush.publicKey });
    return true;
  }

  if ((url.pathname === '/api/push/subscribe' || url.pathname === '/api/push/unsubscribe') && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, message: 'Missing X-Relay-Action header.' });
      return true;
    }
    const body = await readJsonBody(req);
    if (!body) {
      writeJson(res, 400, { ok: false, message: 'Invalid JSON body.' });
      return true;
    }
    if (url.pathname === '/api/push/subscribe') {
      const result = ctx.webPush.subscribe(body as unknown as PushSubscriptionRecord);
      writeJson(res, result.ok ? 200 : 400, result);
    } else {
      const removed = typeof body.endpoint === 'string' ? ctx.webPush.unsubscribe(body.endpoint) : false;
      writeJson(res, 200, { ok: true, removed });
    }
    return true;
  }

  if (url.pathname === '/api/push/test' && req.method === 'POST') {
    if (req.headers['x-relay-action'] !== '1') {
      writeJson(res, 403, { ok: false, message: 'Missing X-Relay-Action header.' });
      return true;
    }
    const subs = ctx.webPush.list();
    if (subs.length === 0) {
      writeJson(res, 200, {
        ok: false,
        sent: 0,
        removed: 0,
        failed: 0,
        message: 'No devices are subscribed to push notifications yet.',
      });
      return true;
    }
    const result = await ctx.webPush.sendAll({
      title: 'Relay · Test notification',
      body: 'Push notifications are working on this device.',
      url: '/settings/notifications',
      tag: 'relay:test',
    });
    if (result.sent > 0) {
      writeJson(res, 200, {
        ok: true,
        ...result,
        message: result.sent === 1 ? 'Sent test notification to 1 device.' : `Sent test notification to ${result.sent} devices.`,
      });
    } else {
      writeJson(res, 200, {
        ok: false,
        ...result,
        message:
          result.removed > 0 && result.failed === 0
            ? 'Saved push subscriptions expired and were removed. Re-enable push notifications on this device and try again.'
            : 'Could not deliver the test notification to subscribed devices.',
      });
    }
    return true;
  }

  return false;
}
