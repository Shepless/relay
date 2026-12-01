import * as fs from 'node:fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

/** What finding a page needs from the machine: whether a file is there, when it last changed, and a search. */
export interface PageFinder {
  exists(file: string): boolean;
  modified(file: string): number;
  /** Files under `folder` whose path ends with `tail` ("index.html", "calculator/index.html"), skipping build and dependency folders. */
  search(folder: string, tail: string): Promise<string[]>;
}

/**
 * The page a chat names, wherever it is now. An agent may name it as an absolute path, a link
 * (`file:///…`), a path from its folder, or just its file name; and a page written in a job's own copy
 * of the project is in the project itself once that work was added and the copy removed. Tried in turn:
 *
 * 1. the path as given, when it is there;
 * 2. a path inside a job's copy, at the same place in the project the copy came from;
 * 3. the path from each folder the chat works in (its own, its jobs' copies, the window's folders);
 * 4. the end of the path (a name, or the last few folders and a name) searched for in those folders.
 *    Several found: the one changed most recently, which is the one an agent has just written.
 */
export async function findPage(target: string, folders: string[], copies: { path: string; repoRoot: string }[], finder: PageFinder): Promise<string | undefined> {
  const wanted = clean(target);
  if (!wanted) {
    return undefined;
  }
  const isAbsolute = path.isAbsolute(wanted);
  if (isAbsolute && finder.exists(wanted)) {
    return wanted;
  }
  if (isAbsolute) {
    for (const copy of copies) {
      const inside = path.relative(copy.path, wanted);
      if (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) {
        const moved = path.join(copy.repoRoot, inside);
        if (finder.exists(moved)) {
          return moved;
        }
      }
    }
  }
  const places = [...new Set(folders.filter(Boolean))];
  if (!isAbsolute) {
    const direct = places.map((folder) => path.join(folder, wanted)).find((candidate) => finder.exists(candidate));
    if (direct) {
      return direct;
    }
  }
  // The end of the path, longest first: "app/calculator/index.html", then "calculator/index.html", then "index.html"
  const parts = wanted.split(/[\\/]+/).filter((part) => part && part !== '.' && part !== '..');
  for (let take = Math.min(parts.length, 4); take >= 1; take--) {
    const tail = parts.slice(-take).join('/');
    for (const folder of places) {
      const found = (await finder.search(folder, tail)).filter((file) => finder.exists(file));
      if (found.length) {
        return found.sort((a, b) => finder.modified(b) - finder.modified(a))[0];
      }
    }
  }
  return undefined;
}

