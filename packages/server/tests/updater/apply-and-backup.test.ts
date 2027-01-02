import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Updater, type UpdaterDeps } from '../../src/updater/apply';
import { backupRelay, drillBackup, restoreDatabases } from '../../src/updater/backup';
import type { RunCommand } from '../../src/updater/commands';
import { COMPOSE_VARS, updaterConfig } from '../../src/updater/config';
import { soakHealthy } from '../../src/updater/health';
import { listenApi } from '../../src/updater/http';
import { Previews } from '../../src/updater/previews';
import { latestDigest, matchesRepoDigest, probeRegistryTag, probeRegistryTags, registryVersion, testRegistryConnection, testRegistryRepositories, testRepositoryPush } from '../../src/updater/registry';
import { ReleaseJobs } from '../../src/updater/release-jobs';
import { fakeClock, relayHome, scratch, scriptedDocker, scriptedSpawn, testConfig, TOKEN } from './fixture';

/** An updater on a fresh home whose Relay is always healthy and whose registry cannot say what is newest. */
const updaterFor = (run: RunCommand, deps: Partial<UpdaterDeps> = {}) =>
  new Updater({ config: testConfig(relayHome()), run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null, ...deps });

describe('apply', () => {
  const NAME = 'docker.io/shepless/relay:latest';

  const tables = (db: string): string[] => {
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      return conn.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => String(row['name']));
    } finally {
      conn.close();
    }
  };

  /** What a release that changes the schema does to a database. */
  function migrate(db: string): void {
    const conn = new DatabaseSync(db);
    conn.exec('CREATE TABLE migrated (id INTEGER PRIMARY KEY) STRICT');
    conn.close();
  }

  /**
   * A Relay container whose new image answers its first health check and then falls over, after migrating `global.db`.
   * `oldHealthy` says whether the previous image is healthy on the databases it finds.
   */
  async function failedUpdate(oldHealthy: (globalDb: string) => boolean, registry?: string) {
    const home = relayHome();
    const globalDb = join(home, 'global.db');
    const config = testConfig(home);
    const images = new Map([[NAME, 'sha256:old']]);
    const started: string[] = [];
    let running: string | null = 'sha256:old';
    let newChecks = 0;
    const commands: Record<string, (from: string, to: string) => void> = {
      pull: (from) => images.set(from, 'sha256:new'),
      tag: (from, to) => images.set(to, images.get(from) ?? from),
    };
    const compose: Record<string, () => void> = {
      stop: () => (running = null),
      up: () => {
        running = images.get(NAME) ?? null;
        started.push(running ?? '');
        if (running === 'sha256:new') migrate(globalDb);
      },
    };
    const docker = scriptedDocker(([command = '', from = '', to = '', verb = '']) => {
      commands[command]?.(from, to);
      if (command === 'compose') compose[verb]?.();
      return command === 'inspect' ? (running ?? '') : '';
    });
    const healthy = async () => (running === 'sha256:new' ? ++newChecks === 1 : running === 'sha256:old' && oldHealthy(globalDb));
    const updater = new Updater({ config, run: docker.run, clock: fakeClock(), healthy, latestDigest: async () => null, latestVersion: async () => null });

    expect(updater.startApply(undefined, registry).status).toBe(202);
    expect(updater.startApply().status).toBe(409);
    const outcome = await updater.settled();
    return { outcome, started, running, globalDb, backups: readdirSync(config.backupDir) };
  }

  test('an update from another registry whose new image fails the health soak is rolled back to the previous image', async () => {
    const { outcome, started, running, backups } = await failedUpdate(() => true, 'ghcr.io');

    expect(outcome).toMatchObject({ ok: false, rolledBack: true, rolledBackHealthy: true });
    expect(started).toEqual(['sha256:new', 'sha256:old']);
    expect(running).toBe('sha256:old');
    expect(backups).toHaveLength(1);
  });

  test('when the previous image is unhealthy on the migrated databases, the rollback restores them from the update backup', async () => {
    const { outcome, globalDb } = await failedUpdate((db) => !tables(db).includes('migrated'));

    expect(outcome).toMatchObject({ ok: false, rolledBack: true, rolledBackHealthy: true });
    expect(tables(globalDb)).toEqual(['child', 'parent']);
  });

  test('an update that could not be undone (unreadable running image, unwritable backup folder) changes nothing', async () => {
    const home = relayHome();
    // a folder cannot be made under a file, whoever runs the test
    const config = { ...testConfig(home), backupDir: join(home, 'global.db', 'backups') };
    for (const [inspect, message] of [[{ code: 1, output: 'No such container: relay' }, 'Update refused'], [{ code: 0, output: 'sha256:old' }, 'Backup folder not writable']] as const) {
      const docker = scriptedDocker(() => inspect);
      const updater = updaterFor(docker.run, { config });
      updater.startApply(undefined, 'ghcr.io');
      expect(await updater.settled()).toMatchObject({ ok: false, rolledBack: false, message: expect.stringContaining(message) });
      expect(docker.calls.filter((call) => !call.startsWith('docker inspect'))).toEqual([]);
    }
  });

  test('a private pull goes through a 0600 DOCKER_CONFIG that is removed afterwards, and a failed one leaks no secret', async () => {
    const auth = { username: 'me', password: 's3cret-pw' };
    const encoded = Buffer.from('me:s3cret-pw').toString('base64');
    const docker = scriptedDocker((args) => (args[0] === 'inspect' ? 'sha256:old' : ''));
    let pulled: { dir: string; mode: number; auths: unknown } | undefined;
    const run: RunCommand = async (cmd, args, ms, extraEnv) => {
      if (!args.includes('pull')) return docker.run(cmd, args, ms);
      const dir = extraEnv?.['DOCKER_CONFIG'] ?? '';
      const file = join(dir, 'config.json');
      pulled = { dir, mode: statSync(file).mode & 0o777, auths: (JSON.parse(readFileSync(file, 'utf8')) as { auths: unknown }).auths };
      return { code: 1, output: `pull with ${encoded} / s3cret-pw` };
    };
    const config = { ...testConfig(relayHome()), registry: 'docker.io' };
    const updater = new Updater({ config, run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });

    expect(updater.startApply(auth).status).toBe(202);
    const outcome = await updater.settled();

    expect(pulled).toMatchObject({ mode: 0o600, auths: { 'https://index.docker.io/v1/': { auth: encoded } } });
    expect(existsSync(pulled!.dir)).toBe(false);
    expect(outcome?.ok).toBe(false);
    for (const secret of ['s3cret-pw', encoded]) expect(outcome?.message).not.toContain(secret);
    expect(outcome?.message).toContain('pull with *** / ***');
  });

  test('a healthy update recreates the sidecar with the socket, compose folder and env file mounted read-only', async () => {
    const docker = scriptedDocker((args) => (args[0] === 'inspect' ? (args.includes('relay-docker') ? 'sha256:old' : 'sha256:new') : ''));
    const updater = updaterFor(docker.run, { config: { ...testConfig(relayHome()), envFile: '/etc/relay/server.env' } });

    updater.startApply();

    expect((await updater.settled())?.message).toContain('relay-docker is being recreated');
    const recreate = docker.calls.find((call) => call.startsWith('docker run '))!;
    expect([...recreate.matchAll(/-v (\S+):\S+:ro/g)].map((m) => m[1])).toEqual(['/var/run/docker.sock', '/opt/relay', '/etc/relay/server.env']);
  });

  test('the dual soak never passes on two healthy checks less than the soak gap apart, even at the deadline', async () => {
    const soak = { timeoutMs: 10_000, soakMs: 2_000, pollMs: 500, needed: 2 };
    const clock = fakeClock();
    const start = clock.now();
    // first healthy on the last poll before the deadline, healthy from then on
    expect(await soakHealthy(async () => clock.now() >= start + soak.timeoutMs - soak.pollMs, soak, clock)).toBe(false);
    const times: number[] = [];
    expect(await soakHealthy(async () => (times.push(clock.now()), true), soak, clock)).toBe(true);
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBe(soak.soakMs);
  });
});

