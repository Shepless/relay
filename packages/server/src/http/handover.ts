// Project handover: a hibernated project's whole state (`project.db`, `blobs/`, `records/`, `uploads/`) leaves as one gzipped
// tar with a `handover.json` naming it, and arrives in chunks on another host, where it is checked, unpacked and
// registered. The system `tar` does the packing, as it did in v2; an import's progress lives on disk, not in memory.
import { openDatabase } from '@relay-v3/storage';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isTransferId, listOrNone, reapAbandoned, receiveChunk, Serial } from './chunks';
import { importsDir, projectDataDir } from './layout';
import { HttpError, json, type RouteHandlers } from './router';

const run = promisify(execFile);

const DATABASE = 'project.db';
/** The folders a bundle may hold besides the database; anything under them is project state. */
const FOLDERS = ['blobs', 'records', 'uploads'];
const MANIFEST = 'handover.json';
/** What an import folder holds: its progress, and the bundle while it arrives. */
const STATE = 'state.json';
const BUNDLE = 'bundle.tgz';

interface Manifest {
  readonly name: string;
  /** The project's repository folder, which the importing host must have. */
  readonly path: string;
}

type ImportState = { state: 'receiving' | 'importing' | 'done' | 'failed'; bytes: number; projectId?: string; error: string | null };

interface HandoverOptions {
  readonly home: string;
  readonly project: (projectId: string) => Manifest | null;
  /** A project is exported only while its engine is not running. */
  readonly isCold: (projectId: string) => boolean;
  /** Registers the repository folder as a project and answers its new id (the control plane's `global.projects.add`). */
  readonly register: (path: string) => Promise<string>;
  /** Removes a project registered for an import that could not finish. */
  readonly unregister: (projectId: string) => void;
}

const readState = async (dir: string): Promise<ImportState> => JSON.parse(await readFile(join(dir, STATE), 'utf8')) as ImportState;

/** Written beside and renamed over the old state, so a reader never sees a half-written file. */
const writeState = async (dir: string, state: ImportState): Promise<void> => {
  const path = join(dir, STATE);
  await writeFile(`${path}.next`, JSON.stringify(state));
  await rename(`${path}.next`, path);
};

/** Removes the bundle, then records the import's end: whoever reads a `done` or `failed` state finds no bundle left. */
const endImport = async (dir: string, ended: ImportState): Promise<void> => {
  await rm(join(dir, BUNDLE), { force: true });
  await writeState(dir, ended);
};

/**
 * Run once as the server starts: an import that was unpacking when the server stopped can no longer finish, so it is
 * marked failed (its client stops waiting), and imports nothing has touched for a day are removed.
 */
export async function recoverImports(home: string): Promise<void> {
  const imports = importsDir(home);
  for (const importId of (await listOrNone(imports)).filter(isTransferId)) {
    const dir = join(imports, importId);
    const state = await readState(dir).catch(() => null);
    if (state?.state !== 'importing') continue;
    await endImport(dir, { state: 'failed', bytes: state.bytes, error: 'The server stopped while the project was being unpacked' });
  }
  await reapAbandoned(imports, [STATE, BUNDLE]);
}

export function handoverRoutes(options: HandoverOptions): RouteHandlers {
  const imports = importsDir(options.home);
  const serial = new Serial();
  const folder = (importId: string): string => {
    if (!isTransferId(importId)) throw new HttpError(404, `No import ${importId}`);
    return join(imports, importId);
  };
  const stateOf = (importId: string): Promise<ImportState> =>
    readState(folder(importId)).catch((error: unknown) => {
      throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? new HttpError(404, `No import ${importId}`) : error;
    });

  /** Unpacks the whole bundle and records how it ended; the bundle goes either way, before the end is recorded. */
  const finish = async (importId: string, bytes: number): Promise<void> => {
    const dir = folder(importId);
    const ended = await unpack(options, join(dir, BUNDLE)).then(
      (projectId): ImportState => ({ state: 'done', bytes, projectId, error: null }),
      (error: unknown): ImportState => ({ state: 'failed', bytes, error: error instanceof Error ? error.message : String(error) }),
    );
    await endImport(dir, ended);
  };

  return {
    '/api/handover/export': async ({ res, query }) => {
      const projectId = query.get('projectId') ?? '';
      const project = options.project(projectId);
      if (!project) throw new HttpError(404, `No project ${projectId}`);
      if (!options.isCold(projectId)) throw new HttpError(409, `${project.name} is running: stop its engine before handing it over`);
      await exportBundle(projectDataDir(options.home, projectId), project, res);
    },
    '/api/handover/import': async ({ bytes }) => {
      await reapAbandoned(imports, [STATE, BUNDLE]);
      const importId = randomUUID();
      const dir = folder(importId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, BUNDLE), '');
      await writeState(dir, { state: 'receiving', bytes, error: null });
      return { importId };
    },
    '/api/handover/import-chunk': async ({ req, res, query }) => {
      const importId = query.get('importId') ?? '';
      const { bytes } = await stateOf(importId);
      const dir = folder(importId);
      const received = await receiveChunk(serial, importId, req, join(dir, BUNDLE), bytes, {
        before: async () => {
          const { state } = await stateOf(importId);
          if (state !== 'receiving') throw new HttpError(409, `The import is ${state}`);
        },
        // in the same turn as the chunk that completed it, so a retried last chunk finds it 'importing' and is refused
        after: async (received) => {
          if (received !== bytes) return;
          await writeState(dir, { state: 'importing', bytes, error: null });
          void finish(importId, bytes);
        },
      });
      json(res, 200, { importId, received });
    },
    '/api/handover/import-status': async ({ importId }) => {
      const { state, projectId, error } = await stateOf(importId);
      return projectId === undefined ? { state, error } : { state, projectId, error };
    },
  };
}