/** A page as an agent wrote it, made a plain path: no `file://`, no `#part` or `?query`, no quotes or angle brackets. */
export function clean(target: string): string {
  let text = target.trim().replace(/^[<'"`]+|[>'"`]+$/g, '');
  if (/^file:\/\//i.test(text)) {
    // (a file link made a path the way this system writes them: file:///C:/x is C:\\x on Windows)
    try {
      return fileURLToPath(text.replace(/[?#].*$/, ''));
    } catch {
      text = text.replace(/^file:\/\//i, '');
    }
  }
  text = text.replace(/[?#].*$/, '');
  try {
    text = decodeURIComponent(text);
  } catch {
    // (a lone % stays as written)
  }
  return text.replace(/^~(?=[\\/])/, os.homedir());
}

/**
 * An agent's web page with Relay's rules put first in its own <head> (never a <header>; a page without
 * one is wrapped in one), and without any instruction to reload itself somewhere else.
 */
export function sealedPage(page: string, rules: string): string {
  const own = page.replace(/<meta[^>]+http-equiv\s*=\s*["']?refresh[^>]*>/gi, '');
  // Skip HTML comments and raw-text elements so `<!-- <head> -->` cannot trap the injected CSP/guard.
  const token = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|(<head(?:[\s/][^>]*)?>)/gi;
  let match: RegExpExecArray | null;
  while ((match = token.exec(own)) !== null) {
    if (match[2]) {
      const at = match.index + match[0].length;
      return `${own.slice(0, at)}${rules}${own.slice(at)}`;
    }
  }
  return `<!doctype html><html><head>${rules}</head><body>${own}</body></html>`;
}

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};
const STYLE_EXT: ReadonlySet<string> = new Set(['.css']);
const SCRIPT_EXT: ReadonlySet<string> = new Set(['.js', '.mjs']);
const MEDIA_EXT: ReadonlySet<string> = new Set(Object.keys(MIME));
/** A file the page uses is put inside it up to this size; a larger one is left out (the page still shows). */
const INLINE_MAX = 8 * 1024 * 1024;

/** A link to one of the page's own files (not the web, not data, not an anchor). */
const local = (ref: string) => !!ref && !/^([a-z][\w+.-]*:|\/\/|#)/i.test(ref);

/** Whether `target` stays inside `root` (exact match or descendant, never escaping via `..`). */
export function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Whether a reference is absolute (leading slash/backslash or Windows drive letter). */
function isAbsoluteRef(ref: string): boolean {
  return /^(?:[\\/]|[a-z]:)/i.test(ref) || path.isAbsolute(ref) || path.win32.isAbsolute(ref);
}

/**
 * Reads a preview asset on disk only when its canonical real path (following symlinks) stays inside the canonical
 * real path of `allowedRoot`. Rejects directories, symlink escapes, oversized files, and unreadable paths.
 */
export function readContainedAsset(allowedRoot: string): (asset: string) => Buffer | undefined {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(allowedRoot);
  } catch {
    return () => undefined;
  }
  return (asset: string) => {
    try {
      const realAsset = fs.realpathSync(asset);
      if (!isWithinRoot(realRoot, realAsset)) {
        return undefined;
      }
      const stat = fs.statSync(realAsset);
      if (!stat.isFile() || stat.size > INLINE_MAX) {
        return undefined;
      }
      return fs.readFileSync(realAsset);
    } catch {
      return undefined;
    }
  };
}

/**
 * An agent's web page with its own files put inside it: stylesheets and scripts inline, pictures, fonts
 * and media as data. A page shown sealed off can load nothing from outside itself, so what it needs of
 * its own goes in with it. `read` gives a file's bytes (or nothing), from a path relative to the page;
 * every resolved asset must stay inside `rootDir` (by default `dir`) and match its tag's allowed extensions.
 */
export function inlineAssets(page: string, dir: string, read: (file: string) => Buffer | undefined, rootDir: string = dir): string {
  const baseDir = path.resolve(dir);
  const allowedRoot = path.resolve(rootDir);
  const fetch = (ref: string, from: string, extensions: ReadonlySet<string>) => {
    const stripped = ref.trim().replace(/[?#].*$/, '');
    if (!stripped || stripped.includes('\0') || isAbsoluteRef(stripped)) {
      return undefined;
    }
    let decoded = stripped;
    try {
      decoded = decodeURIComponent(stripped);
    } catch {
      // (kept as written)
    }
    if (!decoded || decoded.includes('\0') || isAbsoluteRef(decoded)) {
      return undefined;
    }
    const file = path.resolve(from, decoded);
    if (!isWithinRoot(allowedRoot, file)) {
      return undefined;
    }
    if (!extensions.has(path.extname(file).toLowerCase())) {
      return undefined;
    }
    const bytes = read(file);
    return bytes && bytes.length <= INLINE_MAX ? { file, bytes } : undefined;
  };
  const dataOf = (ref: string, from: string) => {
    const found = local(ref) ? fetch(ref, from, MEDIA_EXT) : undefined;
    const mime = found && MIME[path.extname(found.file).toLowerCase()];
    return found && mime ? `data:${mime};base64,${found.bytes.toString('base64')}` : undefined;
  };
  // (url(...) in a stylesheet is relative to the stylesheet)
  const css = (text: string, from: string) => text.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (whole, _q: string, ref: string) => {
    const data = dataOf(ref.trim(), from);
    return data ? `url("${data}")` : whole;
  });
  let out = page;
  out = out.replace(/<link\b[^>]*>/gi, (tag) => {
    const rel = /\brel\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1] ?? '';
    const href = /\bhref\s*=\s*["']([^"']+)["']|\bhref\s*=\s*([^\s>]+)/i.exec(tag);
    const ref = href?.[1] ?? href?.[2] ?? '';
    if (!/stylesheet/i.test(rel) || !local(ref)) {
      return tag;
    }
    const found = fetch(ref, baseDir, STYLE_EXT);
    return found ? `<style>${css(found.bytes.toString('utf8'), path.dirname(found.file)).replace(/<\/style/gi, '<\\/style')}</style>` : tag;
  });
  out = out.replace(/<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (tag, before: string, ref: string, after: string) => {
    const found = local(ref) ? fetch(ref, baseDir, SCRIPT_EXT) : undefined;
    const attributes = `${before} ${after}`.replace(/\s+/g, ' ').trim();
    return found ? `<script${attributes ? ` ${attributes}` : ''}>${found.bytes.toString('utf8').replace(/<\/script/gi, '<\\/script')}</script>` : tag;
  });
  out = out.replace(/(<(?:img|source|video|audio|input)\b[^>]*?\b(?:src|poster)\s*=\s*)(["'])([^"']+)\2/gi, (tag, start: string, quote: string, ref: string) => {
    const data = dataOf(ref, baseDir);
    return data ? `${start}${quote}${data}${quote}` : tag;
  });
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_tag, open: string, text: string, close: string) => `${open}${css(text, baseDir)}${close}`);
  return out;
}

/** Put first in a page shown sealed off: no web links followed, no windows opened. */
export const PAGE_GUARD = `<script>document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[href]');if(a&&!/^#/.test(a.getAttribute('href')||'')){e.preventDefault();}},true);window.open=function(){return null;};</script>`;
