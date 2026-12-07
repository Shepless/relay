import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { HIGHLIGHTS, TINTS } from './theme';

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');

test('the root keeps the standard 16 px type scale, and every tint and highlight preset the theme offers has its tokens', () => {
  expect(css).not.toMatch(/html\s*\{[^}]*font-size/);
  for (const tint of TINTS) expect(css).toContain(`:root[data-tint='${tint}']`);
  // `tint` keeps the tint's own highlight, so it is the default rule rather than a preset of its own.
  for (const highlight of HIGHLIGHTS.filter((each) => each !== 'tint')) expect(css).toContain(`:root[data-highlight='${highlight}']`);
});
