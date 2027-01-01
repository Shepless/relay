import { expect, test } from 'vitest';
import { namedFiles } from './command-files';

const tracked = new Set(['scripts/install.sh', 'tools/pins.txt', 'README.md']);

test('finds quoted, assigned and plain repo paths; ignores words that are not tracked files', () => {
  const command = `RELAY_TOOLS="$TOOLS_DIR" sh './scripts/install.sh' --pins=tools/pins.txt && echo README.md.bak ../scripts/install.sh /scripts/install.sh missing.sh`;
  expect(namedFiles(command, tracked)).toEqual(['scripts/install.sh', 'tools/pins.txt']);
});

test('names every tracked file the command does, however many', () => {
  const many = Array.from({ length: 40 }, (_, i) => `f${i}`);
  expect(namedFiles(many.join(' '), new Set(many))).toEqual([...many].sort());
});
