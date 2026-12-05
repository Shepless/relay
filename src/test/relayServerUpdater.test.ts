import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { httpReq } from './relayServerUpdateFixture';

suite('Phase 2 & 3 — Registry Updater Sidecar, Web Push, Registry Release Recipe & Minimal Installer', function () {
  this.timeout(20000);

  test('reusable app-updater sidecar enforces X-Updater-Token, runs pull->stop->backup->up with 2-check soak, and restores DB on rollback', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const esmImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
    const updaterMod = (await esmImport(pathToFileURL(path.join(repoRoot, 'scripts', 'server', 'app-updater.mjs')).href)) as {
      pickLatestSemverTag: (tags: string[]) => string | null;
      createUpdaterConfig: (env?: Record<string, string>) => Record<string, unknown>;
      verifyUpdaterToken: (req: { headers: Record<string, string> }, expected: string) => { ok: boolean; status?: number };
      backupRelayDatabases: (opts: Record<string, unknown>) => Promise<{ skipped: boolean; root: string | null; backupPath: string | null; count: number }>;
      restoreRelayDatabases: (opts: Record<string, unknown>) => { restored: number; from: string | null };
      createUpdaterController: (
        cfg: Record<string, unknown>,
        deps: {
          runCmd: (cmd: string, args: string[]) => Promise<string>;
          fetchImpl: typeof fetch;
          backupFn?: (opts: Record<string, unknown>) => Promise<{ skipped: boolean; root: string | null; backupPath: string | null; count: number }>;
          restoreFn?: (opts: Record<string, unknown>) => { restored: number; from: string | null };
        },
      ) => {
        getStatus: () => Promise<{ updateAvailable: boolean; latestTag: string | null }>;
        applyUpdate: () => Promise<{ ok: boolean; status: number; rolledBack?: boolean; rolledBackHealthy?: boolean; message: string }>;
        startUpdateAsync: () => { accepted: boolean; status: number; message: string };
        waitForActive: () => Promise<unknown> | null;
      };
      startUpdaterServer: (
        cfg: Record<string, unknown>,
        deps: { runCmd: (cmd: string, args: string[]) => Promise<string>; fetchImpl: typeof fetch },
      ) => Promise<{ port: number; close: () => Promise<void> }>;
    };

    assert.equal(updaterMod.pickLatestSemverTag(['latest', 'v2.1.9', 'v2.1.12', 'v2.1.11', 'beta']), 'v2.1.12');
    assert.equal(updaterMod.pickLatestSemverTag(['latest', 'dev']), null);

    // Token auth helper checks
    assert.deepEqual(updaterMod.verifyUpdaterToken({ headers: {} }, 'tok-secret').status, 401);
    assert.deepEqual(updaterMod.verifyUpdaterToken({ headers: { 'x-updater-token': 'wrong' } }, 'tok-secret').status, 403);
    assert.equal(updaterMod.verifyUpdaterToken({ headers: { 'x-updater-token': 'tok-secret' } }, 'tok-secret').ok, true);

    const cmds: string[] = [];
    let currentImageId = 'sha256:old-img-id';
    let currentDigest = 'sha256:old-digest';
    let healthResponses: { status: number; ok: boolean }[] = [{ status: 200, ok: true }];
    let healthChecks = 0;
    let backupCalls = 0;
    let restoreCalls = 0;

    const cfg = updaterMod.createUpdaterConfig({
      UPDATER_REGISTRY: '10.99.0.1:5000',
      UPDATER_IMAGE: 'shepless/relay',
      UPDATER_SERVICE: 'relay-server',
      UPDATER_COMPOSE_FILE: '/opt/relay/docker-compose.yml',
      UPDATER_HEALTH_URL: 'http://127.0.0.1:4170/api/health',
      UPDATER_HEALTH_TIMEOUT_SEC: '1',
      UPDATER_HEALTH_SOAK_MS: '15',
      UPDATER_HEALTH_POLL_MS: '10',
      UPDATER_HEALTH_CONSECUTIVE: '2',
      UPDATER_SQLITE_PROJECTS_DIR: '/tmp/mock-projects',
      UPDATER_TOKEN: 'tok-secret',
    });
    cfg.healthTimeoutMs = 200;

    const ctrl = updaterMod.createUpdaterController(cfg, {
      runCmd: async (cmd, args) => {
        cmds.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'docker' && args[0] === 'inspect') {
          return currentImageId;
        }
        if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
          return JSON.stringify([`10.99.0.1:5000/shepless/relay@${currentDigest}`]);
        }
        if (cmd === 'docker' && args[0] === 'compose' && args.includes('pull')) {
          currentImageId = 'sha256:new-img-id';
          currentDigest = 'sha256:new-digest';
        }
        return '';
      },
      backupFn: async () => {
        backupCalls++;
        cmds.push('backup:sqlite');
        return { skipped: false, root: '/tmp/bak', backupPath: '/tmp/bak/20261202-000000', count: 1 };
      },
      restoreFn: () => {
        restoreCalls++;
        cmds.push('restore:sqlite');
        // Restoring the DB allows the rolled-back container to pass the 2-check soak
        healthResponses = [
          { status: 200, ok: true },
          { status: 200, ok: true },
        ];
        return { restored: 1, from: '/tmp/bak/20261202-000000' };
      },
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s.includes('/api/health')) {
          healthChecks++;
          const next = healthResponses.length > 1 ? (healthResponses.shift() as { status: number; ok: boolean }) : (healthResponses[0] ?? { status: 503, ok: false });
          return new Response(JSON.stringify({ ok: next.ok }), { status: next.status });
        }
        if (s.includes('/manifests/')) {
          return new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:new-digest' } });
        }
        return new Response(JSON.stringify({ tags: ['latest', 'v2.2.0'] }), { status: 200 });
      }) as typeof fetch,
    });

    const st = await ctrl.getStatus();
    assert.equal(st.updateAvailable, true);
    assert.equal(st.latestTag, 'v2.2.0');

    // 1. Async 202 trigger runs pull -> stop -> backup -> up with 2-check stability soak (and NO daemon-wide prune)
    healthResponses = [
      { status: 200, ok: true },
      { status: 503, ok: false },
      { status: 200, ok: true },
      { status: 200, ok: true },
    ];
    healthChecks = 0;
    const started = ctrl.startUpdateAsync();
    assert.equal(started.accepted, true);
    assert.equal(started.status, 202);
    await ctrl.waitForActive();
    assert.equal(backupCalls, 1);
    assert.ok(healthChecks >= 4, 'required 2 consecutive healthy checks after transient 503');
    const pullIdx = cmds.findIndex((c) => c.includes('compose -f /opt/relay/docker-compose.yml pull relay-server'));
    const stopIdx = cmds.findIndex((c) => c.includes('compose -f /opt/relay/docker-compose.yml stop relay-server'));
    const bakIdx = cmds.findIndex((c) => c === 'backup:sqlite');
    const upIdx = cmds.findIndex((c) => c.includes('compose -f /opt/relay/docker-compose.yml up -d'));
    assert.ok(pullIdx >= 0 && stopIdx > pullIdx && bakIdx > stopIdx && upIdx > bakIdx, 'ordered pull -> stop -> backup -> up');
    assert.ok(!cmds.some((c) => c.includes('image prune')), 'never runs daemon-wide docker image prune');

    // 2. Unhealthy update -> rolls back image AND runs restoreRelayDatabases when rolled-back container fails initial health
    cmds.length = 0;
    currentImageId = 'sha256:good-prev-id';
    currentDigest = 'sha256:old-digest';
    healthResponses = [{ status: 503, ok: false }];
    const failRes = await ctrl.applyUpdate();
    assert.equal(failRes.ok, false);
    assert.equal(failRes.rolledBack, true);
    assert.equal(failRes.rolledBackHealthy, true);
    assert.equal(restoreCalls, 1);
    assert.ok(cmds.some((c) => c === 'docker tag sha256:good-prev-id 10.99.0.1:5000/shepless/relay:latest'));
    assert.ok(cmds.includes('restore:sqlite'), 'invoked SQLite rollback restore');

    // 3. Live HTTP sidecar enforces X-Updater-Token (401/403/202)
    const srvCfg = updaterMod.createUpdaterConfig({
      UPDATER_HOST: '127.0.0.1',
      UPDATER_PORT: '0',
      UPDATER_TOKEN: 'live-secret',
      UPDATER_HEALTH_URL: 'http://127.0.0.1:4170/api/health',
      UPDATER_HEALTH_TIMEOUT_SEC: '1',
      UPDATER_HEALTH_SOAK_MS: '5',
      UPDATER_HEALTH_CONSECUTIVE: '1',
    });
    const updaterSrv = await updaterMod.startUpdaterServer(srvCfg, {
      runCmd: async () => 'sha256:ok',
      fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
    });
    try {
      const noTok = await httpReq(`http://127.0.0.1:${updaterSrv.port}/apply`, 'POST');
      assert.equal(noTok.status, 401);
      const badTok = await httpReq(`http://127.0.0.1:${updaterSrv.port}/apply`, 'POST', { 'X-Updater-Token': 'nope' });
      assert.equal(badTok.status, 403);
      const goodTok = await httpReq(`http://127.0.0.1:${updaterSrv.port}/apply`, 'POST', { 'X-Updater-Token': 'live-secret' });
      assert.equal(goodTok.status, 202);
    } finally {
      await updaterSrv.close();
    }

    // 4. Real filesystem backupRelayDatabases + restoreRelayDatabases (fallback + WAL/SHM cleanup)
    const tmpBak = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-upd-bak-'));
    try {
      const projectsDir = path.join(tmpBak, 'projects');
      const p1Dir = path.join(projectsDir, 'proj1');
      fs.mkdirSync(p1Dir, { recursive: true });
      fs.writeFileSync(path.join(p1Dir, 'relay.db'), 'v1-db-bytes');
      const fallbackDir = path.join(tmpBak, 'fallback');
      const bakRes = await updaterMod.backupRelayDatabases({
        projectsDir,
        backupDir: path.join(tmpBak, 'unwritable-file-target'),
        fallbackDir,
        runCmd: async (_cmd: string, args: string[]) => {
          const m = /\.backup '(.+)'$/.exec(args[2] ?? '');
          if (m) {
            fs.copyFileSync(args[0], m[1]);
          }
          return '';
        },
      });
      assert.equal(bakRes.skipped, false);
      assert.equal(bakRes.count, 1);

      // Mutate DB and leave stale WAL/SHM, then restore
      fs.writeFileSync(path.join(p1Dir, 'relay.db'), 'corrupt-v2-bytes');
      fs.writeFileSync(path.join(p1Dir, 'relay.db-wal'), 'stale-wal');
      fs.writeFileSync(path.join(p1Dir, 'relay.db-shm'), 'stale-shm');
      const rest = updaterMod.restoreRelayDatabases({ projectsDir, backupPath: bakRes.backupPath });
      assert.equal(rest.restored, 1);
      assert.equal(fs.readFileSync(path.join(p1Dir, 'relay.db'), 'utf8'), 'v1-db-bytes');
      assert.equal(fs.existsSync(path.join(p1Dir, 'relay.db-wal')), false);
      assert.equal(fs.existsSync(path.join(p1Dir, 'relay.db-shm')), false);
    } finally {
      fs.rmSync(tmpBak, { recursive: true, force: true });
    }
  });

  test('app-updater POST /restart enforces token auth, stops/starts without pulling, and runs 2-check health soak', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-restart-test-'));
    const esmImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
    const updaterMod = (await esmImport(pathToFileURL(path.resolve(__dirname, '..', '..', 'scripts', 'server', 'app-updater.mjs')).href)) as {
      startUpdaterServer(config: Record<string, unknown>, deps: Record<string, unknown>): Promise<{ port: number; close(): Promise<void> }>;
    };
    const commands: string[] = [];
    let healthChecks = 0;
    const updater = await updaterMod.startUpdaterServer(
      {
        host: '127.0.0.1',
        port: 0,
        token: 'restart-secret',
        registry: '10.99.0.1:5000',
        image: 'shepless/relay',
        tag: 'latest',
        fullImage: '10.99.0.1:5000/shepless/relay:latest',
        composeFile: path.join(tmp, 'docker-compose.yml'),
        service: 'relay-server',
        container: 'relay-server',
        healthUrl: 'http://127.0.0.1:4170/api/health',
        healthTimeoutMs: 2000,
        healthSoakMs: 25,
        healthPollMs: 15,
        healthConsecutive: 2,
      },
      {
        runCmd: async (cmd: string, args: string[]) => {
          commands.push(`${cmd} ${args.join(' ')}`);
          return { stdout: '', stderr: '' };
        },
        fetchImpl: async () => {
          healthChecks++;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    );

    try {
      const noToken = await httpReq(`http://127.0.0.1:${updater.port}/restart`, 'POST');
      assert.equal(noToken.status, 401);

      const restarted = await httpReq(`http://127.0.0.1:${updater.port}/restart?sync=1`, 'POST', {
        'X-Updater-Token': 'restart-secret',
      });
      assert.equal(restarted.status, 200);
      const parsed = JSON.parse(restarted.body) as { ok: boolean; message: string };
      assert.equal(parsed.ok, true);
      assert.match(parsed.message, /Restarted and healthy/);
      assert.ok(commands.some((c) => c.includes('stop relay-server')), 'stops service cleanly');
      assert.ok(commands.some((c) => c.includes('up -d --no-deps --pull never relay-server')), 'starts without pulling');
      assert.ok(healthChecks >= 2, 'runs 2-check health soak');
    } finally {
      await updater.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
