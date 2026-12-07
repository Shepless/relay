import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { HIGHLIGHTS, TINTS } from './theme';

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');

test('the root type scale is a compact 14 px, and every tint and highlight preset the theme offers has its tokens', () => {
  expect(css).toMatch(/html\s*\{\s*font-size:\s*14px;/);
  for (const tint of TINTS) expect(css).toContain(`:root[data-tint='${tint}']`);
  // `tint` keeps the tint's own highlight, so it is the default rule rather than a preset of its own.
  for (const highlight of HIGHLIGHTS.filter((each) => each !== 'tint')) expect(css).toContain(`:root[data-highlight='${highlight}']`);
});