describe('sidecar access', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  const ROUTES = [
    ['GET', '/status'],
    ['POST', '/backup'],
    ['POST', '/apply'],
    ['POST', '/restart'],
    ['POST', '/docker-prune'],
    ['POST', '/builds/p-a'],
    ['GET', '/previews/p-a'],
    ['POST', '/previews/p-a/start'],
    ['POST', '/previews/p-a/stop'],
    ['POST', '/previews/p-a/refresh'],
    ['GET', '/previews/p-a/logs'],
    ['POST', '/previews/p-a/exec'],
    ['POST', '/releases/p-a/jobs'],
    ['GET', '/releases/p-a/jobs/0123456789abcdef01234567'],
    ['POST', '/releases/p-a/jobs/0123456789abcdef01234567/cancel'],
  ] as const;

  test('every route refuses a missing or wrong token before it touches Docker or the disk', async () => {
    // hosts set up under the older names keep their token
    expect(updaterConfig({ UPDATER_TOKEN: 'old', RELAY_UPDATER_TOKEN: 'older' }).token).toBe('old');
    expect(updaterConfig({ RELAY_UPDATER_TOKEN: 'older' }).token).toBe('older');

    const docker = scriptedDocker();
    const updater = updaterFor(docker.run);
    const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });
    const releases = new ReleaseJobs({ run: docker.run, spawn: scriptedSpawn().spawn, projectPath: () => '/work/p-a', worktreesRoot: () => '/work/worktrees' });
    server = await listenApi({ token: TOKEN, updater, previews, run: docker.run, projectPath: () => '/work/p-a', releases }, '127.0.0.1', 0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    for (const [method, path] of ROUTES) {
      for (const header of ['x-docker-token', 'x-updater-token']) {
        for (const token of [undefined, '', 'updater-secreT', 'wrong']) {
          const headers: Record<string, string> = token === undefined ? {} : { [header]: token };
          const answer = await fetch(`${base}${path}`, { method, headers, ...(method === 'POST' && { body: '{}' }) });
          expect(answer.status, `${method} ${path} with ${header} ${String(token)}`).toBe(401);
        }
      }
    }
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect(docker.calls).toEqual([]);
    for (const header of ['x-docker-token', 'x-updater-token']) expect((await fetch(`${base}/status`, { headers: { [header]: TOKEN } })).status).toBe(200);
  });

  const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

  test.skipIf(spawnSync('docker', ['compose', 'version']).status !== 0)('Docker Compose gives the socket to relay-docker alone, forwards its variables and hands both one port', () => {
    const env = { ...process.env, RELAY_DOCKER_TOKEN: 'token', RELAY_PORT: '6060', PORT: '7070' };
    const resolved = spawnSync('docker', ['compose', '--env-file', '/dev/null', '-f', 'docker-compose.yml', 'config', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', env });
    const { services } = JSON.parse(resolved.stdout) as { services: Record<string, { environment: Record<string, string> }> };
    expect(JSON.stringify(services['relay'])).not.toContain('docker.sock');
    expect(JSON.stringify(services['relay-docker'])).toContain('/var/run/docker.sock');
    for (const name of COMPOSE_VARS) expect(services['relay-docker']?.environment).toHaveProperty(name);
    // the server prefers RELAY_PORT and the image's health check reads PORT, so both must say the same
    for (const name of ['relay', 'relay-docker']) expect(services[name]?.environment).toMatchObject({ PORT: '6060', RELAY_PORT: '6060' });
  });
});

