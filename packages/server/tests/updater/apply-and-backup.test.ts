import { existsSync, readdirSync, readFileSync, statSync, copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rename } from 'node:fs/promises';
import { expect, test, afterEach, describe } from 'vitest';
import { Updater, type UpdaterDeps } from '../../src/updater/apply';
import type { RunCommand } from '../../src/updater/commands';
import { updaterConfig, COMPOSE_VARS } from '../../src/updater/config';
import { fakeClock, relayHome, scriptedDocker, testConfig, scriptedSpawn, TOKEN, scratch } from './fixture';
import { listenApi } from '../../src/updater/http';
import { Previews } from '../../src/updater/previews';
import { ReleaseJobs } from '../../src/updater/release-jobs';
import { soakHealthy } from '../../src/updater/health';
import { backupRelay, drillBackup, restoreDatabases } from '../../src/updater/backup';

describe('apply', () => {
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

  describe('auth', () => {
    let server: Server | undefined;
    afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

    const ROUTES = [
      ['GET', '/status'],
      ['POST', '/backup'],
      ['POST', '/apply'],
      ['POST', '/restart'],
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

    test('every relay-updater route refuses a missing or wrong X-Docker-Token or X-Updater-Token before it touches Docker or the disk', async () => {
      const docker = scriptedDocker();
      const config = testConfig(relayHome());
      const updater = new Updater({ config, run: docker.run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });
      const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });
      server = await listenApi({ token: TOKEN, updater, previews, run: docker.run, projectPath: () => '/work/p-a', releases: new ReleaseJobs({ run: docker.run, spawn: scriptedSpawn().spawn, projectPath: () => '/work/p-a', worktreesRoot: () => '/work/worktrees' }) }, '127.0.0.1', 0);
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      for (const [method, path] of ROUTES) {
        for (const header of ['x-docker-token', 'x-updater-token']) {
          for (const token of [undefined, '', 'updater-secreT', 'wrong']) {
            const headers: Record<string, string> = token === undefined ? {} : { [header]: token };
            const answer = await fetch(`${base}${path}`, { method, headers, ...(method === 'POST' && { body: '{}' }) });
            expect(answer.status, `${method} ${path} with ${header} ${String(token)}`).toBe(401);
            if (token === '') expect(await answer.json()).toEqual({ ok: false, message: 'A valid X-Docker-Token is required.' });
          }
        }
      }
      // the container healthcheck's probe needs no token and reaches neither Docker nor the disk
      const health = await fetch(`${base}/healthz`);
      expect([health.status, await health.json()]).toEqual([200, { ok: true }]);
      expect(docker.calls).toEqual([]);

      for (const header of ['x-docker-token', 'x-updater-token']) {
        const status = await fetch(`${base}/status`, { headers: { [header]: TOKEN } });
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({ ok: true, busy: false });
      }

      // a malformed path is answered, and the sidecar keeps serving
      const malformed = await fetch(`${base}/previews/%E0%A4%A/exec`, { method: 'POST', headers: { 'x-updater-token': TOKEN }, body: '{}' });
      expect(malformed.status).toBe(400);
      expect((await fetch(`${base}/status`, { headers: { 'x-updater-token': TOKEN } })).status).toBe(200);
    });
  });

  describe('deploy', () => {
    const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
    const DEPLOY = join(ROOT, 'deploy');

    const composeText = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
    const dockerfile = readFileSync(join(DEPLOY, 'Dockerfile'), 'utf8');
    const runtimeStage = dockerfile.slice(dockerfile.search(/^FROM .* AS runtime$/m));

    /** The text of one top-level service block (two-space indent) of the compose file. */
    const serviceBlock = (name: string): string => new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|(?![\\s\\S]))`, 'm').exec(composeText)?.[1] ?? '';
    const relay = serviceBlock('relay');
    const docker = serviceBlock('relay-docker');

    test('the root compose file runs relay and relay-docker always-on, with the Docker socket on relay-docker alone and every interpolated variable forwarded to it', () => {
      expect(relay).not.toBe('');
      expect(docker).not.toBe('');
      expect(composeText).not.toMatch(/^\s*profiles:/m);
      expect(composeText).not.toContain('10.99.0.1');
      expect(relay).not.toContain('/var/run/docker.sock');
      expect(docker).toContain('/var/run/docker.sock:/var/run/docker.sock');
      expect(dockerfile).toMatch(/install -d -m 0700 -o relay -g relay \/home\/relay\/\.relay-v3/);
      expect(dockerfile).toMatch(/^USER relay$/m);
      expect(dockerfile).not.toMatch(/relay-sandbox|relay-agent|\bsudo\b|Option B/i);
      expect(composeText).not.toMatch(/relay-sandbox|relay-agent|\bsudo\b|Option B|UPDATER_AGENT_/i);

      // every variable the file interpolates reaches relay-docker, so an in-app `compose up` never reverts to a default
      const interpolated = [...new Set([...composeText.matchAll(/\$\{([A-Z_]+)/g)].map((m) => m[1] ?? ''))].sort();
      expect(interpolated).toEqual([...COMPOSE_VARS].sort());
      const environment = docker.slice(docker.indexOf('    environment:'), docker.indexOf('    volumes:'));
      for (const name of interpolated) expect(environment).toMatch(new RegExp(`^      ${name}: `, 'm'));
      // the sidecar's healthcheck probes its own port
      expect(docker).toContain("fetch('http://127.0.0.1:4179/healthz').then((r) => process.exit(r.ok ? 0 : 1)");
      expect(docker).toMatch(/RELAY_DOCKER_PORT: "4179"/);
    });

    test('the one runtime image carries ffmpeg/ffprobe and the unpinned ACP adapter, and is stamped with the release it was built for', () => {
      expect(runtimeStage).toMatch(/^FROM debian:bookworm-slim AS runtime$/m);
      expect(dockerfile).toMatch(/^FROM [^\n]* debian:bookworm-slim AS builder$/m);
      expect(runtimeStage).toMatch(/RELAY_TOOLS=\/opt\/relay-tools sh [^\n]*relay-setup-tools\.sh/);
      // Debian's ffmpeg package installs both ffmpeg and ffprobe
      expect(runtimeStage).toMatch(/apt-get install -y --no-install-recommends [^\n]*\bffmpeg\b/);
      expect(runtimeStage).toMatch(/npm install -g [^\n]*@agentclientprotocol\/claude-agent-acp(?=\s|$)/);
      // declared in the runtime stage (an ARG does not cross stages) and carried into the server's environment
      expect(runtimeStage).toMatch(/^ARG RELAY_VERSION=""$/m);
      expect(runtimeStage).toMatch(/^\s*RELAY_VERSION=\$\{RELAY_VERSION\}/m);

      // relay-v3 ships one Dockerfile and one compose file: these
      const listed = spawnSync('git', ['ls-files', '--', '.'], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n');
      const packaging = listed.filter((file) => /(^|\/)(Dockerfile|(docker-)?compose\.ya?ml)$/.test(file));
      expect(packaging.sort()).toEqual(['deploy/Dockerfile', 'docker-compose.yml']);
    });

    test('the runtime image drops onto a v2 host: its tools, PATH, a port-following healthcheck and the v2 entry paths', () => {
      const installs = [...runtimeStage.matchAll(/apt-get install -y --no-install-recommends ([^&]+)/g)].map((m) => m[1]).join(' ').split(/[\s\\]+/);
      for (const tool of ['python3', 'python3-pip', 'python3-venv', 'sqlite3', 'jq', 'unzip', 'build-essential', 'gh', 'ffmpeg', 'git', 'docker-ce-cli', 'procps', 'ripgrep', 'iproute2', 'chromium', 'fonts-liberation', 'fonts-dejavu-core']) {
        expect(installs).toContain(tool);
      }
      expect(runtimeStage).toMatch(/signed-by=\/etc\/apt\/keyrings\/githubcli-archive-keyring\.gpg\] https:\/\/cli\.github\.com\/packages /);
      const path = /^\s*PATH="([^"]+)"/m.exec(runtimeStage)?.[1]?.split(':');
      expect(path?.slice(0, 5)).toEqual(['/home/relay/.relay/tools/bin', '/home/relay/.relay/tools/cargo/bin', '/opt/relay-tools/node/bin', '/home/relay/.local/bin', '/home/relay/.npm-global/bin']);
      expect(path).toContain('/usr/local/bin');
      // compose sets PORT; a v2 host sets RELAY_SERVER_PORT, which a baked-in PORT would hide
      expect(runtimeStage).not.toMatch(/^\s*PORT=/m);
      expect(runtimeStage).toMatch(/^\s*CHROME_PATH=\/usr\/bin\/chromium\b/m);
      expect(runtimeStage).toMatch(/^EXPOSE 8080$/m);
      const probe = /^HEALTHCHECK [^\n]*\\\n\s*CMD (\[.*\])$/m.exec(runtimeStage)?.[1] ?? '[]';
      expect(probe).toContain("process.env.PORT || process.env.RELAY_SERVER_PORT || '8080'");
      expect(runtimeStage).toMatch(/ln -s \/app\/dist\/relay-server\.mjs \/app\/dist\/relay-server\.js\b/);
      expect(runtimeStage).toMatch(/ln -s \/app\/dist\/relay-docker\.mjs \/app\/dist\/relay-updater\.mjs\b/);
      expect(runtimeStage).toMatch(/ln -s \/app\/dist\/relay-docker\.mjs \/app\/scripts\/server\/app-updater\.mjs\b/);
    });

    const compose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
    test.skipIf(compose.status !== 0).each([['RELAY_DOCKER_TOKEN'], ['RELAY_UPDATER_TOKEN']])('Docker Compose accepts the root stack as written with %s', (tokenVar) => {
      const env = { ...process.env, [tokenVar]: 'token' };
      delete env[tokenVar === 'RELAY_DOCKER_TOKEN' ? 'RELAY_UPDATER_TOKEN' : 'RELAY_DOCKER_TOKEN'];
      const checked = spawnSync('docker', ['compose', '-f', 'docker-compose.yml', 'config', '-q'], { cwd: ROOT, encoding: 'utf8', env });
      expect(checked.stderr).toBe('');
      expect(checked.status).toBe(0);
    });

    test.skipIf(compose.status !== 0).each<[Record<string, string>, string]>([
      [{}, '8080'],
      [{ PORT: '7070' }, '7070'],
      [{ RELAY_PORT: '6060', PORT: '7070' }, '6060'],
    ])('Docker Compose hands the server, its health check and the updater one port: %o', (set, port) => {
      const env = { ...process.env, RELAY_DOCKER_TOKEN: 'token', RELAY_PORT: '', PORT: '', ...set };
      const resolved = spawnSync('docker', ['compose', '--env-file', '/dev/null', '-f', 'docker-compose.yml', 'config', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', env });
      const { services } = JSON.parse(resolved.stdout) as { services: Record<string, { environment: Record<string, string> }> };
      // the server prefers RELAY_PORT and the image's health check reads PORT, so both must say the same
      for (const name of ['relay', 'relay-docker']) expect(services[name]?.environment).toMatchObject({ PORT: port, RELAY_PORT: port });
      expect(services['relay-docker']?.environment['RELAY_DOCKER_HEALTH_URL']).toBe(`http://127.0.0.1:${port}/api/health`);
    });
  });

  describe('health', () => {
    const SOAK = { timeoutMs: 10_000, soakMs: 2_000, pollMs: 500, needed: 2 };

    test('the dual soak never passes on two healthy checks less than the soak gap apart, even at the deadline', async () => {
      const clock = fakeClock();
      const start = clock.now();
      // first healthy on the last poll before the deadline, healthy from then on
      const late = async () => clock.now() >= start + SOAK.timeoutMs - SOAK.pollMs;
      expect(await soakHealthy(late, SOAK, clock)).toBe(false);

      const times: number[] = [];
      const always = async () => (times.push(clock.now()), true);
      expect(await soakHealthy(always, SOAK, clock)).toBe(true);
      expect((times[1] ?? 0) - (times[0] ?? 0)).toBe(SOAK.soakMs);
    });
  });

  describe('updater', () => {
    let server: Server | undefined;
    afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

    /** The sidecar on a free port, running Docker commands through `docker`; answers its base URL. */
    async function sidecar(docker: ReturnType<typeof scriptedDocker>, registryDeps: Pick<UpdaterDeps, 'latestDigest' | 'latestVersion'> = { latestDigest: async () => null, latestVersion: async () => null }): Promise<string> {
      const updater = new Updater({ config: testConfig(relayHome()), run: docker.run, clock: fakeClock(), healthy: async () => true, ...registryDeps });
      const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });
      server = await listenApi({ token: TOKEN, updater, previews, run: docker.run, projectPath: () => '/work/p-a', releases: new ReleaseJobs({ run: docker.run, spawn: scriptedSpawn().spawn, projectPath: () => '/work/p-a', worktreesRoot: () => '/work/worktrees' }) }, '127.0.0.1', 0);
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    test('POST /docker-prune runs `docker system prune -f` only behind the token, and answers a failed prune as an error', async () => {
      let exit = 0;
      const docker = scriptedDocker(() => ({ code: exit, output: exit === 0 ? 'Total reclaimed space: 1.2GB\n' : 'daemon unreachable' }));
      const base = await sidecar(docker);
      const prune = (token: string) => fetch(`${base}/docker-prune`, { method: 'POST', headers: { 'x-docker-token': token } });

      expect((await prune('wrong')).status).toBe(401);
      expect(docker.calls).toEqual([]);

      const done = await prune(TOKEN);
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ ok: true, output: 'Total reclaimed space: 1.2GB' });
      expect(docker.calls).toEqual(['docker system prune -f']);

      exit = 1;
      const failed = await prune(TOKEN);
      expect(failed.status).toBe(500);
      expect(await failed.json()).toMatchObject({ ok: false, message: expect.stringContaining('daemon unreachable') });
    });

    test('POST /status forwards the body scheme to the digest and version lookups, and /status and /apply refuse an unknown scheme', async () => {
      const seen: unknown[] = [];
      const base = await sidecar(scriptedDocker(() => ''), {
        latestDigest: async (_registry, _auth, scheme) => (seen.push(scheme), 'sha256:new'),
        latestVersion: async (_registry, _digest, _auth, scheme) => (seen.push(scheme), '3.13.0'),
      });
      const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'x-docker-token': TOKEN }, body: JSON.stringify(body) });

      expect((await post('/status', { registry: 'reg.local:5000', scheme: 'https' })).status).toBe(200);
      expect(seen).toEqual(['https', 'https']);
      for (const path of ['/status', '/apply']) {
        const refused = await post(path, { scheme: 'ftp' });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({ ok: false, message: expect.stringContaining('scheme must be') });
      }
    });
  });
});

