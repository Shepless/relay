// The one way Relay copies and checks a SQLite database, for whole-host and per-project backups alike. SQLite runs on a
// worker thread, one per batch, so no server loop blocks. Only `node:*` modules may be imported here.
import { Worker } from 'node:worker_threads';

export type SqliteJob = { readonly op: 'snapshot'; readonly source: string; readonly target: string } | { readonly op: 'check'; readonly path: string };

/**
 * A snapshot opens the live database read-write, since a read-only open cannot recover a WAL a crashed Relay left behind;
 * `VACUUM INTO` then reads it in one transaction, so a writer's commits are whole in the single file it writes. A check
 * finds what is wrong with a database: `integrity_check` not `ok`, or any `foreign_key_check` row. A file SQLite cannot
 * read at all is a problem too, in SQLite's own words. A failed snapshot ends the batch.
 */
const SQLITE_WORKER = `
const { parentPort, workerData: jobs } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
function run(job) {
  const db = job.op === 'snapshot' ? new DatabaseSync(job.source) : new DatabaseSync(job.path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (job.op === 'snapshot') {
      db.prepare('VACUUM INTO ?').run(job.target);
      return null;
    }
    const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0]));
    if (integrity.length !== 1 || integrity[0] !== 'ok') return 'integrity_check: ' + integrity.join('; ');
    const orphans = db.prepare('PRAGMA foreign_key_check').all().length;
    return orphans === 0 ? null : 'foreign_key_check: ' + orphans + ' rows';
  } finally {
    db.close();
  }
}
const problems = [];
for (const job of jobs) {
  try {
    problems.push(run(job));
  } catch (error) {
    problems.push(String(error && error.message || error));
  }
  if (job.op === 'snapshot' && problems.at(-1) !== null) break;
}
parentPort.postMessage(problems);
`;

/** Runs `jobs` in order and answers each one's problem, or null when it went well. */
export function runSqlite(jobs: readonly SqliteJob[]): Promise<(string | null)[]> {
  if (jobs.length === 0) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const worker = new Worker(SQLITE_WORKER, { eval: true, workerData: jobs });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`SQLite worker exited with code ${code}`)));
  });
}