describe('backup', () => {
  test('a backup holds global.db, project icons and each project database, blobs, records and uploads, and its drill reports only real damage', async () => {
    const home = relayHome();
    mkdirSync(join(home, 'projects', 'p-a', 'uploads', '.relay-media'), { recursive: true });
    writeFileSync(join(home, 'projects', 'p-a', 'uploads', '.relay-media', 'thumb.webp'), 'sidecar');
    rmSync(join(home, 'projects', 'p-b', 'uploads'), { recursive: true, force: true });
    mkdirSync(join(home, 'project-icons'));
    writeFileSync(join(home, 'project-icons', 'p-a'), 'icon');
    writeFileSync(join(home, 'project-icons', 'p-a.1.tmp'), 'half');
    // a write still in the WAL must be in the backup too
    const live = new DatabaseSync(join(home, 'projects', 'p-a', 'project.db'));
    live.exec('INSERT INTO parent (id) VALUES (2)');
    const backupDir = scratch();

    const backup = await backupRelay(home, backupDir, 10, new Date('2026-12-07T10:00:00.000Z'));
    live.close();

    expect(backup).toEqual({ path: join(backupDir, '20261207-100000-000'), projects: 2 });
    expect(readdirSync(backupDir)).toEqual(['20261207-100000-000']);
    expect(readFileSync(join(backup.path, 'projects', 'p-b', 'blobs', 'ab', 'abcdef'), 'utf8')).toBe('blob of p-b');
    expect(readFileSync(join(backup.path, 'projects', 'p-a', 'records', 'roadmap.md'), 'utf8')).toBe('# p-a');
    expect(readFileSync(join(backup.path, 'projects', 'p-a', 'uploads', 'big.bin'), 'utf8')).toBe('not backed up');
    expect(readFileSync(join(backup.path, 'projects', 'p-a', 'uploads', '.relay-media', 'thumb.webp'), 'utf8')).toBe('sidecar');
    expect(existsSync(join(backup.path, 'projects', 'p-b', 'uploads'))).toBe(false);
    expect(readdirSync(join(backup.path, 'project-icons'))).toEqual(['p-a']);
    const copy = new DatabaseSync(join(backup.path, 'projects', 'p-a', 'project.db'), { readOnly: true });
    expect(copy.prepare('SELECT count(*) AS n FROM parent').get()).toEqual({ n: 2 });
    copy.close();

    expect(await drillBackup(backup.path, scratch())).toEqual({ backup: backup.path, databases: 3, faults: [] });

    // the next backup costs what was added: a blob already backed up is the same file, a new one is copied
    writeFileSync(join(home, 'projects', 'p-a', 'blobs', 'ab', 'abc999'), 'new blob');
    const next = await backupRelay(home, backupDir, 10, new Date('2026-12-08T10:00:00.000Z'));
    const blob = (dir: string, name: string) => statSync(join(dir, 'projects', 'p-a', 'blobs', 'ab', name));
    expect(blob(next.path, 'abcdef').ino).toBe(blob(backup.path, 'abcdef').ino);
    expect(readFileSync(join(next.path, 'projects', 'p-a', 'blobs', 'ab', 'abc999'), 'utf8')).toBe('new blob');

    const damaged = new DatabaseSync(join(next.path, 'projects', 'p-b', 'project.db'));
    damaged.exec('PRAGMA foreign_keys = OFF; INSERT INTO child (id, parent_id) VALUES (9, 404)');
    damaged.close();
    expect((await drillBackup(next.path, scratch())).faults).toEqual([{ db: join('projects', 'p-b', 'project.db'), problem: 'foreign_key_check: 1 rows' }]);
  });

  test('a missing or unreadable database is refused, never skipped, backed up around or restored over the live home', async () => {
    const home = relayHome();
    const backupDir = scratch();
    const backup = await backupRelay(home, backupDir, 1);
    // a link to itself: stat fails with ELOOP whoever runs the test, where a chmod would not stop root
    rmSync(join(home, 'projects', 'p-b', 'project.db'));
    symlinkSync('project.db', join(home, 'projects', 'p-b', 'project.db'));
    await expect(backupRelay(home, backupDir, 1)).rejects.toThrow('ELOOP');
    rmSync(join(home, 'global.db'));
    await expect(backupRelay(home, backupDir, 1)).rejects.toThrow('No global.db');
    await expect(backupRelay(home, backupDir, 1, undefined, join('..', 'custom.db'))).rejects.toThrow('Not a database file name');
    expect(readdirSync(backupDir)).toEqual([basename(backup.path)]);

    rmSync(join(backup.path, 'global.db'));
    await expect(drillBackup(backup.path, scratch())).rejects.toThrow('No global.db');
    // the backup still holds project databases, none of which may reach the live home
    const live = join(home, 'projects', 'p-a', 'project.db');
    writeFileSync(live, 'live');
    await expect(restoreDatabases(backup.path, home)).rejects.toThrow('No global.db');
    expect(readFileSync(live, 'utf8')).toBe('live');
  });

  test('a restore that fails while copying or while swapping leaves every live database and its log as they were', async () => {
    const home = relayHome();
    const backup = await backupRelay(home, scratch(), 10);
    const live = ['global.db', join('projects', 'p-a', 'project.db'), join('projects', 'p-b', 'project.db')].flatMap((db) => [join(home, db), join(home, `${db}-wal`)]);
    for (const path of live) writeFileSync(path, `live ${path}`);
    const untouched = () => {
      expect(live.map((path) => readFileSync(path, 'utf8'))).toEqual(live.map((path) => `live ${path}`));
      expect(readdirSync(home).filter((name) => name.startsWith('.restore-'))).toEqual([]);
    };
    // the last database's staged copy cannot be moved into place
    const failing: typeof rename = async (from, to) => {
      if (String(from).endsWith(join('.restore-staging', 'projects', 'p-b', 'project.db'))) throw new Error('disk failed');
      await rename(from, to);
    };
    await expect(restoreDatabases(backup.path, home, failing)).rejects.toThrow('disk failed');
    untouched();

    // the last database cannot be copied: a folder stands where the file was
    const broken = join(backup.path, 'projects', 'p-b', 'project.db');
    rmSync(broken);
    mkdirSync(broken);
    await expect(restoreDatabases(backup.path, home)).rejects.toThrow();
    untouched();
  });
});

