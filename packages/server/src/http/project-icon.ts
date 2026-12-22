// Serves a project's stored icon: to a signed-in browser at `/api/projects/:id/icon`, and, for a PNG only, publicly at
// a path naming its current version, which a push notification's picture is fetched from without sign-in.
import type { GlobalStore } from '@relay-v3/storage';
import { readFile } from 'node:fs/promises';
import { projectIconFile } from '../control/project-icon';
import { HttpError, type RouteContext, type RouteHandlers } from './router';

const PUBLIC_PATH = /^\/icons\/project\/([A-Za-z0-9-]+)-([0-9a-f]{16})\.png$/;
const IMMUTABLE = 'max-age=31536000, immutable';

type Projects = Pick<GlobalStore['projects'], 'get'>;

/** The public path of a PNG icon; null for any other, which a notification shows the monogram for. */
export const publicProjectIconPath = (projectId: string, icon: { readonly version: string; readonly mime: string } | null): string | null =>
  icon?.mime === 'image/png' ? `/icons/project/${projectId}-${icon.version}.png` : null;

/** The project a public icon path names, only while that is its current PNG icon; null otherwise. */
export function publicProjectIcon(projects: Projects, path: string): string | null {
  const [, projectId = ''] = PUBLIC_PATH.exec(path) ?? [];
  const icon = projects.get(projectId)?.icon ?? null;
  return publicProjectIconPath(projectId, icon) === path ? projectId : null;
}

async function send({ req, res }: RouteContext, file: string, mime: string, cacheControl: string): Promise<void> {
  const bytes = await readFile(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Not found');
    throw error;
  });
  res.writeHead(200, {
    'content-type': mime,
    'content-length': String(bytes.length),
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
    // an SVG opened by itself is a document: it may run nothing and load nothing
    ...(mime === 'image/svg+xml' && { 'content-security-policy': "default-src 'none'; sandbox" }),
  });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

export function projectIconRoutes(projects: Projects, home: string): RouteHandlers {
  return {
    '/api/projects/:id/icon': async (context) => {
      const icon = projects.get(context.id)?.icon;
      if (!icon) throw new HttpError(404, 'Not found');
      await send(context, projectIconFile(home, context.id), icon.mime, context.query.get('v') === icon.version ? `private, ${IMMUTABLE}` : 'no-cache');
    },
    '/icons/project/:id': async (context) => {
      const path = (context.req.url ?? '').split('?', 1)[0] ?? '';
      const projectId = publicProjectIcon(projects, path);
      if (projectId === null) throw new HttpError(404, 'Not found');
      await send(context, projectIconFile(home, projectId), 'image/png', `public, ${IMMUTABLE}`);
    },
  };
}
