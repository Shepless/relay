import { expect, test } from 'vitest';
import { lifecycleCheck, openDatabase, openProjectDatabase } from './index';

test('a connection enforces foreign keys and the lifecycle check rejects states the contract does not name', () => {
  const db = openDatabase(':memory:');
  db.exec(`CREATE TABLE slices (id TEXT PRIMARY KEY, state TEXT NOT NULL ${lifecycleCheck('state')}) STRICT;
    CREATE TABLE steps (id INTEGER PRIMARY KEY, slice_id TEXT NOT NULL REFERENCES slices(id) ON DELETE CASCADE) STRICT;`);
  db.prepare("INSERT INTO slices VALUES ('s1', 'active')").run();
  expect(() => db.prepare("INSERT INTO slices VALUES ('s2', 'awaiting_gate')").run()).toThrow(/CHECK/);
  expect(() => db.prepare("INSERT INTO slices VALUES ('s3', 'merged')").run()).toThrow(/CHECK/);
  expect(() => db.prepare("INSERT INTO steps (slice_id) VALUES ('missing')").run()).toThrow(/FOREIGN KEY/);
  db.close();
});
