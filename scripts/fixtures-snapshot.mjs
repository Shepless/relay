#!/usr/bin/env node
// Takes read-only snapshots of a v2 Relay home (its global store, every listed project's store, its top-level JSON
// settings and a sample of each project's records) into a fixtures folder outside git, with a manifest that
// fixtures-verify.mjs checks them against. The source is only ever opened read-only; stores are copied with
// `VACUUM INTO`, which gives a transactionally consistent copy of a live WAL store (a file copy would not).
//
// Usage: node relay-v3/scripts/fixtures-snapshot.mjs [v2-home] [fixtures-folder]
//   v2-home         default ~/.relay
//   fixtures-folder default $RELAY_V3_FIXTURES, else ~/.relay-v3-fixtures
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const MANIFEST = 'manifest.json';
/** Says a folder is this script's own, so its `settings` and `records` may be deleted and taken again. */
const MARKER = '.relay-fixtures-snapshot';
/** What of a project's records folder is sampled: enough to test the migrator's records import on real data. */
const RECORDS_SAMPLE = ['roadmap.md', 'rules.md', 'settings.json', 'milestones', 'knowledge'];

export function defaultFixturesDir(env = process.env) {
  return env.RELAY_V3_FIXTURES || path.join(os.homedir(), '.relay-v3-fixtures');
}

/** `PRAGMA user_version` and a row count per table, read in one go from an open store. */
export function storeFacts(db) {
  const userVersion = Number(db.prepare('PRAGMA user_version').get().user_version);
  const names = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
  const tables = {};
  for (const name of names) {
    tables[name] = Number(db.prepare(`SELECT count(*) AS n FROM "${name.replaceAll('"', '""')}"`).get().n);
  }
  return { userVersion, tables };
}

export function openReadOnly(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

/** The git work tree a folder sits in, or undefined when it is in none. */
export function gitRoot(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

export function nearestExisting(dir) {
  let at = path.resolve(dir);
  while (!fs.existsSync(at)) at = path.dirname(at);
  return at;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Refuses a fixtures folder inside a git work tree or inside the v2 home: fixtures never enter git or touch live v2. */
function assertSafeTarget(home, out) {
  const repo = gitRoot(nearestExisting(out));
  if (repo) throw new Error(`fixtures folder ${out} is inside the git work tree ${repo}; choose one outside any repository`);
  if (isInside(path.resolve(out), path.resolve(home))) throw new Error(`fixtures folder ${out} is inside the v2 home ${home}`);
}

/** Refuses a folder holding `settings` or `records` that no snapshot made: a re-run would delete them. */
function assertOwnTarget(out) {
  if (fs.existsSync(path.join(out, MARKER))) return;
  const found = ['settings', 'records'].find((name) => fs.existsSync(path.join(out, name)));
  if (found) throw new Error(`fixtures folder ${out} holds ${found}/ but no ${MARKER} marker; choose an empty folder`);
}

/** Copies one store read-only into `target` and returns its manifest entry (facts read from the copy). */
function snapshotStore(source, target, out, now) {
  const staged = `${target}.tmp-${process.pid}`;
  fs.rmSync(staged, { force: true });
  const src = openReadOnly(source);
  try {
    src.prepare('VACUUM INTO ?').run(staged);
    fs.chmodSync(staged, 0o600);
    fs.renameSync(staged, target);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    throw error;
  } finally {
    src.close();
  }
  const copy = openReadOnly(target);
  try {
    return { source, file: path.relative(out, target), takenAt: now().toISOString(), size: fs.statSync(target).size, ...storeFacts(copy) };
  } finally {
    copy.close();
  }
}

/** Copies a file or folder (recursively), returning the copied files relative to `out`. */
function copyTree(from, to, out) {
  const stat = fs.lstatSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true, mode: 0o700 });
    return fs.readdirSync(from).sort().flatMap((name) => copyTree(path.join(from, name), path.join(to, name), out));
  }
  if (!stat.isFile()) return [];
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  fs.copyFileSync(from, to);
  fs.chmodSync(to, 0o600);
  return [path.relative(out, to)];
}

function readProjectList(home) {
  const parsed = JSON.parse(fs.readFileSync(path.join(home, 'projects.json'), 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`${home}/projects.json is not a list`);
  return parsed.filter((entry) => typeof entry?.id === 'string' && /^[\w-]+$/.test(entry.id));
}

/**
 * Snapshots `home` into `out` and writes the manifest. Returns the manifest.
 * The fixtures folder is created 0700: the copied settings hold push keys.
 */
export function snapshot({ home, out, now = () => new Date() }) {
  assertSafeTarget(home, out);
  assertOwnTarget(out);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.chmodSync(out, 0o700);
  // Written before anything else, so an interrupted run can be repeated.
  fs.writeFileSync(path.join(out, MARKER), '', { mode: 0o600 });
  const storesDir = path.join(out, 'stores');
  fs.mkdirSync(storesDir, { recursive: true, mode: 0o700 });

  const stores = [];
  const records = [];
  const globalStore = path.join(home, 'global', 'relay.db');
  if (fs.existsSync(globalStore)) {
    stores.push({ name: 'global', ...snapshotStore(globalStore, path.join(storesDir, 'global.db'), out, now) });
  }
  for (const project of readProjectList(home)) {
    const projectHome = path.join(home, 'projects', project.id);
    const store = path.join(projectHome, 'relay.db');
    if (!fs.existsSync(store)) throw new Error(`project ${project.id} (${project.name ?? project.root}) has no store at ${store}`);
    stores.push({ name: project.id, project: project.name ?? null, ...snapshotStore(store, path.join(storesDir, `${project.id}.db`), out, now) });
    const recordsDir = path.join(out, 'records', project.id);
    fs.rmSync(recordsDir, { recursive: true, force: true });
    const files = RECORDS_SAMPLE.map((name) => path.join(projectHome, 'records', name))
      .filter((from) => fs.existsSync(from))
      .flatMap((from) => copyTree(from, path.join(recordsDir, path.basename(from)), out));
    records.push({ name: project.id, files });
  }

  const settingsDir = path.join(out, 'settings');
  fs.rmSync(settingsDir, { recursive: true, force: true });
  fs.mkdirSync(settingsDir, { mode: 0o700 });
  const settings = fs
    .readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort()
    .flatMap((name) => copyTree(path.join(home, name), path.join(settingsDir, name), out));

  const manifest = { home: path.resolve(home), takenAt: now().toISOString(), stores, records, settings };
  fs.writeFileSync(path.join(out, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return manifest;
}

function main() {
  const home = path.resolve(process.argv[2] ?? path.join(os.homedir(), '.relay'));
  const out = path.resolve(process.argv[3] ?? defaultFixturesDir());
  const manifest = snapshot({ home, out });
  for (const store of manifest.stores) {
    const rows = Object.values(store.tables).reduce((a, b) => a + b, 0);
    console.log(`${store.name.padEnd(14)} v${store.userVersion}  ${Object.keys(store.tables).length} tables  ${rows} rows  ${store.size} bytes`);
  }
  console.log(`snapshot written to ${out}`);
}

/** Runs `main` when `moduleUrl` is the script node was started with; an error is one line and exit code 1. */
export function runAsScript(moduleUrl, name, main) {
  if (!process.argv[1] || moduleUrl !== pathToFileURL(fs.realpathSync(process.argv[1])).href) return;
  try {
    main();
  } catch (error) {
    console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

runAsScript(import.meta.url, 'fixtures-snapshot', main);