describe('registry', () => {
  interface Seen {
    readonly method: string;
    readonly url: string;
    readonly authorization: string | null;
  }
  type Route = (seen: Seen) => Response;

  /** A mock `fetch` answering `origin + path` from `routes` (404 otherwise), keeping every request it was sent. */
  function mockRegistry(routes: Record<string, Route>) {
    const calls: Seen[] = [];
    const get = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const seen = { method: init?.method ?? 'GET', url: `${url.origin}${url.pathname}`, authorization: new Headers(init?.headers).get('authorization') };
      calls.push({ ...seen, url: url.href });
      return routes[seen.url]?.(seen) ?? new Response('missing', { status: 404 });
    };
    return { get: get as typeof fetch, calls };
  }

  const AUTH = { username: 'me', password: 'pw-SENTINEL' };
  const BASIC = `Basic ${Buffer.from(`${AUTH.username}:${AUTH.password}`).toString('base64')}`;
  const digestAnswer = (): Response => new Response(null, { headers: { 'docker-content-digest': 'sha256:new' } });
  const challenge = (value: string): Route => () => new Response(null, { status: 401, headers: { 'www-authenticate': value } });

  test('credentials and tokens never follow a plain-HTTP token realm, a redirect or an upload to another origin', async () => {
    const plain = mockRegistry({ 'https://ghcr.io/v2/acme/relay/manifests/latest': challenge('Bearer realm="http://ghcr.io/token",service="reg"') });
    expect(await latestDigest(plain.get, 'ghcr.io', 'acme/relay', 'latest', AUTH)).toBeNull();
    expect(plain.calls.map((call) => call.url)).toEqual(['https://ghcr.io/v2/acme/relay/manifests/latest']);

    const base = 'https://reg.example/v2/a/b';
    const bearer = (ok: Route): Route => (seen) => (seen.authorization === 'Bearer tk' ? ok(seen) : challenge('Bearer realm="https://reg.example/token"')(seen));
    const redirected = mockRegistry({
      'https://reg.example/token': ({ authorization }) => (authorization === BASIC ? Response.json({ token: 'tk' }) : new Response(null, { status: 401 })),
      [`${base}/manifests/sha256:m`]: bearer(() => Response.json({ config: { digest: 'sha256:c' } })),
      [`${base}/blobs/sha256:c`]: bearer(() => new Response(null, { status: 307, headers: { location: 'https://cdn.example/blob' } })),
      'https://cdn.example/blob': () => Response.json({ config: { Env: ['RELAY_VERSION=3.14.0'] } }),
    });
    expect(await registryVersion(redirected.get, 'reg.example', 'a/b', 'sha256:m', AUTH)).toBe('3.14.0');
    expect(redirected.calls.find((call) => call.url === 'https://cdn.example/blob')?.authorization).toBeNull();

    const upload = mockRegistry({
      [`${base}/blobs/uploads/`]: (seen) => (seen.authorization === BASIC ? new Response(null, { status: 202, headers: { location: 'https://cdn.example/uploads/u' } }) : challenge('Basic realm="reg"')(seen)),
    });
    expect((await testRepositoryPush(upload.get, 'reg.example', 'a/b', AUTH)).ok).toBe(true);
    expect(upload.calls.some((call) => call.url.startsWith('https://cdn.example'))).toBe(false);
  });

  test('a link-local target, or an image name that could escape /v2/<repository>/, is never contacted', async () => {
    const none = mockRegistry({});
    for (const host of ['169.254.169.254', '[fe80::1]', '[::ffff:169.254.169.254]', '2852039166']) {
      expect(await testRegistryConnection(none.get, host, undefined, 'http')).toMatchObject({ ok: false, message: expect.stringContaining('link-local') });
    }
    for (const image of ['../../api/v2.0/projects#', 'a/b?x=1', 'a/../b', 'a/b:tag', 'A/B', '/a/b', 'x'.repeat(201)]) {
      expect(await testRepositoryPush(none.get, 'reg.example', image, AUTH), image).toMatchObject({ ok: false, status: null });
    }
    expect(await probeRegistryTag(none.get, 'localhost:5000', 'a/b', '..')).toMatchObject({ status: 'error' });
    expect(none.calls).toEqual([]);

    const hop = mockRegistry({ 'https://reg.example/v2/': () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }) });
    const realm = mockRegistry({ 'https://reg.example/v2/': challenge('Bearer realm="https://[fe80::1]/token"') });
    for (const registry of [hop, realm]) {
      expect(await testRegistryConnection(registry.get, 'reg.example')).toMatchObject({ ok: false, message: expect.stringContaining('link-local') });
      expect(registry.calls).toHaveLength(1);
    }
  });

  test('a registry answer is cut off at the size cap, and a failure never repeats the upstream body or the secret', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (controller) => { pulled++; controller.enqueue(new Uint8Array(1024 * 1024)); } });
    const huge = mockRegistry({ 'https://reg.example/v2/org/app/manifests/sha256:m': () => new Response(endless) });
    expect(await registryVersion(huge.get, 'reg.example', 'org/app', 'sha256:m')).toBeNull();
    expect(pulled).toBeLessThan(10);

    const failing = mockRegistry({ 'https://reg.example/v2/': () => new Response('upstream-SENTINEL', { status: 403 }) });
    const results = [
      await testRegistryRepositories(failing.get, 'reg.example', ['a/b'], AUTH),
      await testRegistryConnection(async () => Promise.reject(new Error(`refused ${AUTH.password}`)), 'reg.example', AUTH),
    ];
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(JSON.stringify(results)).not.toContain('SENTINEL');
  });

  test('a probe never guesses: only 404 means missing, signing in is not push access, and a slow batch keeps what finished', async () => {
    const base = 'http://localhost:5000/v2/a/b';
    const { get } = mockRegistry({
      'http://localhost:5000/v2/': () => Response.json({}),
      [`${base}/manifests/down`]: () => new Response(null, { status: 503 }),
      [`${base}/blobs/uploads/`]: () => new Response(null, { status: 403 }),
    });
    expect((await probeRegistryTag(get, 'localhost:5000', 'a/b', '0.9.0')).status).toBe('missing');
    expect((await probeRegistryTag(get, 'localhost:5000', 'a/b', 'down')).status).toBe('error');
    expect(await testRegistryRepositories(get, 'localhost:5000', ['a/b'], AUTH)).toMatchObject({ ok: false, status: 403, message: 'Cannot push to a/b' });
    // Docker records a Docker Hub image without its host, and every other registry's with it
    expect(matchesRepoDigest('org/app@sha256:a', 'Registry-1.Docker.io', 'org/app')).toBe(true);
    expect(matchesRepoDigest('org/app@sha256:a', 'ghcr.io', 'org/app')).toBe(false);

    let active = 0;
    const peak = vi.fn();
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      peak(++active);
      await new Promise(setImmediate);
      active--;
      if (!String(input).endsWith('/hung')) return digestAnswer();
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }) as typeof fetch;
    const targets = ['a', 'b', 'c', 'd', 'e', 'hung'].map((tag) => ({ id: tag, image: 'a/b', tag }));
    const results = await probeRegistryTags(slow, 'localhost:5000', targets, undefined, 'auto', 100);
    expect(results.map((result) => [result.id, result.status])).toEqual(targets.map(({ id }) => [id, id === 'hung' ? 'error' : 'exists']));
    expect(Math.max(...peak.mock.calls.map(([n]) => Number(n)))).toBe(4);
  });
});
