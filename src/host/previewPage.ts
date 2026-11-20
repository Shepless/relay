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
  const opening = /<head(\s[^>]*)?>/i;
  return opening.test(own) ? own.replace(opening, (found) => `${found}${rules}`) : `<!doctype html><html><head>${rules}</head><body>${own}</body></html>`;
}
