import * as http from 'node:http';
import * as path from 'node:path';
import type { ProjectEntry } from '../app/projectList';
import { handleProjectRoutes } from './apiProjectRoutes';
import { handleUploadPushRoutes } from './apiUploadPushRoutes';
import { readJsonBody, writeJson } from './httpAssets';
import { readTailLines } from './projectsFs';
import type { UploadManager } from './uploads';
import type { WebPushManager } from './webPush';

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

  if (await handleProjectRoutes(req, res, url, ctx)) {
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

  return handleUploadPushRoutes(req, res, url, ctx);
}
