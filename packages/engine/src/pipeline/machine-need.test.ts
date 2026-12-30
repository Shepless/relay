import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProjectDatabase, writeSetup } from '@relay-v3/storage';
import { afterEach, expect, test } from 'vitest';
import { needOf } from './machine-need';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('the machine a job needs comes from the saved Machine setup systems, and no systems means anywhere', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-need-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  expect(needOf(conn)).toBeUndefined();
  conn.transaction(() => writeSetup(conn, { machine: { command: 'make tools', path: [], os: ['linux', 'darwin'] } }));
  expect(needOf(conn)).toEqual({ os: ['linux', 'darwin'] });
  conn.transaction(() => writeSetup(conn, { machine: { command: 'make tools', path: [], os: [] } }));
  expect(needOf(conn)).toBeUndefined();
});
