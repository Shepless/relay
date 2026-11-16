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
