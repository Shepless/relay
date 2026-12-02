import { applyEdits, modify, parseTree, type ParseError } from 'jsonc-parser';

/**
 * Reads JSON with comments and trailing commas, as VS Code's own settings file allows. Strings are left exactly
 * as they are, so a "//" inside a value is never taken for a comment.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        j += text[j] === '\\' ? 2 : 1;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // (a comma before a closing bracket, with only space between)
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/**
 * A settings file's text with one setting changed, everything else (other settings, comments, layout) kept as it is.
 * A file with a mistake in it is never written over: it says where the mistake is, so nothing the owner wrote is lost.
 */
export function withSetting(text: string, key: string, value: unknown): string {
  const errors: ParseError[] = [];
  const parsed = parseTree(text || '{}', errors, { allowTrailingComma: true });
  if (errors.length || (parsed && parsed.type !== 'object')) {
    const at = errors[0] ? text.slice(0, errors[0].offset).split('\n').length : 1;
    throw new Error(`Relay's settings file has a mistake on line ${at}, so it was not changed. Fix that line, then try again.`);
  }
  const edits = modify(text || '{}', [key], value, { formattingOptions: { insertSpaces: true, tabSize: 2 } });
  const out = applyEdits(text || '{}', edits);
  return out.endsWith('\n') ? out : `${out}\n`;
}
