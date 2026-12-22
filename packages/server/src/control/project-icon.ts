// A project's custom icon: found in or taken from its repository (or uploaded), checked by its own bytes, and kept in
// `<home>/project-icons/<projectId>` with its hash and type on the `projects` row, so showing it wakes no engine.
import { MONOREPO_FOLDERS, PROJECT_ICON_MIMES, type RpcHandler, type RpcInput } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { createHash, randomUUID } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { mkdir, open, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { CodedError } from '../ws/project-served';

type IconMime = (typeof PROJECT_ICON_MIMES)[number];

interface ProjectIcon {
  readonly bytes: Buffer;
  readonly mime: IconMime;
}

const MAX_ICON_BYTES = 256 * 1024;
/** How many folders of a repository (top-level, and those of a monorepo folder) detection looks into. */
const MAX_WORKSPACES = 60;
const VERSION_CHARS = 16;

export const projectIconFile = (home: string, projectId: string): string => join(home, 'project-icons', projectId);

/** Where the icon is served to a signed-in browser; null for none. */
export const projectIconUrl = (projectId: string, icon: { readonly version: string } | null): string | null =>
  icon === null ? null : `/api/projects/${encodeURIComponent(projectId)}/icon?v=${icon.version}`;

export const removeProjectIconFile = (home: string, projectId: string): Promise<void> => rm(projectIconFile(home, projectId), { force: true });

const startsWith = (bytes: Buffer, signature: readonly number[], at = 0): boolean =>
  signature.every((byte, index) => bytes[at + index] === byte);

/**
 * The XML declaration, comments, doctype and space that may come before an SVG's root element. It runs on untrusted files
 * on the server's one thread, so no two neighbouring parts may match the same text: that would backtrack quadratically.
 */
const SVG_PROLOG = /^(?:\s|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\]\s*)?>)*/i;

const MAGIC: readonly (readonly [IconMime, (bytes: Buffer) => boolean])[] = [
  ['image/png', (bytes) => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['image/jpeg', (bytes) => startsWith(bytes, [0xff, 0xd8, 0xff])],
  ['image/webp', (bytes) => startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)],
  ['image/x-icon', (bytes) => startsWith(bytes, [0, 0, 1, 0])],
  ['image/svg+xml', (bytes) => {
    const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
    return /^<svg[\s/>]/.test(text.slice(SVG_PROLOG.exec(text)?.[0].length ?? 0));
  }],
];

/** The image the bytes are, by their own content; refused when empty, too large or no allowed type. */
function checkedIcon(bytes: Buffer): ProjectIcon {
  if (bytes.length > MAX_ICON_BYTES) throw new CodedError('invalid', `An icon may be at most ${MAX_ICON_BYTES / 1024} KB`);
  const mime = MAGIC.find(([, matches]) => matches(bytes))?.[0];
  if (mime === undefined) throw new CodedError('invalid', 'An icon must be a PNG, SVG, WebP, JPEG or ICO image');
  return { bytes, mime };
}

/** The image at `path` within the repository at `top`, however its links lead: one leading outside is refused. */
async function readRepositoryIcon(top: string, path: string): Promise<ProjectIcon> {
  if (isAbsolute(path) || path.split(/[/\\]/).includes('..')) throw new CodedError('invalid', 'Give the icon as a path within the repository');
  const root = await realpath(top);
  const real = await realpath(join(root, path)).catch(() => null);
  if (real === null) throw new CodedError('notFound', `The repository has no file ${path}`);
  if (!real.startsWith(root + sep)) throw new CodedError('invalid', `${path} leads outside the repository`);
  const found = await stat(real);
  if (!found.isFile()) throw new CodedError('invalid', `${path} is not a file`);
  if (found.size > MAX_ICON_BYTES) throw new CodedError('invalid', `${path} is over ${MAX_ICON_BYTES / 1024} KB`);
  const handle = await open(real, 'r');
  try {
    return checkedIcon(await handle.readFile());
  } finally {
    await handle.close();
  }
}

const ICON_FILE = /^(icon-512(?:x512)?|icon|app-icon|logo|apple-touch-icon|android-chrome-512x512|icon-192(?:x192)?|android-chrome-192x192|favicon)\.(png|svg|webp|jpe?g|ico)$/i;
const NAME_ORDER = ['icon-512', 'icon-512x512', 'icon', 'app-icon', 'logo', 'apple-touch-icon', 'android-chrome-512x512', 'icon-192', 'icon-192x192', 'android-chrome-192x192', 'favicon'];
/** PNG first (a push notification can show it), then SVG, then other bitmaps, and `.ico` last. */
const TYPE_ORDER: Readonly<Record<string, number>> = { png: 0, svg: 1, webp: 2, jpg: 2, jpeg: 2, ico: 3 };
const ASSET_FOLDERS = ['', 'public', 'public/icons', 'assets', 'assets/icons'];

