import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { Updater } from './apply';
import type { RunCommand } from './commands';
import { updaterConfig } from './config';
import { fakeClock, relayHome, scriptedDocker, testConfig } from './fixture';

/** The pull, tag and Compose calls a job made, Compose ones without their `docker compose -f <file>` prefix. */
const composeCalls = (calls: readonly string[]): string[] =>
  calls.filter((call) => /^docker (compose|tag|pull) /.test(call)).map((call) => call.replace(/^docker compose -f \S+ /, ''));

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
  let running: 'old' | 'new' | null = 'old';
  let previousTagged = false;
  let newChecks = 0;
  const docker = scriptedDocker((args) => {
    const line = args.join(' ');
    if (line.startsWith('inspect')) return 'sha256:old';
    if (line.startsWith('tag sha256:old')) previousTagged = true;
    if (line.includes(' stop ')) running = null;
    if (line.includes(' up ')) {
      running = previousTagged ? 'old' : 'new';
      if (running === 'new') migrate(globalDb);
    }
    return '';
  });
  const healthy = async () => (running === 'new' ? ++newChecks === 1 : running === 'old' && oldHealthy(globalDb));
  const updater = new Updater({ config, run: docker.run, clock: fakeClock(), healthy, latestDigest: async () => null, latestVersion: async () => null });

  expect(updater.startApply(undefined, registry).status).toBe(202);
  expect(updater.startApply().status).toBe(409);
  const outcome = await updater.settled();
  return { outcome, docker, globalDb, backups: readdirSync(config.backupDir) };
}

test('an update whose new image fails the dual health soak is rolled back to the previous image automatically', async () => {
  const { outcome, docker, backups } = await failedUpdate(() => true);

  expect(outcome).toMatchObject({ ok: false, rolledBack: true, rolledBackHealthy: true });
  expect(composeCalls(docker.calls)).toEqual([
    'docker pull docker.io/shepless/relay:latest',
    'stop relay',
    'up -d --no-deps --pull never relay',
    'docker tag sha256:old docker.io/shepless/relay:latest',
    'up -d --no-deps --pull never relay',
  ]);
  // the cold backup was taken while Relay was stopped, before the new image started
  expect(backups).toHaveLength(1);
});

test('an update from another registry pulls from it and tags the image onto the configured name before Relay stops, and still rolls back', async () => {
  const { outcome, docker } = await failedUpdate(() => true, 'ghcr.io');

  expect(outcome).toMatchObject({ ok: false, rolledBack: true, rolledBackHealthy: true });
  expect(composeCalls(docker.calls)).toEqual([
    'docker pull ghcr.io/shepless/relay:latest',
    'docker tag ghcr.io/shepless/relay:latest docker.io/shepless/relay:latest',
    'stop relay',
    'up -d --no-deps --pull never relay',
    'docker tag sha256:old docker.io/shepless/relay:latest',
    'up -d --no-deps --pull never relay',
  ]);
});

test('when the previous image is unhealthy on the migrated databases, the rollback restores them from the update backup', async () => {
  const { outcome, globalDb } = await failedUpdate((db) => !tables(db).includes('migrated'));

  expect(outcome).toMatchObject({ ok: false, rolledBack: true, rolledBackHealthy: true });
  expect(tables(globalDb)).toEqual(['child', 'parent']);
});

test('an update is refused, with nothing pulled or stopped, when the running image cannot be read', async () => {
  const docker = scriptedDocker((args) => (args[0] === 'inspect' ? { code: 1, output: 'No such container: relay' } : ''));
  const updater = new Updater({ config: testConfig(relayHome()), run: docker.run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });

  updater.startApply();

  expect(await updater.settled()).toMatchObject({ ok: false, rolledBack: false, message: expect.stringContaining('Update refused') });
  expect(composeCalls(docker.calls)).toEqual([]);
});

test('an unwritable backup folder refuses the update with no image pulled or retagged and Relay still up', async () => {
  const home = relayHome();
  // a folder cannot be made under a file, whoever runs the test
  const config = { ...testConfig(home), backupDir: join(home, 'global.db', 'backups') };
  const docker = scriptedDocker(() => 'sha256:old');
  const updater = new Updater({ config, run: docker.run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });

  updater.startApply(undefined, 'ghcr.io');

  expect(await updater.settled()).toMatchObject({ ok: false, rolledBack: false, message: expect.stringContaining('Backup folder not writable') });
  expect(composeCalls(docker.calls)).toEqual([]);
});

test('status answers the real version of the newest image, asked once per registry and digest it sees, and null digest means no version asked', async () => {
  const asked: string[] = [];
  const versions: Record<string, string | null> = { 'sha256:new': '3.13.0', 'sha256:newer': null };
  const docker = scriptedDocker(() => '');
  let digest: string | null = 'sha256:new';
  const updater = new Updater({
    config: testConfig(relayHome()),
    run: docker.run,
    clock: fakeClock(),
    healthy: async () => true,
    latestDigest: async () => digest,
    latestVersion: async (_registry, asking) => (asked.push(asking), versions[asking] ?? null),
  });

  expect(await updater.status()).toMatchObject({ latestDigest: 'sha256:new', latestVersion: '3.13.0', updateAvailable: true });
  expect(await updater.status()).toMatchObject({ latestVersion: '3.13.0' });
  digest = null;
  expect(await updater.status()).toMatchObject({ latestDigest: null, latestVersion: null, updateAvailable: false });
  // an unanswered registry is not remembered: the next look asks again, and the next digest replaces the kept one
  digest = 'sha256:newer';
  expect(await updater.status()).toMatchObject({ latestVersion: null });
  versions['sha256:newer'] = '3.14.0';
  expect(await updater.status()).toMatchObject({ latestVersion: '3.14.0' });
  expect(await updater.status()).toMatchObject({ latestVersion: '3.14.0' });
  // the same digest read from another registry is asked again there
  expect(await updater.status(undefined, 'ghcr.io')).toMatchObject({ image: 'ghcr.io/shepless/relay:latest', latestVersion: '3.14.0' });
  expect(asked).toEqual(['sha256:new', 'sha256:newer', 'sha256:newer', 'sha256:newer']);
});

