// node --test relay-v3/scripts/: the fixtures snapshot never changes its source, and no fixture can be committed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openReadOnly, snapshot, storeFacts } from './fixtures-snapshot.mjs';
import { trackedFixtureFiles, verify } from './fixtures-verify.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v3-fixtures-test-'));
const open = [];
after(() => {
  for (const db of open) db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A live-like WAL store with a schema version and some rows, kept open by a writer as v2 keeps its own. */
function liveStore(file, userVersion, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA user_version = ${userVersion};
    CREATE TABLE slices (id TEXT PRIMARY KEY, title TEXT) STRICT; CREATE TABLE events (id INTEGER PRIMARY KEY, body TEXT) STRICT;`);
  const insert = db.prepare('INSERT INTO events (body) VALUES (?)');
  for (let i = 0; i < rows; i++) insert.run(`event ${i}`);
  db.prepare("INSERT INTO slices VALUES ('s1', 'one')").run();
  open.push(db);
}

/** A small v2 home: projects.json, a global store, one project store with records, and settings files. */
function v2Home() {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'projects', 'p1', 'records', 'milestones', 'M1'), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify([{ id: 'p1', root: '/work/p1', name: 'p1' }]));
  fs.writeFileSync(path.join(home, 'settings.json'), '{}');
  fs.writeFileSync(path.join(home, 'projects', 'p1', 'records', 'roadmap.md'), '# Roadmap\n');
  fs.writeFileSync(path.join(home, 'projects', 'p1', 'records', 'milestones', 'M1', 'roadmap.md'), '# M1\n');
  liveStore(path.join(home, 'global', 'relay.db'), 78, 2);
  liveStore(path.join(home, 'projects', 'p1', 'relay.db'), 78, 25);
  return home;
}

function gitRepo(name) {
  const repo = path.join(tmp, name);
  fs.mkdirSync(path.join(repo, 'relay-v3'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  return repo;
}

const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test('a snapshot leaves its source byte-identical and its copy opens read-only with the same version and rows', () => {
  const home = v2Home();
  const source = path.join(home, 'projects', 'p1', 'relay.db');
  const before = [hash(source), hash(`${source}-wal`)];
  const reader = openReadOnly(source);
  const sourceFacts = storeFacts(reader);
  reader.close();
  const out = path.join(tmp, 'fixtures');

  const manifest = snapshot({ home, out });

  assert.deepEqual([hash(source), hash(`${source}-wal`)], before);
  const copy = openReadOnly(path.join(out, 'stores', 'p1.db'));
  open.push(copy);
  assert.deepEqual(storeFacts(copy), sourceFacts);
  assert.throws(() => copy.exec('DELETE FROM events'), /readonly/);
  assert.equal(manifest.stores.find((store) => store.name === 'p1').tables.events, 25);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  assert.deepEqual(verify({ out, repoRoot: gitRepo('clean') }).problems, []);
});

test('no fixture can be committed: a tracked database under relay-v3/ fails verification, and a fixtures folder in a repo is refused', () => {
  const repo = gitRepo('dirty');
  fs.writeFileSync(path.join(repo, 'relay-v3', 'store.db'), '');
  fs.writeFileSync(path.join(repo, 'relay-v3', 'notes.md'), '');
  execFileSync('git', ['add', 'relay-v3/store.db', 'relay-v3/notes.md'], { cwd: repo });

  assert.deepEqual(trackedFixtureFiles(repo), ['relay-v3/store.db']);
  assert.ok(verify({ out: path.join(tmp, 'none'), repoRoot: repo }).problems.includes('tracked by git: relay-v3/store.db'));
  assert.throws(() => snapshot({ home: tmp, out: path.join(repo, 'fixtures') }), /inside the git work tree/);
});
