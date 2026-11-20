import { safeDecode } from './ui';

/** A link to the web or to an email address: opened in the browser. */
export const isWebLink = (href: string): boolean => /^(https?|mailto):/i.test(href.trim());

/**
 * A link to a file, as agents and VS Code write them: a path, or `file://…`, with a line on the end
 * (`#L12`, `#12` or `:12`). Undefined for web links, anchors in the same page, and anything that is not
 * a file. Escapes are read (a bare % is kept as written); `file:///C:/x` is `C:/x`.
 */
export function fileLink(href: string): { path: string; line?: number } | undefined {
  const text = href.trim();
  if (!text || text.startsWith('#') || (/^[a-z][\w+.-]*:/i.test(text) && !/^file:/i.test(text) && !/^[a-z]:[\\/]/i.test(text))) {
    return undefined;
  }
  const [, rest, line] = /^(?:file:\/\/)?([^#?]+?)(?:(?:#L?|:)(\d+))?(?:[?#].*)?$/i.exec(text) ?? [];
  if (!rest) {
    return undefined;
  }
  const path = safeDecode(rest).replace(/^\/([a-zA-Z]:[\\/])/, '$1');
  return line ? { path, line: Number(line) } : { path };
}

/** The files in a dropped list of addresses (one per line, `file://…`): what VS Code's file list gives. */
export function droppedPaths(list: string): string[] {
  return list
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^file:\/\//i.test(line))
    .map((line) => fileLink(line)?.path ?? '')
    .filter(Boolean);
}
