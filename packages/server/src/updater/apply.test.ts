import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { Updater } from './apply';
import { fakeClock, relayHome, scriptedDocker, testConfig } from './fixture';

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
async function failedUpdate(oldHealthy: (globalDb: string) => boolean) {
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

  expect(updater.startApply().status).toBe(202);
  expect(updater.startApply().status).toBe(409);
  const outcome = await updater.settled();
  return { outcome, docker, globalDb, backups: readdirSync(config.backupDir) };
}

test('an update whose new image fails the dual health soak is rolled back to the previous image automatically', async () => {
  const { outcome, docker, backups } = await failedUpdate(() => true);

  expect(outcome).toMatchObject({ ok: false, rolledBack: true, rolledBackHealthy: true });
  const compose = docker.calls.filter((call) => call.startsWith('docker compose') || call.startsWith('docker tag')).map((call) => call.replace(/^docker compose -f \S+ /, ''));
  expect(compose).toEqual([
    'pull relay',
    'stop relay',
    'up -d --no-deps relay',
    'docker tag sha256:old 10.99.0.1:5000/shepless/relay:latest',
    'up -d --no-deps --pull never relay',
  ]);
  // the cold backup was taken while Relay was stopped, before the new image started
  expect(backups).toHaveLength(1);
});

test('when the previous image is unhealthy on the migrated databases, the rollback restores them from the update backup', async () => {
  const { outcome, globalDb } = await failedUpdate((db) => !tables(db).includes('migrated'));

  expect(outcome).toMatchObject({ ok: false, rolledBack: true, rolledBackHealthy: true });
  expect(tables(globalDb)).toEqual(['child', 'parent']);
});

test('status answers the real version of the newest image, asked once per digest it sees, and null digest means no version asked', async () => {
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
    latestVersion: async (asking) => (asked.push(asking), versions[asking] ?? null),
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
  expect(asked).toEqual(['sha256:new', 'sha256:newer', 'sha256:newer']);
});
