// node --test relay-v3/scripts/: cutover readiness fails on a damaged or incomplete migration, a missing media tool or
// an unhealthy staging stack, and never sends a request it was not handed a transport for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mediaToolProblems, verifyHome, verifyStaging } from './cutover-verify.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v3-cutover-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Writes `sql` into a new database at `file`. */
function database(file, sql) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(sql);
  db.close();
}

/** A migrated v3 home holding `ids`, each project with one slice, one release and two chats. */
function v3Home(name, ids) {
  const home = path.join(tmp, name);
  const rows = ids.map((id, position) => `('${id}', ${position})`).join(', ');
  database(path.join(home, 'global.db'), `CREATE TABLE projects (id TEXT PRIMARY KEY, position INTEGER NOT NULL) STRICT;
    ${ids.length ? `INSERT INTO projects VALUES ${rows};` : ''}`);
  for (const id of ids) {
    database(path.join(home, 'projects', id, 'project.db'), `PRAGMA foreign_keys = ON;
      CREATE TABLE slices (id TEXT PRIMARY KEY) STRICT; INSERT INTO slices VALUES ('s1');
      CREATE TABLE releases (id TEXT PRIMARY KEY, slice_id TEXT REFERENCES slices (id) ON DELETE SET NULL) STRICT;
      INSERT INTO releases VALUES ('r1', 's1');
      CREATE TABLE sessions (id TEXT PRIMARY KEY) STRICT; INSERT INTO sessions VALUES ('c1'), ('c2');`);
  }
  return home;
}

/** A v2 home listing `ids` in projects.json, each store `bytes` long. */
function v2Home(name, ids, bytes) {
  const home = path.join(tmp, name);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify(ids.map((id) => ({ id, name: id, root: `/work/${id}` }))));
  for (const id of ids) {
    fs.mkdirSync(path.join(home, 'projects', id), { recursive: true });
    fs.writeFileSync(path.join(home, 'projects', id, 'relay.db'), Buffer.alloc(bytes));
  }
  return home;
}

test('a sound migrated home passes, with every project counted and sized against its v2 store', () => {
  const home = v3Home('sound', ['p-a', 'p-b']);
  const result = verifyHome({ home, v2Home: v2Home('sound-v2', ['p-a', 'p-b'], 1234) });
  assert.deepEqual(result.problems, []);
  assert.equal(result.projects, 2);
  const v3Bytes = fs.statSync(path.join(home, 'projects', 'p-a', 'project.db')).size;
  assert.deepEqual(result.rows[0], { project: 'p-a', slices: 1, releases: 1, chats: 2, v2Bytes: 1234, v3Bytes });
});

test('a foreign-key violation, a corrupt or missing project.db and an unmigrated v2 project each fail readiness', () => {
  const home = v3Home('damaged', ['p-a', 'p-b', 'p-c']);
  const orphan = new DatabaseSync(path.join(home, 'projects', 'p-a', 'project.db'));
  orphan.exec("PRAGMA foreign_keys = OFF; INSERT INTO releases VALUES ('r2', 'gone')");
  orphan.close();
  fs.writeFileSync(path.join(home, 'projects', 'p-b', 'project.db'), 'not a database, only text long enough to be read');
  fs.rmSync(path.join(home, 'projects', 'p-c'), { recursive: true });

  const { problems } = verifyHome({ home, v2Home: v2Home('damaged-v2', ['p-a', 'p-b', 'p-c', 'p-d'], 10) });
  assert.equal(problems.length, 4, problems.join('\n'));
  assert.match(problems[0], /^project p-a: foreign key: releases row \d+ names a missing slices$/);
  assert.match(problems[1], /^project p-b: (cannot read|integrity)/);
  assert.match(problems[2], /^project p-c: .*project\.db is missing$/);
  assert.equal(problems[3], 'project p-d: listed by v2 but not migrated');
});

test('readiness fails for each media tool that does not run', () => {
  assert.deepEqual(mediaToolProblems(() => true), []);
  assert.deepEqual(mediaToolProblems((tool) => tool === 'ffmpeg'), ['ffprobe does not run here: video keyframes cannot be extracted']);
});

/** A staging stack that answers from `routes` (an absent route is a 404) and `media` for the server's status. */
function fakeTransport(routes, media) {
  const sent = [];
  return {
    sent,
    async get(url, headers = {}) {
      sent.push({ url, headers });
      return routes[url]?.shift() ?? { status: 404, body: null };
    },
    async rpc(wsUrl, name) {
      sent.push({ url: wsUrl, name });
      return { mediaTools: media };
    },
  };
}