async function folders(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules').map((entry) => entry.name).sort();
}

/** The root and its workspaces: each top-level folder, and each folder of a monorepo folder such as `packages/`. */
async function workspaces(top: string): Promise<string[]> {
  const found = [''];
  for (const folder of await folders(top)) {
    if (ASSET_FOLDERS.includes(folder)) continue;
    found.push(folder);
    if (MONOREPO_FOLDERS.has(folder)) found.push(...(await folders(join(top, folder))).map((child) => `${folder}/${child}`));
  }
  return found.slice(0, MAX_WORKSPACES);
}

/** Icon-named files of the root and of every workspace's `public/` and `assets/`, best first. */
async function candidates(top: string): Promise<string[]> {
  const found: { path: string; rank: readonly number[] }[] = [];
  for (const [index, workspace] of (await workspaces(top)).entries()) {
    // a workspace's own top folder holds source, not brand files
    for (const assets of workspace === '' ? ASSET_FOLDERS : ASSET_FOLDERS.slice(1)) {
      const folder = [workspace, assets].filter(Boolean).join('/');
      for (const file of await readdir(join(top, folder)).catch(() => [])) {
        const [, stem, extension] = ICON_FILE.exec(file) ?? [];
        if (stem === undefined || extension === undefined) continue;
        const rank = [TYPE_ORDER[extension.toLowerCase()] ?? 3, index === 0 ? 0 : 1, NAME_ORDER.indexOf(stem.toLowerCase()), index];
        found.push({ path: folder === '' ? file : `${folder}/${file}`, rank });
      }
    }
  }
  const compare = (a: readonly number[], b: readonly number[]): number => a.reduce((order, value, i) => order || value - (b[i] ?? 0), 0);
  return found.sort((a, b) => compare(a.rank, b.rank) || a.path.localeCompare(b.path)).map((each) => each.path);
}

/** The repository's best usable icon; null when it has none. */
async function detectRepositoryIcon(top: string): Promise<ProjectIcon | null> {
  for (const path of await candidates(top)) {
    // one too large, mislabelled or leading outside is passed over for the next
    const icon = await readRepositoryIcon(top, path).catch(() => null);
    if (icon !== null) return icon;
  }
  return null;
}

/** Writes the bytes and records them: the file is swapped in and the row updated with nothing running between. */
async function saveIcon(store: GlobalStore, home: string, projectId: string, { bytes, mime }: ProjectIcon): Promise<void> {
  const file = projectIconFile(home, projectId);
  await mkdir(join(home, 'project-icons'), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes);
    // the project may have been removed while its icon was read
    if (store.projects.get(projectId) === undefined) return;
    renameSync(temporary, file);
    store.projects.setIcon(projectId, { version: createHash('sha256').update(bytes).digest('hex').slice(0, VERSION_CHARS), mime });
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Gives a project the icon its repository holds, if any. */
export async function detectProjectIcon(store: GlobalStore, home: string, projectId: string, top: string): Promise<void> {
  const icon = await detectRepositoryIcon(top);
  if (icon !== null) await saveIcon(store, home, projectId, icon);
}

function uploadedIcon(data: string, mime: IconMime): ProjectIcon {
  // bounded before decoding: base64 is four characters for every three bytes
  if (data.length > Math.ceil(MAX_ICON_BYTES / 3) * 4) throw new CodedError('invalid', `An icon may be at most ${MAX_ICON_BYTES / 1024} KB`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new CodedError('invalid', 'The icon is not valid base64');
  const icon = checkedIcon(Buffer.from(data, 'base64'));
  if (icon.mime !== mime) throw new CodedError('invalid', `The file is ${icon.mime}, not ${mime}`);
  return icon;
}

export function projectIconHandlers({ store, home }: { readonly store: GlobalStore; readonly home?: string | undefined }): { 'global.projects.setIcon': RpcHandler<'global.projects.setIcon'> } {
  return {
    'global.projects.setIcon': async (input: RpcInput<'global.projects.setIcon'>) => {
      if (home === undefined) throw new Error('This server was not told its home folder, so a project icon cannot be saved');
      const project = store.projects.get(input.projectId);
      if (project === undefined) throw new CodedError('notFound', 'There is no such project');
      if (input.op === 'clear') {
        // with nothing running between, so an icon saved meanwhile keeps its file
        store.projects.setIcon(project.id, null);
        rmSync(projectIconFile(home, project.id), { force: true });
      } else if (input.op === 'detect') await detectProjectIcon(store, home, project.id, project.path);
      else await saveIcon(store, home, project.id, input.op === 'set' ? await readRepositoryIcon(project.path, input.path) : uploadedIcon(input.data, input.mime));
      return { iconUrl: projectIconUrl(project.id, store.projects.get(project.id)?.icon ?? null) };
    },
  };
}
