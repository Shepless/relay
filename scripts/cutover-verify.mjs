#!/usr/bin/env node
// Cutover readiness for a migrated v3 home, before and during the staging shadow run. Read-only throughout:
// - every database (global.db and each project's project.db) passes `PRAGMA integrity_check` with no
//   `PRAGMA foreign_key_check` row; the migrated projects, slices, releases and chats are counted;
// - with --v2-home, every project v2 lists is in v3, and each v2 store's size is shown beside its project.db;
// - ffmpeg and ffprobe run here (video keyframes on upload need both); a missing one fails readiness;
// - only with --staging <url>: two healthy `/api/health` answers a soak apart, the updater's `/status`, the server's
//   mediaTools, the Web Push key and, with --preview-url, a preview. Live v2 (port 4170) is refused as a target.
//
// Usage: node relay-v3/scripts/cutover-verify.mjs [--home <v3 home>] [--v2-home <v2 home>]
//          [--staging <url> [--updater-url <url>] [--preview-url <url>] [--soak-ms <ms>]]
//        The relay-docker token is read from $RELAY_DOCKER_TOKEN (fallback $RELAY_UPDATER_TOKEN). Exits non-zero on any problem.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openReadOnly, runAsScript } from './fixtures-snapshot.mjs';

/** Live v2's port: the verifier never probes it. */
const LIVE_V2_PORT = '4170';
const MEDIA_TOOLS = ['ffmpeg', 'ffprobe'];

/** The problems one database has: integrity lines other than `ok`, and one per foreign-key violation. */
function databaseProblems(db, label) {
  const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check);
  const foreignKeys = db.prepare('PRAGMA foreign_key_check').all();
  return [
    ...(integrity.length === 1 && integrity[0] === 'ok' ? [] : integrity.map((line) => `${label}: integrity: ${line}`)),
    ...foreignKeys.map((row) => `${label}: foreign key: ${row.table} row ${row.rowid} names a missing ${row.parent}`),
  ];
}

const countOf = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

/** Opens `file` read-only, hands it to `use`, and closes it; a missing or unreadable file is one problem. */
function withDatabase(file, label, use) {
  if (!fs.existsSync(file)) return { problems: [`${label}: ${file} is missing`] };
  let db;
  try {
    db = openReadOnly(file);
    return use(db);
  } catch (error) {
    return { problems: [`${label}: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`] };
  } finally {
    db?.close();
  }
}

/** The ids of the projects v2's `projects.json` lists, or undefined when it has none. */
function v2ProjectIds(v2Home) {
  const file = path.join(v2Home, 'projects.json');
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8')).map((project) => project.id);
}

const sizeOf = (file) => (fs.existsSync(file) ? fs.statSync(file).size : null);

/** One project's row: its counts and, against v2, both store sizes. */
function verifyProject(home, v2Home, id) {
  const file = path.join(home, 'projects', id, 'project.db');
  const checked = withDatabase(file, `project ${id}`, (db) => ({
    counts: { slices: countOf(db, 'slices'), releases: countOf(db, 'releases'), chats: countOf(db, 'sessions') },
    problems: databaseProblems(db, `project ${id}`),
  }));
  const sizes = v2Home ? { v2Bytes: sizeOf(path.join(v2Home, 'projects', id, 'relay.db')), v3Bytes: sizeOf(file) } : {};
  return { row: { project: id, ...checked.counts, ...sizes }, problems: checked.problems };
}

/** Verifies the v3 home `home` (and, given `v2Home`, that every project v2 lists was migrated). */
export function verifyHome({ home, v2Home }) {
  const global = withDatabase(path.join(home, 'global.db'), 'global.db', (db) => ({
    ids: db.prepare('SELECT id FROM projects ORDER BY position, id').all().map((row) => row.id),
    problems: databaseProblems(db, 'global.db'),
  }));
  const ids = global.ids ?? [];
  const projects = ids.map((id) => verifyProject(home, v2Home, id));
  const problems = [...global.problems, ...projects.flatMap((project) => project.problems)];
  const v2Ids = v2Home ? v2ProjectIds(v2Home) : undefined;
  if (v2Home && !v2Ids) problems.push(`v2 home ${v2Home} has no projects.json`);
  for (const id of v2Ids ?? []) if (!ids.includes(id)) problems.push(`project ${id}: listed by v2 but not migrated`);
  return { projects: ids.length, rows: projects.map((project) => project.row), problems };
}

/** Whether a command runs here: `<name> -version` exits 0. */
const commandRuns = (name) => spawnSync(name, ['-version'], { stdio: 'ignore' }).status === 0;

/** The media tools uploads need that do not run here, as problems. */
export function mediaToolProblems(runs = commandRuns) {
  return MEDIA_TOOLS.filter((tool) => !runs(tool)).map((tool) => `${tool} does not run here: video keyframes cannot be extracted`);
}

