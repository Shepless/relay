/**
 * One front matter value, written and read back unchanged. Values are always one line
 * (a newline in a value would end it, or start a key of its own); a value YAML would
 * misread is written in double quotes, JSON-escaped, and decoded again when read.
 */

/** A value as written after `key: `. */
export function yamlValue(v: string): string {
  const one = v.replace(/\s*\r?\n\s*/g, ' ').trim();
  return /^[#"'\s]|:\s|:$|\s#|^---/.test(one) ? JSON.stringify(one) : one;
}

/** A value as read (quotes removed; a double-quoted value's escapes decoded). */
export function unquote(s: string): string {
  const t = s.trim();
  if (/^".*"$/.test(t)) {
    try { return String(JSON.parse(t)); } catch { /* not JSON-escaped: only the quotes go */ }
  }
  return t.replace(/^(['"])(.*)\1$/, '$2');
}

/** A list item (no commas, brackets or newlines: they would split or end the list). */
export const listItem = (v: string) => v.replace(/[\r\n,[\]]+/g, ' ').trim();

/**
 * Relay's line front matter: one `key: value` per line between `---` fences (not YAML: block
 * scalars and multi-line lists are not read). Keys are lower-cased and may hold `-` and `_`
 * (`agreed-hash`, `planned-slices`); values are unquoted. A line that is not `key: value`
 * (nor blank or a `#` comment) is reported in `errors`, never thrown. Text without front
 * matter is all body.
 */
export function parseFrontMatter(text: string): { meta: Record<string, string>; body: string; errors: string[] } {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const meta: Record<string, string> = {};
  const errors: string[] = [];
  if (!m) { return { meta, body: text, errors }; }
  m[1].split(/\r?\n/).forEach((line, i) => {
    if (!line.trim() || /^\s*#/.test(line)) { return; }
    const kv = /^([a-z][a-z0-9_-]*)\s*:\s*(.*)$/i.exec(line);
    if (kv) { meta[kv[1].toLowerCase()] = unquote(kv[2]); } else { errors.push(`front matter line ${i + 2}: not "key: value"`); }
  });
  return { meta, body: text.slice(m[0].length), errors };
}