describe('backup', () => {
  test('a backup holds global.db, project icons and each project database, blobs, records and uploads, and its drill restores and checks clean', async () => {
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
  });

  test("the drill reports a backed-up database whose foreign keys do not hold", async () => {
    const home = relayHome();
    const db = new DatabaseSync(join(home, 'projects', 'p-b', 'project.db'));
    db.exec('PRAGMA foreign_keys = OFF; INSERT INTO child (id, parent_id) VALUES (9, 404)');
    db.close();

    const backup = await backupRelay(home, scratch(), 10);

    expect((await drillBackup(backup.path, scratch())).faults).toEqual([{ db: join('projects', 'p-b', 'project.db'), problem: 'foreign_key_check: 1 rows' }]);
  });

  test('a home or backup without global.db is refused, leaving earlier backups alone', async () => {
    const home = relayHome();
    const backupDir = scratch();
    const backup = await backupRelay(home, backupDir, 1);
    rmSync(join(home, 'global.db'));

    await expect(backupRelay(home, backupDir, 1)).rejects.toThrow('No global.db');
    expect(readdirSync(backupDir)).toEqual([basename(backup.path)]);

    rmSync(join(backup.path, 'global.db'));
    await expect(drillBackup(backup.path, scratch())).rejects.toThrow('No global.db');
    // the backup still holds project databases, none of which may reach the live home
    const live = join(home, 'projects', 'p-a', 'project.db');
    writeFileSync(live, 'live');
    await expect(restoreDatabases(backup.path, home)).rejects.toThrow('No global.db');
    expect(readFileSync(live, 'utf8')).toBe('live');
  });

  test('a projects folder or project database that cannot be read fails the backup instead of leaving projects out', async () => {
    const home = relayHome();
    const backupDir = scratch();
    // a link to itself: stat fails with ELOOP whoever runs the test, where a chmod would not stop root
    rmSync(join(home, 'projects', 'p-b', 'project.db'));
    symlinkSync('project.db', join(home, 'projects', 'p-b', 'project.db'));
    await expect(backupRelay(home, backupDir, 10)).rejects.toThrow('ELOOP');

    rmSync(join(home, 'projects'), { recursive: true });
    writeFileSync(join(home, 'projects'), 'not a folder');
    await expect(backupRelay(home, backupDir, 10)).rejects.toThrow('ENOTDIR');
    expect(readdirSync(backupDir)).toEqual([]);

    rmSync(join(home, 'projects'));
    expect((await backupRelay(home, backupDir, 10)).projects).toBe(0);
  });

  test('a restore whose copy fails part-way leaves the live databases and their logs as they were', async () => {
    const home = relayHome();
    const backup = await backupRelay(home, scratch(), 10);
    // the last database cannot be copied: a folder stands where the file was
    const broken = join(backup.path, 'projects', 'p-b', 'project.db');
    rmSync(broken);
    mkdirSync(broken);
    const live = ['global.db', join('projects', 'p-a', 'project.db')].flatMap((db) => [join(home, db), join(home, `${db}-wal`)]);
    for (const path of live) writeFileSync(path, 'live');

    await expect(restoreDatabases(backup.path, home)).rejects.toThrow();

    expect(live.map((path) => readFileSync(path, 'utf8'))).toEqual(live.map(() => 'live'));
    expect(existsSync(join(home, '.restore-staging'))).toBe(false);
  });

  test('a restore whose swap fails part-way puts every replaced database and its logs back', async () => {
    const home = relayHome();
    const backup = await backupRelay(home, scratch(), 10);
    const live = ['global.db', join('projects', 'p-a', 'project.db'), join('projects', 'p-b', 'project.db')].flatMap((db) => [join(home, db), join(home, `${db}-wal`)]);
    for (const path of live) writeFileSync(path, `live ${path}`);
    // the last database's staged copy cannot be moved into place
    const failing: typeof rename = async (from, to) => {
      if (String(from).endsWith(join('.restore-staging', 'projects', 'p-b', 'project.db'))) throw new Error('disk failed');
      await rename(from, to);
    };

    await expect(restoreDatabases(backup.path, home, failing)).rejects.toThrow('disk failed');

    expect(live.map((path) => readFileSync(path, 'utf8'))).toEqual(live.map((path) => `live ${path}`));
    expect(readdirSync(home).filter((name) => name.startsWith('.restore-'))).toEqual([]);
  });

  test('a custom database file is the one backed up, drilled and restored, and an older global.db beside it is left alone', async () => {
    const home = relayHome();
    const custom = join(home, 'custom.db');
    copyFileSync(join(home, 'global.db'), custom);
    writeFileSync(join(home, 'global.db'), 'stale');
    const active = readFileSync(custom);

    const backup = await backupRelay(home, scratch(), 10, undefined, 'custom.db');

    expect(existsSync(join(backup.path, 'global.db'))).toBe(false);
    expect(await drillBackup(backup.path, scratch(), 'custom.db')).toEqual({ backup: backup.path, databases: 3, faults: [] });
    const snapshot = readFileSync(join(backup.path, 'custom.db'));
    writeFileSync(custom, active.subarray(0, 10));
    expect(await restoreDatabases(backup.path, home, undefined, 'custom.db')).toBe(3);
    expect(readFileSync(custom)).toEqual(snapshot);
    expect(readFileSync(join(home, 'global.db'), 'utf8')).toBe('stale');
    await expect(backupRelay(home, scratch(), 10, undefined, join('..', 'custom.db'))).rejects.toThrow('Not a database file name');
  });
});
