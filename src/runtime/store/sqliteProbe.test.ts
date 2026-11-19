import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { probeSqlite } from './sqliteProbe';

suite('node:sqlite probe', () => {
  let dir: string;
  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-runtime-test-'));
  });
  teardown(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('opens a file database in WAL mode, sets user_version and reads back what it wrote', () => {
    const result = probeSqlite(path.join(dir, 'probe.db'));
    assert.equal(result.journalMode, 'wal');
    assert.equal(result.userVersion, 1);
    assert.equal(result.rowsRead, 2);
  });

  test('a second open of the same file sees the same state, not doubled rows', () => {
    const file = path.join(dir, 'probe.db');
    probeSqlite(file);
    assert.equal(probeSqlite(file).rowsRead, 2);
  });
});
