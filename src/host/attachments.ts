import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Pictures an agent is shown as pictures; anything else it is given as a file to read. */
const PICTURES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
/** Larger pictures go as files: the AI tools refuse very large images. */
const PICTURE_MAX = 5 * 1024 * 1024;
/** What may be dropped in from outside VS Code (its contents are saved by Relay). */
const DROPPED_MAX = 50 * 1024 * 1024;

export interface Attached {
  images: { mimeType: string; data: string; name: string }[];
  files: { path: string; name: string }[];
  /** Names that could not be attached, each with why. */
  skipped: string[];
}

/**
 * Turns what the user attached into what a message carries. `paths` are files on disk (picked, or
 * dropped from VS Code's file list); `data` is a file's contents dropped from elsewhere, which has no
 * path the agent could read, so it is saved under `saveDir` first.
 */
export function attach(input: { paths?: string[]; data?: { name: string; data: string }[] }, saveDir: string): Attached {
  const out: Attached = { images: [], files: [], skipped: [] };
  if (input.data?.length) {
    prune(saveDir);
  }
  for (const file of input.paths ?? []) {
    const name = path.basename(file) || 'attachment';
    if (!file || file.includes('\0')) {
      out.skipped.push(`${name} (not found)`);
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      out.skipped.push(`${name} (not found)`);
      continue;
    }
    if (!stat.isFile()) {
      out.skipped.push(`${name} (a folder, or not a file)`);
      continue;
    }
    try {
      fs.accessSync(file, fs.constants.R_OK);
    } catch {
      out.skipped.push(`${name} (could not be read)`);
      continue;
    }
    const mimeType = PICTURES[path.extname(file).toLowerCase()];
    if (mimeType && stat.size <= PICTURE_MAX) {
      try {
        out.images.push({ mimeType, data: fs.readFileSync(file).toString('base64'), name });
      } catch {
        out.skipped.push(`${name} (could not be read)`);
      }
    } else {
      out.files.push({ path: file, name });
    }
  }
  for (const dropped of input.data ?? []) {
    // (only the name's last part, made safe: it becomes a file name on disk)
    const name = path.basename(dropped.name).replace(/[^\w .@+()-]/g, '_').slice(0, 120) || 'attachment';
    const bytes = Buffer.from(dropped.data, 'base64');
    // (a folder, or a file that could not be read, arrives empty: not attached as an empty file)
    if (!bytes.length) {
      out.skipped.push(`${name} (a folder, or empty)`);
      continue;
    }
    if (bytes.length > DROPPED_MAX) {
      out.skipped.push(`${name} (larger than 50 MB)`);
      continue;
    }
    const mimeType = PICTURES[path.extname(name).toLowerCase()];
    if (mimeType && bytes.length <= PICTURE_MAX) {
      out.images.push({ mimeType, data: dropped.data, name });
      continue;
    }
    const folder = path.join(saveDir, randomBytes(6).toString('hex'));
    fs.mkdirSync(folder, { recursive: true });
    const target = path.join(folder, name);
    fs.writeFileSync(target, bytes);
    out.files.push({ path: target, name });
  }
  return out;
}

/** Files dropped in from outside VS Code are kept a month: long enough for the chat that used them. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

function prune(saveDir: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(saveDir);
  } catch {
    return;
  }
  for (const name of names) {
    const folder = path.join(saveDir, name);
    try {
      if (Date.now() - fs.statSync(folder).mtimeMs > KEEP_MS) {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    } catch {
      // (left for next time)
    }
  }
}
