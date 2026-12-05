import * as http from 'node:http';
import type { ApiRoutesContext } from './apiRoutes';
import { readJsonBody, writeJson } from './httpAssets';
import type { PushSubscriptionRecord } from './webPush';

/** Handles the `/api/uploads/*` and `/api/push/*` routes. Returns `true` if handled. */
export async function handleUploadPushRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: ApiRoutesContext,
): Promise<boolean> {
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
