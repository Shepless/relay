import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isValidUploadId, uploadsRootFor } from './uploadNames';
import { MAX_CONCURRENT_CHUNK_STREAMS, UPLOAD_META_FILE, type StagedUploadMeta, type UploadManagerHost, type UploadOpResult } from './uploadTypes';

export async function writeChunk(
  manager: UploadManagerHost,
  uploadId: string,
  projectId: string,
  index: number,
  req: http.IncomingMessage,
): Promise<UploadOpResult<{ uploadId: string; index: number; bytesWritten: number }>> {
  if (!isValidUploadId(uploadId)) {
    return { ok: false, status: 400, error: 'Invalid uploadId.' };
  }
  const cleanProject = projectId.trim();
  if (!cleanProject || !manager.opts.resolveProjectHome(cleanProject)) {
    return { ok: false, status: 404, error: 'Project not found.' };
  }
  const session = manager.active.get(uploadId);
  if (!session || session.projectId !== cleanProject) {
    return { ok: false, status: 404, error: 'Upload session not found.' };
  }
  if (session.state !== 'staging') {
    return { ok: false, status: 409, error: 'Upload session is no longer accepting chunks.' };
  }
  if (!Number.isInteger(index) || index < 0 || index >= session.totalChunks) {
    return { ok: false, status: 400, error: 'Invalid chunk index.' };
  }
  if (session.activeChunks.has(index)) {
    return { ok: false, status: 409, error: 'That chunk is already being uploaded.' };
  }
  if (manager.activeChunkStreams >= MAX_CONCURRENT_CHUNK_STREAMS) {
    return { ok: false, status: 429, error: 'Server is busy receiving uploads. Retrying shortly.', retryAfter: 2 };
  }

  const expectedBytes = index === session.totalChunks - 1 ? session.expectedSize - index * session.chunkSize : session.chunkSize;
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim()) {
    const declared = Number(contentLengthHeader);
    if (!Number.isFinite(declared) || declared < 0 || declared > expectedBytes) {
      return { ok: false, status: 413, error: 'Chunk size exceeds expected chunk bounds.' };
    }
    if (declared !== expectedBytes) {
      return { ok: false, status: 400, error: `Chunk length mismatch (expected ${expectedBytes} bytes, got ${declared}).` };
    }
  }

  // Mark chunk dirty before writing so a failed/truncated retry can never leave a stale received mark
  session.receivedChunks.delete(index);
  const ac = new AbortController();
  session.activeChunks.set(index, ac);
  manager.activeChunkStreams += 1;

  let handle: fs.promises.FileHandle | undefined;
  let position = index * session.chunkSize;
  let written = 0;

  try {
    handle = await fs.promises.open(session.partPath, 'r+');
    let oversized = false;
    for await (const rawChunk of req) {
      if (ac.signal.aborted || session.state !== 'staging') {
        return { ok: false, status: 409, error: 'Upload cancelled.' };
      }
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      if (written + buf.length > expectedBytes) {
        oversized = true;
        req.pause();
        break;
      }
      if (buf.length > 0) {
        let off = 0;
        while (off < buf.length) {
          const res = await handle.write(buf, off, buf.length - off, position);
          off += res.bytesWritten;
          position += res.bytesWritten;
          written += res.bytesWritten;
        }
      }
    }
    if (oversized) {
      return { ok: false, status: 413, error: 'Chunk exceeded expected byte length.' };
    }
    if (ac.signal.aborted || session.state !== 'staging') {
      return { ok: false, status: 409, error: 'Upload cancelled.' };
    }
    if (written !== expectedBytes) {
      return { ok: false, status: 400, error: `Truncated chunk (expected ${expectedBytes} bytes, received ${written}).` };
    }
    await handle.sync().catch(() => undefined);
    session.receivedChunks.add(index);
    return { ok: true, status: 200, value: { uploadId, index, bytesWritten: written } };
  } catch (error) {
    if (ac.signal.aborted || session.state !== 'staging') {
      return { ok: false, status: 409, error: 'Upload cancelled.' };
    }
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Failed to write upload chunk.' };
  } finally {
    await handle?.close().catch(() => undefined);
    session.activeChunks.delete(index);
    manager.activeChunkStreams = Math.max(0, manager.activeChunkStreams - 1);
    if ((session.state as string) === 'aborted' && session.activeChunks.size === 0) {
      fs.rmSync(session.partPath, { force: true });
    }
  }
}

export async function complete(manager: UploadManagerHost, uploadId: string, projectId: string): Promise<UploadOpResult<StagedUploadMeta>> {
  if (!isValidUploadId(uploadId)) {
    return { ok: false, status: 400, error: 'Invalid uploadId.' };
  }
  const cleanProject = projectId.trim();
  if (!cleanProject || !manager.opts.resolveProjectHome(cleanProject)) {
    return { ok: false, status: 404, error: 'Project not found.' };
  }
  const session = manager.active.get(uploadId);
  if (!session || session.projectId !== cleanProject) {
    return { ok: false, status: 404, error: 'Upload session not found.' };
  }
  if (session.state !== 'staging') {
    return { ok: false, status: 409, error: 'Upload is already completing or cancelled.' };
  }
  if (session.activeChunks.size > 0) {
    return { ok: false, status: 409, error: 'Chunks are still being written.' };
  }
  if (session.receivedChunks.size !== session.totalChunks) {
    return { ok: false, status: 400, error: `Missing chunks (${session.receivedChunks.size}/${session.totalChunks} received).` };
  }

  // Flip synchronously before any async I/O so concurrent PUT /chunk or DELETE cannot race
  session.state = 'completing';

  try {
    const st = fs.lstatSync(session.partPath);
    if (!st.isFile() || st.size !== session.expectedSize) {
      session.state = 'aborted';
      fs.rmSync(session.partPath, { force: true });
      return { ok: false, status: 400, error: `Uploaded size mismatch (expected ${session.expectedSize} bytes, got ${st.size}).` };
    }

    const hash = crypto.createHash('sha256');
    if (session.expectedSize > 0) {
      await pipeline(fs.createReadStream(session.partPath), hash);
    }
    const sha256 = hash.digest('hex');

    const uploadsRoot = uploadsRootFor(session.projectHome);
    const destDir = path.join(uploadsRoot, uploadId);
    const destPath = path.resolve(destDir, session.safeName);
    if (!destPath.startsWith(`${path.resolve(uploadsRoot)}${path.sep}`)) {
      throw new Error('Resolved upload path escaped uploads root.');
    }

    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(destDir, 0o700);
    fs.renameSync(session.partPath, destPath);
    fs.chmodSync(destPath, 0o600);

    const meta: StagedUploadMeta = {
      uploadId,
      name: session.safeName,
      path: destPath,
      size: session.expectedSize,
      sha256,
      mimeType: session.mimeType,
      createdAt: Date.now(),
    };
    const metaPath = path.join(destDir, UPLOAD_META_FILE);
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    manager.opts.log?.('info', 'upload.complete', { uploadId, projectId: cleanProject, size: meta.size });
    return { ok: true, status: 200, value: meta };
  } catch (error) {
    fs.rmSync(session.partPath, { force: true });
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Failed to finalize upload.' };
  } finally {
    manager.active.delete(uploadId);
  }
}