test.each([
  ['Docker Hub\'s bare', 'shepless/relay@sha256:hub'],
  ['a registry host\'s', 'ghcr.io/shepless/relay@sha256:hub'],
])('status finds the running image among %s RepoDigests, so no update is offered once it runs the latest', async (_kind, repoDigest) => {
  const asked: string[] = [];
  const docker = scriptedDocker((args) => (args[0] === 'inspect' ? 'sha256:img' : JSON.stringify(['other/image@sha256:x', 'shepless/relay@sha256:older', repoDigest])));
  const updater = new Updater({
    config: testConfig(relayHome()),
    run: docker.run,
    clock: fakeClock(),
    healthy: async () => true,
    latestDigest: async (registry) => (asked.push(registry), 'sha256:hub'),
    latestVersion: async () => null,
  });

  expect(await updater.status(undefined, 'ghcr.io')).toMatchObject({ runningDigest: 'sha256:hub', latestDigest: 'sha256:hub', updateAvailable: false });
  expect(asked).toEqual(['ghcr.io']);
});

test.each([0, 1])('an update with credentials pulls through a 0600 DOCKER_CONFIG that is removed afterwards (pull exit %i), and no secret reaches the outcome', async (pullCode) => {
  const auth = { username: 'me', password: 's3cret-pw' };
  const encoded = Buffer.from('me:s3cret-pw').toString('base64');
  const docker = scriptedDocker((args) => (args[0] === 'inspect' ? 'sha256:old' : ''));
  let pulled: { dir: string; mode: number; auths: unknown } | undefined;
  const run: RunCommand = async (cmd, args, ms, extraEnv) => {
    if (!args.includes('pull')) return docker.run(cmd, args, ms);
    const dir = extraEnv?.['DOCKER_CONFIG'] ?? '';
    const file = join(dir, 'config.json');
    pulled = { dir, mode: statSync(file).mode & 0o777, auths: (JSON.parse(readFileSync(file, 'utf8')) as { auths: unknown }).auths };
    return { code: pullCode, output: `pull with ${encoded} / s3cret-pw` };
  };
  const config = { ...testConfig(relayHome()), registry: 'docker.io' };
  const updater = new Updater({ config, run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });

  expect(updater.startApply(auth).status).toBe(202);
  const outcome = await updater.settled();

  expect(pulled).toMatchObject({ mode: 0o600, auths: { 'https://index.docker.io/v1/': { auth: encoded } } });
  expect(existsSync(pulled!.dir)).toBe(false);
  expect(outcome?.ok).toBe(pullCode === 0);
  for (const secret of ['s3cret-pw', encoded]) expect(outcome?.message).not.toContain(secret);
  if (pullCode !== 0) expect(outcome?.message).toContain('pull with *** / ***');
});

test('the sidecar config reads RELAY_DOCKER_* first, then the legacy names, and defaults to docker.io, relay-docker and no env file', () => {
  expect(updaterConfig({})).toMatchObject({ registry: 'docker.io', selfService: 'relay-docker', envFile: '', token: '' });
  const legacy = { UPDATER_TOKEN: 'old', RELAY_UPDATER_TOKEN: 'older', UPDATER_REGISTRY: 'https://ghcr.io/', UPDATER_PORT: '9', UPDATER_ENV_FILE: '/etc/relay/server.env', UPDATER_SELF_SERVICE: 'relay-updater' };
  expect(updaterConfig(legacy)).toMatchObject({ token: 'old', registry: 'ghcr.io', port: 9, envFile: '/etc/relay/server.env', selfService: 'relay-updater' });
  expect(updaterConfig({ RELAY_UPDATER_TOKEN: 'older' }).token).toBe('older');
  expect(updaterConfig({ ...legacy, RELAY_DOCKER_TOKEN: 'new', RELAY_DOCKER_PORT: '7', RELAY_DOCKER_ENV_FILE: ' ' })).toMatchObject({ token: 'new', port: 7, envFile: '/etc/relay/server.env' });
});

test.each([
  ['no env file bind-mounts only the socket and compose directory', '', ['/var/run/docker.sock', '/opt/relay']],
  ['an env file is bind-mounted too', '/etc/relay/server.env', ['/var/run/docker.sock', '/opt/relay', '/etc/relay/server.env']],
])('recreating the sidecar on the new image: %s', async (_name, envFile, mounted) => {
  const docker = scriptedDocker((args) => (args[0] === 'inspect' ? (args.includes('relay-docker') ? 'sha256:old' : 'sha256:new') : ''));
  const config = { ...testConfig(relayHome()), envFile };
  const updater = new Updater({ config, run: docker.run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });

  expect(updater.startApply().status).toBe(202);
  const outcome = await updater.settled();

  expect(outcome?.message).toContain('relay-docker is being recreated');
  const recreate = docker.calls.find((call) => call.startsWith('docker run '))!;
  expect([...recreate.matchAll(/-v (\S+):\S+:ro/g)].map((m) => m[1])).toEqual(mounted);
  expect(recreate).toContain('up -d --no-deps --pull never relay-docker');
});