const STAGING = 'http://staging.test:8080';
const UPDATER = 'http://staging.test:4179';
const healthyStack = () => ({
  [`${STAGING}/api/health`]: [{ status: 200, body: { ok: true } }, { status: 200, body: { ok: true } }],
  [`${UPDATER}/status`]: [{ status: 200, body: { ok: true, image: 'registry.test/relay-v3:latest', runningDigest: 'sha256:a',
    latestDigest: 'sha256:a', updateAvailable: false, busy: false, lastResult: null, lastDrill: null } }],
  [`${STAGING}/api/push/key`]: [{ status: 200, body: { publicKey: 'BKey' } }],
  'http://p-a.preview.test/': [{ status: 200, body: '<html>' }],
});

test('--staging passes a healthy stack after two health answers a soak apart, asking the updater with its token', async () => {
  const transport = fakeTransport(healthyStack(), { ffmpeg: true, ffprobe: true, transcriber: null });
  const slept = [];
  const result = await verifyStaging({ url: STAGING, updaterUrl: UPDATER, dockerToken: 't0ken', previewUrl: 'http://p-a.preview.test/',
    soakMs: 500, transport, sleep: async (ms) => slept.push(ms) });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.checks.map((check) => check.name), ['health soak', 'updater status', 'media tools', 'web push', 'preview']);
  assert.deepEqual(slept, [500]);
  assert.deepEqual(transport.sent.find((call) => call.url === `${UPDATER}/status`).headers, { 'x-docker-token': 't0ken' });
  assert.deepEqual(transport.sent.find((call) => call.name), { url: 'ws://staging.test:8080/ws', name: 'global.server.status' });
});

test('--staging fails a stack that falls over in the soak, has no updater, lacks ffprobe, push key or preview, and never probes live v2', async () => {
  const routes = healthyStack();
  routes[`${STAGING}/api/health`][1] = { status: 503, body: { ok: false } };
  routes[`${UPDATER}/status`] = [{ status: 200, body: '<html>not the updater</html>' }];
  delete routes[`${STAGING}/api/push/key`];
  delete routes['http://p-a.preview.test/'];
  const result = await verifyStaging({ url: STAGING, updaterUrl: UPDATER, dockerToken: 't0ken', previewUrl: 'http://p-a.preview.test/',
    transport: fakeTransport(routes, { ffmpeg: true, ffprobe: false, transcriber: null }), sleep: async () => {} });
  assert.deepEqual(result.problems, [
    'health soak: /api/health answered 503 after 10000ms',
    'updater status: /status answered 200 without ok',
    'media tools: the server lacks ffprobe',
    'web push: /api/push/key answered 404 with no key',
    'preview: http://p-a.preview.test/ answered 404',
  ]);

  const tokenless = await verifyStaging({ url: STAGING, updaterUrl: UPDATER, transport: fakeTransport(healthyStack(), { ffmpeg: true, ffprobe: true }),
    sleep: async () => {} });
  assert.deepEqual(tokenless.problems, ['updater status: no RELAY_DOCKER_TOKEN to ask relay-docker with']);

  const v2 = fakeTransport({}, {});
  const refused = await verifyStaging({ url: 'http://127.0.0.1:4170', updaterUrl: UPDATER, dockerToken: 't', transport: v2 });
  assert.deepEqual(refused.problems, ['refusing http://127.0.0.1:4170: port 4170 is live v2']);
  assert.deepEqual(v2.sent, []);
});

test('the real transport never follows a redirect: the updater token reaches no other server and a redirecting preview fails', async (t) => {
  const listen = async (handler) => {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  };
  const leaked = [];
  const sink = await listen((req, res) => {
    leaked.push(req.headers['x-docker-token']);
    res.end('{"ok":true}');
  });
  const redirector = await listen((req, res) => res.writeHead(302, { location: `${sink}${req.url}` }).end());

  const { problems } = await verifyStaging({ url: redirector, updaterUrl: redirector, dockerToken: 't0ken',
    previewUrl: `${redirector}/`, soakMs: 0 });
  assert.ok(problems.includes('updater status: /status answered 302'), problems.join('\n'));
  assert.ok(problems.includes(`preview: ${redirector}/ answered 302`), problems.join('\n'));
  assert.deepEqual(leaked, []);
});
