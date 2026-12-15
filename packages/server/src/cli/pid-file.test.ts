import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { releasePidFile } from './pid-file';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('a pid file is removed only by the pid it records, and a missing one is no error', async () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-pid-'));
  const file = join(dir, 'relay.pid');
  await releasePidFile(file, 1);
  writeFileSync(file, '77');
  await releasePidFile(file, 88); // the update already recorded the server that replaces 88: it stays
  expect(readFileSync(file, 'utf8')).toBe('77');
  await releasePidFile(file, 77);
  expect(existsSync(file)).toBe(false);
  expect(readdirSync(dir)).toEqual([]); // no claim file is left behind
});
