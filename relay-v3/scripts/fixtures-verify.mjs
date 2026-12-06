#!/usr/bin/env node
// Confirms the fixtures taken by fixtures-snapshot.mjs are intact: every snapshot opens read-only, passes
// `PRAGMA integrity_check` and has the schema version and row counts its manifest recorded; the records sample and
// settings are present; and git tracks no database or fixture file under relay-v3/. Prints a short table and exits
// non-zero on any difference.
//
// Usage: node relay-v3/scripts/fixtures-verify.mjs [fixtures-folder]   (default $RELAY_V3_FIXTURES, else ~/.relay-v3-fixtures)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANIFEST, defaultFixturesDir, gitRoot, nearestExisting, openReadOnly, runAsScript, storeFacts } from './fixtures-snapshot.mjs';

const DATABASE_FILE = /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i;
const FIXTURES_FOLDER = /(^|\/)\.relay-v3-fixtures\//;

/** Files git tracks under `relay-v3/` that are a database or a fixture: there must be none. */
export function trackedFixtureFiles(repoRoot) {
  const listed = execFileSync('git', ['ls-files', '-z', '--', 'relay-v3'], { cwd: repoRoot, encoding: 'utf8' });
  return listed.split('\0').filter((file) => file && (DATABASE_FILE.test(file) || FIXTURES_FOLDER.test(file)));
}

function describeDifferences(expected, found) {
  const problems = [];
  if (found.userVersion !== expected.userVersion) problems.push(`user_version ${found.userVersion}, manifest ${expected.userVersion}`);
  const names = new Set([...Object.keys(expected.tables), ...Object.keys(found.tables)]);
  for (const name of [...names].sort()) {
    if (found.tables[name] !== expected.tables[name]) {
      problems.push(`${name}: ${found.tables[name] ?? 'missing'} rows, manifest ${expected.tables[name] ?? 'missing'}`);
    }
  }
  return problems;
}

/** Checks one snapshot against its manifest entry; returns its table row and the problems found. */
function verifyStore(out, store) {
  const file = path.join(out, store.file);
  if (!fs.existsSync(file)) return { row: { store: store.name, version: '-', tables: '-', rows: '-', status: 'missing' }, problems: [`${store.name}: ${store.file} is missing`] };
  let db;
  try {
    db = openReadOnly(file);
    const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check);
    const found = storeFacts(db);
    const problems = [
      ...(integrity.length === 1 && integrity[0] === 'ok' ? [] : integrity.map((line) => `integrity: ${line}`)),
      ...describeDifferences(store, found),
    ].map((problem) => `${store.name}: ${problem}`);
    const rows = Object.values(found.tables).reduce((a, b) => a + b, 0);
    return {
      row: { store: store.name, version: `v${found.userVersion}`, tables: Object.keys(found.tables).length, rows, status: problems.length ? 'DIFFERS' : 'ok' },
      problems,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { row: { store: store.name, version: '-', tables: '-', rows: '-', status: 'UNREADABLE' }, problems: [`${store.name}: cannot read ${store.file}: ${reason}`] };
  } finally {
    db?.close();
  }
}

/** Verifies the fixtures folder `out`; `repoRoot` is the repository whose `relay-v3/` must track no fixture. */
export function verify({ out, repoRoot }) {
  const tracked = trackedFixtureFiles(repoRoot).map((file) => `tracked by git: ${file}`);
  const repo = gitRoot(nearestExisting(out));
  if (repo) tracked.push(`fixtures folder ${out} is inside the git work tree ${repo}`);
  const manifestFile = path.join(out, MANIFEST);
  if (!fs.existsSync(manifestFile)) return { rows: [], problems: [`no ${MANIFEST} in ${out}: run fixtures-snapshot.mjs first`, ...tracked] };
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (manifest.stores.length === 0) tracked.push('manifest lists no stores');
  const checked = manifest.stores.map((store) => verifyStore(out, store));
  const sampled = [...manifest.records.flatMap((entry) => entry.files), ...manifest.settings];
  const problems = [
    ...checked.flatMap((entry) => entry.problems),
    ...sampled.filter((file) => !fs.existsSync(path.join(out, file))).map((file) => `sample file missing: ${file}`),
    ...tracked,
  ];
  return { rows: checked.map((entry) => entry.row), sampled: sampled.length, problems };
}

function main() {
  const out = path.resolve(process.argv[2] ?? defaultFixturesDir());
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const { rows, sampled, problems } = verify({ out, repoRoot });
  if (rows.length) console.table(rows);
  if (sampled !== undefined) console.log(`${sampled} sampled records and settings files checked`);
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.log(problems.length ? `fixtures differ: ${problems.length} problem(s)` : 'fixtures intact');
  if (problems.length) process.exitCode = 1;
}

runAsScript(import.meta.url, 'fixtures-verify', main);
