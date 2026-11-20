import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ViewerFile } from '../shared/contracts/viewer';

/** What kind of page a file makes in the Viewer, from its name. */
export function kindOf(file: string): ViewerFile['kind'] {
  const ext = path.extname(file).toLowerCase();
  if (/^\.(md|markdown|mdx)$/.test(ext)) {
    return 'markdown';
  }
  if (/^\.(html?|xhtml)$/.test(ext)) {
    return 'html';
  }
  if (/^\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/.test(ext)) {
    return 'image';
  }
  if (ext === '.pdf') {
    return 'pdf';
  }
  if (/^\.(csv|tsv)$/.test(ext)) {
    return 'csv';
  }
  if (/^\.(json|jsonc|geojson|webmanifest)$/.test(ext)) {
    return 'json';
  }
  if (/^\.(mp4|webm|mov|m4v|ogv)$/.test(ext)) {
    return 'video';
  }
  if (/^\.(mp3|wav|ogg|m4a|flac|aac)$/.test(ext)) {
    return 'audio';
  }
  if (LANGUAGES[ext] !== undefined || TEXT_NAMES.has(path.basename(file).toLowerCase()) || /^\.(txt|log|text|env|ini|cfg|conf|lock|gitignore|editorconfig)$/.test(ext)) {
    return 'text';
  }
  return 'other';
}

/** The language a text file is written in, for its colours, by extension. */
const LANGUAGES: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust', '.java': 'java', '.kt': 'kotlin', '.swift': 'swift',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp', '.cs': 'csharp', '.php': 'php',
  '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell', '.ps1': 'powershell',
  '.css': 'css', '.scss': 'css', '.less': 'css', '.vue': 'html', '.svelte': 'html', '.xml': 'html',
  '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.sql': 'sql', '.graphql': 'graphql', '.lua': 'lua', '.r': 'r', '.dart': 'dart',
};
const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'license', 'readme', 'changelog', '.gitignore', '.env']);

/** Read as text up to this much; a larger file is shown from the top, and says it was cut. */
const TEXT_MAX = 2 * 1024 * 1024;

/**
 * A file as the Viewer shows it. `where` says, in plain words, when it is not simply in the project;
 * `changed` whether the chat it was opened from changed it.
 */
export function describe(file: string, facts: { where?: string | null; changed?: boolean; looked?: string[] } = {}): ViewerFile {
  const name = path.basename(file);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = undefined;
  }
  if (!stat || !stat.isFile()) {
    return { path: file, name, kind: 'missing', size: 0, text: null, language: null, cut: false, where: null, changed: false, looked: facts.looked ?? [] };
  }
  let kind = kindOf(file);
  let text: string | null = null;
  let cut = false;
  if (kind === 'markdown' || kind === 'text' || kind === 'csv' || kind === 'json' || kind === 'other') {
    const bytes = readStart(file, Math.min(stat.size, TEXT_MAX));
    // (a file of an unknown kind is shown as text when it is text, and described when it is not)
    if (kind === 'other') {
      if (stat.size <= TEXT_MAX && looksLikeText(bytes)) {
        kind = 'text';
      } else {
        return { path: file, name, kind, size: stat.size, text: null, language: null, cut: false, where: facts.where ?? null, changed: !!facts.changed, looked: [] };
      }
    }
    text = bytes.toString('utf8');
    cut = stat.size > TEXT_MAX;
  }
  return { path: file, name, kind, size: stat.size, text, language: LANGUAGES[path.extname(file).toLowerCase()] ?? null, cut, where: facts.where ?? null, changed: !!facts.changed, looked: [] };
}

function readStart(file: string, length: number): Buffer {
  const handle = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(handle, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(handle);
  }
}

/** Text has no NUL bytes in its first few thousand. */
function looksLikeText(bytes: Buffer): boolean {
  return !bytes.subarray(0, 8000).includes(0);
}