/**
 * Streams the bundle: the manifest, the database and each folder the project has. The database is copied whole in one
 * read (`VACUUM INTO`), so commits still in its write-ahead log go with it and nothing a later writer does can tear it.
 * The response ends only once `tar` has succeeded; a failed or cancelled export cuts the connection instead.
 */
async function exportBundle(dataDir: string, manifest: Manifest, res: ServerResponse): Promise<void> {
  if (!(await exists(join(dataDir, DATABASE)))) throw new HttpError(404, 'The project has no state to hand over yet');
  const folders = (await Promise.all(FOLDERS.map(async (part) => ((await exists(join(dataDir, part))) ? part : null)))).filter((part) => part !== null);
  const staging = await mkdtemp(join(tmpdir(), 'relay-handover-'));
  try {
    await writeFile(join(staging, MANIFEST), JSON.stringify({ name: manifest.name, path: manifest.path }));
    const db = openDatabase(join(dataDir, DATABASE));
    try {
      db.prepare('VACUUM INTO ?').run(join(staging, DATABASE));
    } finally {
      db.close();
    }
    const tar = spawn('tar', ['-czf', '-', '-C', staging, MANIFEST, DATABASE, '-C', dataDir, ...folders], { stdio: ['ignore', 'pipe', 'pipe'] });
    const ended = new Promise<number | null>((resolve) => tar.on('close', resolve));
    tar.on('error', () => undefined); // a failed spawn also closes, with no code
    let said = '';
    tar.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
    res.on('close', () => {
      if (!res.writableFinished) tar.kill();
    });
    res.writeHead(200, { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${encodeURIComponent(manifest.name)}.relay.tgz"` });
    tar.stdout.pipe(res, { end: false });
    const code = await ended;
    if (code !== 0) throw new Error(`tar failed: ${said.trim() || `exit ${code}`}`);
    res.end();
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Checks the bundle holds only project state as plain files and folders, unpacks it and registers its project. */
async function unpack(options: HandoverOptions, bundle: string): Promise<string> {
  await checkEntries(bundle);
  const staging = await mkdtemp(join(importsDir(options.home), '.unpack-'));
  try {
    await run('tar', ['-xzf', bundle, '-C', staging, '--no-same-owner', '--no-same-permissions']);
    if (!(await isFile(join(staging, DATABASE)))) throw new Error(`The bundle has no ${DATABASE}`);
    if (!(await isFile(join(staging, MANIFEST)))) throw new Error(`The bundle has no ${MANIFEST}`);
    const manifest = parseManifest(await readFile(join(staging, MANIFEST), 'utf8'));
    await rm(join(staging, MANIFEST));
    const projectId = await options.register(manifest.path);
    const target = projectDataDir(options.home, projectId);
    try {
      await mkdir(join(target, '..'), { recursive: true });
      // registering created a fresh, empty project.db there: the handed-over state replaces it
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
    } catch (error) {
      options.unregister(projectId);
      throw error;
    }
    return projectId;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Every entry is a plain file or folder: the manifest and the database exactly, as files, and anything else only
 * inside `blobs/` or `records/`. A link, a device, a climb out or any other name refuses the whole bundle.
 */
async function checkEntries(bundle: string): Promise<void> {
  const maxBuffer = 64 * 1024 * 1024;
  const [{ stdout: long }, { stdout: short }] = await Promise.all([run('tar', ['-tvzf', bundle], { maxBuffer }), run('tar', ['-tzf', bundle], { maxBuffer })]);
  const kinds = long.split('\n').filter(Boolean).map((line) => line[0]);
  const names = short.split('\n').filter(Boolean);
  if (kinds.length !== names.length) throw new Error('The bundle could not be read entry by entry');
  names.forEach((raw, index) => {
    const kind = kinds[index];
    if (kind !== '-' && kind !== 'd') throw new Error('The bundle holds a link or a device: it is refused');
    if (!isProjectState(raw, kind === 'd')) throw new Error(`The bundle holds ${raw}, which is not project state`);
  });
}

/** One bundle entry's name: the bundle's own root, the manifest or database file, or a path inside a state folder. */
function isProjectState(raw: string, isDir: boolean): boolean {
  const name = raw.replace(/^\.\//, '').replace(/\/$/, '');
  if (name === '' || name === '.') return isDir;
  if (name === MANIFEST || name === DATABASE) return !isDir;
  const parts = name.split('/');
  return FOLDERS.includes(parts[0] ?? '') && !raw.startsWith('/') && !parts.includes('..') && !parts.includes('');
}

function parseManifest(text: string): Manifest {
  const manifest: unknown = JSON.parse(text);
  const { name, path } = (typeof manifest === 'object' && manifest !== null ? manifest : {}) as Record<string, unknown>;
  if (typeof name !== 'string' || typeof path !== 'string' || path === '') throw new Error(`${MANIFEST} does not name the project and its folder`);
  return { name, path };
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);
const isFile = (path: string): Promise<boolean> => stat(path).then((found) => found.isFile(), () => false);
