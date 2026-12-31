import { expect, test } from 'vitest';
import { GUIDE_INDEX, readGuide } from './guides';

test('four-fixed-guides advertises only four short lookups and keeps their bodies on demand', () => {
  const names = ['testing', 'boundaries', 'performance', 'hygiene'];
  const lines = GUIDE_INDEX.split('\n');
  expect(lines.map(line => /^files_read action=guide name=(\w+) — .{1,60}$/.exec(line)?.[1])).toEqual(names);

  const bodies = names.map(readGuide);
  expect(new Set(bodies).size).toBe(names.length);
  for (const body of bodies) {
    for (const paragraph of body.split('\n')) expect(GUIDE_INDEX).not.toContain(paragraph.trim());
  }
  for (const name of ['', 'Testing', 'testing ', 'constructor', '../testing']) {
    expect(() => readGuide(name)).toThrow('Unknown practice guide');
  }
});
