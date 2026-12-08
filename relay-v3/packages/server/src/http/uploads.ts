// Chunked uploads: a file arrives in pieces (`PUT /api/uploads/:id/chunk`) into its own folder under the server's
// home, kept per project (`uploads/<projectId>/<uuid>/`), so a restart or a dropped connection loses nothing already
// received and one project's uploads are listed without looking at any other's; `complete` moves it into the project,
// with what a runner cannot see in a video or audio file put beside it (`media.ts`).
import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isTransferId, listOrNone, reapAbandoned, receiveChunk, Serial } from './chunks';
import { projectDataDir, uploadsDir } from './layout';
import { extractMediaSidecar } from './media';
import { HttpError, json, type RouteHandlers } from './router';

interface Meta {
  readonly name: string;
  readonly bytes: number;
}

/** Where one upload's pieces gather. Its id names its project too (`<projectId>.<uuid>`), so it is found without a search. */
interface Upload {
  readonly uploadId: string;
  readonly projectId: string;
  readonly dir: string;
}

export function uploadRoutes(home: string, hasProject: (projectId: string) => boolean): RouteHandlers {
  const projectUploads = (projectId: string): string => join(uploadsDir(home), projectId);
  const serial = new Serial();
  const locate = (uploadId: string): Upload => {
    const dot = uploadId.lastIndexOf('.');
    const projectId = uploadId.slice(0, dot);
    const uuid = uploadId.slice(dot + 1);
    if (dot < 1 || !isTransferId(uuid) || !hasProject(projectId)) throw new HttpError(404, `No upload ${uploadId}`);
    return { uploadId, projectId, dir: join(projectUploads(projectId), uuid) };
  };
  const open = async ({ uploadId, dir }: Upload): Promise<{ meta: Meta; data: string; received: number }> => {
    let meta: Meta;
    try {
      meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as Meta;
    } catch {
      throw new HttpError(404, `No upload ${uploadId}`);
    }
    const data = join(dir, 'data');
    return { meta, data, received: (await stat(data)).size };
  };
  /** The project's pending uploads, once those abandoned for a day are gone. */
  const pending = async (projectId: string) => {
    await reapAbandoned(projectUploads(projectId), ['data']);
    const uploads = [];
    for (const uuid of (await listOrNone(projectUploads(projectId))).filter(isTransferId)) {
      const upload = { uploadId: `${projectId}.${uuid}`, projectId, dir: join(projectUploads(projectId), uuid) };
      const found = await open(upload).catch(() => null);
      if (found) uploads.push({ uploadId: upload.uploadId, received: found.received, bytes: found.meta.bytes });
    }
    return uploads;
  };

  return {
    '/api/uploads': async ({ projectId }) => {
      if (!hasProject(projectId)) throw new HttpError(404, `No project ${projectId}`);
      return { uploads: await pending(projectId) };
    },
    '/api/uploads/init': async ({ projectId, name, bytes }) => {
      if (!hasProject(projectId)) throw new HttpError(404, `No project ${projectId}`);
      await reapAbandoned(projectUploads(projectId), ['data']);
      const { uploadId, dir } = locate(`${projectId}.${randomUUID()}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'data'), '');
      await writeFile(join(dir, 'meta.json'), JSON.stringify({ name: safeName(name), bytes } satisfies Meta));
      return { uploadId, received: 0, bytes };
    },
    '/api/uploads/:id/chunk': async ({ req, res, id }) => {
      const upload = locate(id);
      const { meta, data } = await open(upload);
      const received = await receiveChunk(serial, id, req, data, meta.bytes, { before: async () => void (await open(upload)) });
      json(res, 200, { uploadId: id, received, bytes: meta.bytes });
    },
    '/api/uploads/:id/complete': async (_body, { id }) => {
      const upload = locate(id);
      return serial.run(id, async () => {
        const { meta, data, received } = await open(upload);
        if (received !== meta.bytes) throw new HttpError(409, `${received} of ${meta.bytes} bytes have arrived`);
        const target = join(projectDataDir(home, upload.projectId), 'uploads');
        await mkdir(target, { recursive: true });
        const path = await place(data, target, meta.name, id);
        await rm(upload.dir, { recursive: true, force: true });
        await extractMediaSidecar(path); // a video's frames or an audio's transcript, ready before the file is attached
        return { uploadId: id, path };
      });
    },
    '/api/uploads/:id': async (_body, { id }) => {
      const upload = locate(id);
      return serial.run(id, async () => {
        await open(upload);
        await rm(upload.dir, { recursive: true, force: true });
        return { ok: true };
      });
    },
  };
}

/**
 * Links the received file into `target` under its own name, or, when that name is taken, under the name prefixed with
 * its upload id. A link never replaces a file, so two completions can never overwrite each other or an existing file.
 */
async function place(data: string, target: string, name: string, uploadId: string): Promise<string> {
  for (const candidate of [name, `${uploadId.slice(-12)}-${name}`]) {
    const path = join(target, candidate);
    try {
      await link(data, path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new HttpError(409, `${name} already exists in the project`);
}

/** The file's own name, with no folder part, so it lands where the server puts it. */
function safeName(name: string): string {
  const base = basename(name.replaceAll('\\', '/'));
  if (base === '' || base === '.' || base === '..' || base.includes('\0')) throw new HttpError(400, `${name} is not a file name`);
  return base;
}