/** The real transport: HTTP GETs with fetch, one RPC over the server's `/ws` with the built-in WebSocket. */
const networkTransport = {
  async get(url, headers = {}) {
    // Never follow: fetch would carry the updater's custom token header to wherever a redirect points.
    const answer = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    const text = await answer.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: answer.status, body };
  },
  rpc(wsUrl, name) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      let settled = false;
      const finish = (error, output) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.close();
        if (error) reject(error);
        else resolve(output);
      };
      const timer = setTimeout(() => finish(new Error(`no answer to ${name} in 5s`)), 5_000);
      socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'rpc.call', callId: 1, call: { name, input: {} } })));
      socket.addEventListener('error', () => finish(new Error(`cannot reach ${wsUrl}`)));
      socket.addEventListener('close', () => finish(new Error(`${wsUrl} closed before answering ${name}`)));
      socket.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          finish(new Error(`${wsUrl} sent a frame that is not JSON`));
          return;
        }
        if (message.callId !== 1) return;
        if (message.type === 'rpc.answer') finish(undefined, message.answer.output);
        else finish(new Error(message.error?.message ?? `${name} was refused`));
      });
    });
  },
};

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const healthy = (answer) => answer.status === 200 && answer.body?.ok === true;

/** Runs one named probe; a probe that throws fails with its message. */
async function probe(name, run) {
  try {
    const failure = await run();
    return { name, ok: !failure, detail: failure ?? 'ok' };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Probes the staging stack at `url`. Every request goes through `transport` and every wait through `sleep`, so it is
 * tested with neither. Refuses live v2's port without sending anything.
 */
export async function verifyStaging({ url, updaterUrl, dockerToken, previewUrl, soakMs = 10_000, transport = networkTransport, sleep = realSleep }) {
  const targets = [url, updaterUrl, previewUrl].filter(Boolean).map((target) => new URL(target));
  const live = targets.filter((target) => target.port === LIVE_V2_PORT);
  if (live.length) return { checks: [], problems: live.map((target) => `refusing ${target.origin}: port ${LIVE_V2_PORT} is live v2`) };
  const base = new URL(url);
  const at = (route) => new URL(route, base).href;
  const checks = [
    await probe('health soak', async () => {
      const first = await transport.get(at('/api/health'));
      if (!healthy(first)) return `first /api/health answered ${first.status}`;
      await sleep(soakMs);
      const second = await transport.get(at('/api/health'));
      return healthy(second) ? undefined : `/api/health answered ${second.status} after ${soakMs}ms`;
    }),
    await probe('updater status', async () => {
      if (!dockerToken) return 'no RELAY_DOCKER_TOKEN to ask relay-docker with';
      const answer = await transport.get(new URL('/status', updaterUrl).href, { 'x-docker-token': dockerToken });
      return healthy(answer) ? undefined : `/status answered ${answer.status}${answer.status === 200 ? ' without ok' : ''}`;
    }),
    await probe('media tools', async () => {
      const wsUrl = at('/ws').replace(/^http/, 'ws');
      const media = (await transport.rpc(wsUrl, 'global.server.status')).mediaTools;
      const missing = MEDIA_TOOLS.filter((tool) => media?.[tool] !== true);
      return missing.length ? `the server lacks ${missing.join(' and ')}` : undefined;
    }),
    await probe('web push', async () => {
      const answer = await transport.get(at('/api/push/key'));
      return answer.status === 200 && answer.body?.publicKey ? undefined : `/api/push/key answered ${answer.status} with no key`;
    }),
    ...(previewUrl
      ? [await probe('preview', async () => {
          const answer = await transport.get(previewUrl);
          // A redirect is not followed, so the page it points to is unchecked: only a direct answer passes.
          return answer.status >= 200 && answer.status < 300 ? undefined : `${previewUrl} answered ${answer.status}`;
        })]
      : []),
  ];
  return { checks, problems: checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`) };
}

async function main() {
  const { values } = parseArgs({
    options: {
      home: { type: 'string', default: path.join(os.homedir(), '.relay-v3') },
      'v2-home': { type: 'string' },
      staging: { type: 'string' },
      'updater-url': { type: 'string', default: 'http://127.0.0.1:4179' },
      'preview-url': { type: 'string' },
      'soak-ms': { type: 'string', default: '10000' },
    },
  });
  const home = verifyHome({ home: path.resolve(values.home), v2Home: values['v2-home'] && path.resolve(values['v2-home']) });
  if (home.rows.length) console.table(home.rows);
  console.log(`${home.projects} project(s) in global.db`);
  const problems = [...home.problems, ...mediaToolProblems()];
  if (values.staging) {
    const soakMs = Number(values['soak-ms']);
    if (!Number.isInteger(soakMs) || soakMs < 0) throw new Error(`--soak-ms must be a whole number of ms, not ${values['soak-ms']}`);
    const staging = await verifyStaging({
      url: values.staging,
      updaterUrl: values['updater-url'],
      dockerToken: process.env.RELAY_DOCKER_TOKEN || process.env.RELAY_UPDATER_TOKEN,
      previewUrl: values['preview-url'],
      soakMs,
    });
    if (staging.checks.length) console.table(staging.checks);
    problems.push(...staging.problems);
  }
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.log(problems.length ? `not ready for cutover: ${problems.length} problem(s)` : 'ready for cutover');
  if (problems.length) process.exitCode = 1;
}

runAsScript(import.meta.url, 'cutover-verify', () => main().catch((error) => {
  console.error(`cutover-verify: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}));
