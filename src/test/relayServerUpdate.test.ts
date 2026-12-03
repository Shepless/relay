import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GitRunner } from '../runtime/git/Git';
import { dryRun, findRecipe, registryBuildPushCommand, runsLine } from '../runtime/release/recipe';
import { startRelayServer } from '../server/server';
import { buildVapidAuthHeader, createWebPushManager, encryptPushPayload, generateVapidKeys, loadOrCreateVapidKeys } from '../server/webPush';

function httpReq(
  url: string,
  method: 'GET' | 'POST' = 'GET',
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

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

  test('VAPID Web Push generates keys, encrypts aes128gcm payloads, sends, and prunes 410 subscriptions', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-push-test-'));
    try {
      const k1 = loadOrCreateVapidKeys(tmp);
      const k2 = loadOrCreateVapidKeys(tmp);
      assert.deepEqual(k1, k2, 'VAPID keys persisted across loads');

      const auth = buildVapidAuthHeader('https://push.example.com/sub/1', k1, 'mailto:owner@example.com', 1_800_000_000);
      assert.match(auth, /^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+, k=[A-Za-z0-9_-]+$/);

      const clientEcdh = createECDH('prime256v1');
      const uaPub = clientEcdh.generateKeys().toString('base64url');
      const authSecret = randomBytes(16).toString('base64url');
      const encrypted = encryptPushPayload(JSON.stringify({ title: 'Relay', body: 'Question ready' }), uaPub, authSecret);
      assert.ok(encrypted.length > 102);
      assert.equal(encrypted.readUInt32BE(16), 4096);
      assert.equal(encrypted[20], 65);

      const mgr = createWebPushManager(tmp, {
        fetchImpl: (async (url: string | URL) => new Response(null, { status: String(url).includes('gone') ? 410 : 201 })) as typeof fetch,
      });
      assert.equal(mgr.subscribe({ endpoint: 'https://push.example.com/ok', keys: { p256dh: uaPub, auth: authSecret } }).ok, true);
      assert.equal(mgr.subscribe({ endpoint: 'https://push.example.com/gone', keys: { p256dh: uaPub, auth: authSecret } }).ok, true);
      assert.equal(mgr.list().length, 2);

      const res = await mgr.sendAll({ title: 'Needs you', body: 'Approve slice' });
      assert.deepEqual(res, { sent: 1, removed: 1, failed: 0 });
      assert.equal(mgr.list().length, 1);
      assert.equal(mgr.list()[0].endpoint, 'https://push.example.com/ok');

      assert.notEqual(generateVapidKeys().publicKey, k1.publicKey);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('server exposes versioned network-first /sw.js, /api/push/*, /api/server/status & proxies POST /api/server/update', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-p3-'));
    const relayHome = path.join(tmp, 'home');
    fs.mkdirSync(path.join(tmp, 'dist', 'app'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'resources'), { recursive: true });
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '2.1.11' }));

    let applyCalls = 0;
    let seenUpdaterToken = '';
    const srv = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmp,
      relayHome,
      updaterUrl: 'http://127.0.0.1:4179',
      updaterToken: 'shared-upd-token',
      spawnEngines: false,
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        const s = String(url);
        if (s.endsWith('/status')) {
          return new Response(JSON.stringify({ ok: true, updateAvailable: true, latestTag: 'v2.2.0', busy: false }), { status: 200 });
        }
        if (s.endsWith('/apply') && init?.method === 'POST') {
          applyCalls++;
          const h = (init.headers ?? {}) as Record<string, string>;
          seenUpdaterToken = h['X-Updater-Token'] ?? h['x-updater-token'] ?? '';
          return new Response(JSON.stringify({ ok: true, accepted: true, message: 'Update started.' }), { status: 202 });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
      log: () => undefined,
    });

    try {
      const sw = await httpReq(`http://127.0.0.1:${srv.port}/sw.js`);
      assert.equal(sw.status, 200);
      assert.match(sw.body, /relay-shell-2\.1\.11/);
      assert.match(sw.body, /addEventListener\('push'/);

      const boot = await httpReq(`http://127.0.0.1:${srv.port}/all?open=settings`);
      assert.equal(boot.status, 200);
      assert.match(boot.body, /&quot;open&quot;:&quot;settings&quot;/);

      const st = await httpReq(`http://127.0.0.1:${srv.port}/api/server/status`);
      const stJson = JSON.parse(st.body) as { updateAvailable: boolean; latestTag: string };
      assert.equal(stJson.updateAvailable, true);
      assert.equal(stJson.latestTag, 'v2.2.0');

      const denied = await httpReq(`http://127.0.0.1:${srv.port}/api/server/update`, 'POST');
      assert.equal(denied.status, 403);

      const ok = await httpReq(`http://127.0.0.1:${srv.port}/api/server/update`, 'POST', { 'X-Relay-Action': '1' });
      assert.equal(ok.status, 202);
      assert.equal(applyCalls, 1);
      assert.equal(seenUpdaterToken, 'shared-upd-token');

      const pushKey = await httpReq(`http://127.0.0.1:${srv.port}/api/push/key`);
      assert.equal(pushKey.status, 200);
      assert.ok((JSON.parse(pushKey.body) as { publicKey: string }).publicKey.length > 40);
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('/api/health returns 503 { ok: false } when spawned project engines are not ready and 200 { ok: true } once ready', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-health-'));
    const relayHome = path.join(tmp, 'home');
    const projRoot = path.join(tmp, 'proj-h');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(projRoot, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '2.1.11' }));

    const delayedEngine = path.join(tmp, 'delayed-engine.js');
    fs.writeFileSync(
      delayedEngine,
      [
        'process.on("message", (msg) => {',
        '  if (msg && msg.type === "quit") process.exit(0);',
        '});',
        'setTimeout(() => process.send && process.send({ type: "engine", state: "ready" }), 250);',
      ].join('\n'),
    );

    const srv = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmp,
      engineEntry: delayedEngine,
      relayHome,
      spawnEngines: true,
      log: () => undefined,
    });
    try {
      // 0 projects -> healthy 200
      const zero = await httpReq(`http://127.0.0.1:${srv.port}/api/health`);
      assert.equal(zero.status, 200);
      assert.equal((JSON.parse(zero.body) as { ok: boolean }).ok, true);

      // Register a project -> engine not ready yet -> 503 { ok: false }
      const added = srv.addProjectFolder(projRoot);
      assert.equal(added.ok, true);
      const starting = await httpReq(`http://127.0.0.1:${srv.port}/api/health`);
      assert.equal(starting.status, 503);
      assert.equal((JSON.parse(starting.body) as { ok: boolean }).ok, false);

      // Wait for engine to report ready -> 200 { ok: true }
      const deadline = Date.now() + 4000;
      let status = 503;
      while (status !== 200 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
        const res = await httpReq(`http://127.0.0.1:${srv.port}/api/health`);
        status = res.status;
      }
      assert.equal(status, 200);
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('registry release recipe auto-discovers Dockerfile when RELAY_REGISTRY is set and builds exact docker push commands', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reg-recipe-'));
    const git: GitRunner = { run: async () => ({ code: 0, stdout: '', stderr: '' }) };
    const prevReg = process.env.RELAY_REGISTRY;
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: '@shepless/iptv', version: '1.4.0' }));
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), 'FROM node:22-slim\n');

    try {
      process.env.RELAY_REGISTRY = '10.99.0.1:5000';
      const found = await findRecipe(git, tmp);
      assert.ok(found);
      assert.equal(found.recipe.kind, 'registry');
      assert.deepEqual(found.recipe, { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/iptv', dockerfile: 'Dockerfile' });

      const line = await runsLine(git, tmp, found.recipe, 'v1.4.0');
      assert.match(line, /10\.99\.0\.1:5000\/shepless\/iptv:v1\.4\.0/);

      const proved = await dryRun(git, tmp, found.recipe, 'v1.4.0');
      assert.ok(proved.proven.some((p) => p.includes('Dockerfile is in the project')));

      const pushCmd = registryBuildPushCommand(found.recipe, 'v1.4.0');
      assert.match(
        pushCmd,
        /docker build -f 'Dockerfile' --build-arg 'RELAY_VERSION=v1\.4\.0' --build-arg 'BUILDKIT_INLINE_CACHE=1' --cache-from '10\.99\.0\.1:5000\/shepless\/iptv:latest' -t '10\.99\.0\.1:5000\/shepless\/iptv:v1\.4\.0' -t '10\.99\.0\.1:5000\/shepless\/iptv:latest' \./,
      );
      assert.match(pushCmd, /docker push '10\.99\.0\.1:5000\/shepless\/iptv:v1\.4\.0'/);
      assert.match(pushCmd, /docker push '10\.99\.0\.1:5000\/shepless\/iptv:latest'/);
    } finally {
      if (prevReg === undefined) {
        delete process.env.RELAY_REGISTRY;
      } else {
        process.env.RELAY_REGISTRY = prevReg;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('minimal install-server.sh passes syntax check, sets boot.autostart, strips Watchtower, and renders valid cloud-init & registry-compose', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const installer = path.join(repoRoot, 'scripts', 'install-server.sh');
    execFileSync('bash', ['-n', installer]);
    const installerSrc = fs.readFileSync(installer, 'utf8');
    assert.match(installerSrc, /boot\.autostart=true/);

    const dryOut = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-inst-dry-'));
    try {
      execFileSync('bash', [
        installer,
        '--cf-team-domain',
        'shep.cloudflareaccess.com',
        '--cf-audience',
        'aud-xyz',
        '--cf-emails',
        'owner@example.com',
        '--preview-host',
        'preview.example.com',
        '--dry-run',
        dryOut,
      ]);
      const cloudInit = fs.readFileSync(path.join(dryOut, 'cloud-init.yaml'), 'utf8');
      assert.ok(!/__[A-Z_]+__/.test(cloudInit), 'all cloud-init placeholders replaced');
      assert.match(cloudInit, /RELAY_VAPID_SUBJECT=mailto:owner@example\.com/);
      assert.match(cloudInit, /DOCKER_GID=/);
      assert.match(installerSrc, /docker-compose\.server\.yml/);
      assert.ok(!/docker push[^\n]*\|\|\s*true/.test(installerSrc), 'registry push failure is never silently ignored');

      const compose = fs.readFileSync(path.join(dryOut, 'registry-compose.yml'), 'utf8');
      assert.ok(!compose.includes('watchtower'), 'no Watchtower service');
      assert.match(compose, /10\.99\.0\.1}:5000:5000/);
      assert.match(compose, /127\.0\.0\.1:5000:5000/);
    } finally {
      fs.rmSync(dryOut, { recursive: true, force: true });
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

  test('server exposes VM telemetry, proxies POST /api/server/restart, and lists/restores pre-migration store backups', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-ops-'));
    const installRoot = path.join(tmp, 'install');
    const relayHome = path.join(tmp, 'relay-home');
    const projRoot = path.join(tmp, 'proj-alpha');
    fs.mkdirSync(path.join(installRoot, 'dist', 'app'), { recursive: true });
    fs.writeFileSync(path.join(installRoot, 'package.json'), JSON.stringify({ version: '2.1.11' }));
    fs.writeFileSync(path.join(installRoot, 'dist', 'app', 'app.js'), 'console.log("ok");');
    fs.writeFileSync(path.join(installRoot, 'dist', 'app', 'app.css'), 'body{}');
    fs.mkdirSync(projRoot, { recursive: true });

    let restartCalls = 0;
    const mockUpdater = http.createServer((req, res) => {
      if (req.url === '/status' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, updateAvailable: false, busy: false }));
        return;
      }
      if (req.url === '/restart' && req.method === 'POST') {
        if (req.headers['x-updater-token'] !== 'tok-99') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, message: 'Unauthorized' }));
          return;
        }
        restartCalls++;
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, accepted: true, message: 'Restart started.' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockUpdater.listen(0, '127.0.0.1', () => r()));
    const updAddr = mockUpdater.address() as { port: number };

    const srv = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot,
      relayHome,
      spawnEngines: false,
      updaterUrl: `http://127.0.0.1:${updAddr.port}`,
      updaterToken: 'tok-99',
    });

    try {
      // 1. VM telemetry in /api/server/status
      const statusRes = await httpReq(`http://127.0.0.1:${srv.port}/api/server/status`);
      assert.equal(statusRes.status, 200);
      const statusBody = JSON.parse(statusRes.body) as {
        cpuCount: number;
        loadAvg: number[];
        memory: { availableSystem: number; totalSystem: number };
        disk: { freeBytes: number | null; totalBytes: number | null };
      };
      assert.ok(statusBody.cpuCount >= 1);
      assert.equal(statusBody.loadAvg.length, 3);
      assert.ok(statusBody.memory.totalSystem > 0);
      assert.ok(statusBody.memory.availableSystem > 0);
      assert.ok(typeof statusBody.disk.freeBytes === 'number' && statusBody.disk.freeBytes > 0);
      assert.ok(typeof statusBody.disk.totalBytes === 'number' && statusBody.disk.totalBytes > 0);

      // 2. POST /api/server/restart enforces CSRF and proxies with updater token
      const noCsrf = await httpReq(`http://127.0.0.1:${srv.port}/api/server/restart`, 'POST');
      assert.equal(noCsrf.status, 403);
      const restartOk = await httpReq(`http://127.0.0.1:${srv.port}/api/server/restart`, 'POST', {
        'X-Relay-Action': '1',
      });
      assert.equal(restartOk.status, 202);
      assert.equal(restartCalls, 1);

      // 3. Pre-migration SQLite backup list & restore
      const added = srv.addProjectFolder(projRoot);
      assert.equal(added.ok, true);
      if (!added.ok) {
        return;
      }
      const pHome = path.join(relayHome, 'projects', added.entry.id);
      const dbFile = path.join(pHome, 'relay.db');
      const bakDir = path.join(pHome, 'store-backups', 'from-v21-to-v22');
      fs.mkdirSync(bakDir, { recursive: true });
      fs.writeFileSync(dbFile, 'CORRUPTED-AFTER-MIGRATION');
      fs.writeFileSync(`${dbFile}-wal`, 'STALE-WAL');
      fs.writeFileSync(`${dbFile}-shm`, 'STALE-SHM');
      fs.writeFileSync(path.join(bakDir, 'relay.db'), 'CLEAN-V21-BACKUP');
      fs.writeFileSync(
        path.join(bakDir, 'meta.json'),
        JSON.stringify({ fromVersion: 21, toVersion: 22, at: 1796250000000, files: ['relay.db'] }),
      );

      const listRes = await httpReq(`http://127.0.0.1:${srv.port}/api/projects/backups?projectId=${encodeURIComponent(added.entry.id)}`);
      assert.equal(listRes.status, 200);
      const listBody = JSON.parse(listRes.body) as { ok: boolean; backups: { id: string; fromVersion: number; toVersion: number }[] };
      assert.equal(listBody.ok, true);
      assert.equal(listBody.backups.length, 1);
      assert.equal(listBody.backups[0].id, 'from-v21-to-v22');
      assert.equal(listBody.backups[0].fromVersion, 21);

      // Rejects missing CSRF header and unknown/traversal backupId
      const noCsrfRestore = await httpReq(
        `http://127.0.0.1:${srv.port}/api/projects/restore-backup`,
        'POST',
        { 'Content-Type': 'application/json' },
        JSON.stringify({ projectId: added.entry.id, backupId: 'from-v21-to-v22' }),
      );
      assert.equal(noCsrfRestore.status, 403);

      const badRestore = await httpReq(
        `http://127.0.0.1:${srv.port}/api/projects/restore-backup`,
        'POST',
        { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        JSON.stringify({ projectId: added.entry.id, backupId: '../../etc/passwd' }),
      );
      assert.equal(badRestore.status, 400);

      // Restores cleanly, clears stale WAL/SHM, and preserves safety copy
      const okRestore = await httpReq(
        `http://127.0.0.1:${srv.port}/api/projects/restore-backup`,
        'POST',
        { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        JSON.stringify({ projectId: added.entry.id, backupId: 'from-v21-to-v22' }),
      );
      assert.equal(okRestore.status, 200);
      assert.equal(fs.readFileSync(dbFile, 'utf8'), 'CLEAN-V21-BACKUP');
      assert.equal(fs.existsSync(`${dbFile}-wal`), false);
      assert.equal(fs.existsSync(`${dbFile}-shm`), false);

      // 4. /terminal/* on relay-server returns 503 (never recursive SPA HTML) when Cloudflare Tunnel isn't routing it
      const termHealth = await httpReq(`http://127.0.0.1:${srv.port}/terminal/health`);
      assert.equal(termHealth.status, 503);
      assert.equal((JSON.parse(termHealth.body) as { ok: boolean; configured: boolean }).configured, false);
      const termPage = await httpReq(`http://127.0.0.1:${srv.port}/terminal/`);
      assert.equal(termPage.status, 503);
      assert.ok(!termPage.body.includes('<html'), 'never serves Relay SPA recursively for /terminal/');

      // 5. Server Ops (/api/server/ops), Preview Switcher (/api/preview/*), and per-project engine restart
      const opsRes = await httpReq(`http://127.0.0.1:${srv.port}/api/server/ops`);
      assert.equal(opsRes.status, 200);
      const opsBody = JSON.parse(opsRes.body) as { ok: boolean; engines: { id: string }[]; cliHealth: { id: string }[]; coldBackups: unknown[] };
      assert.equal(opsBody.ok, true);
      assert.ok(opsBody.engines.some((e) => e.id === added.entry.id));
      assert.ok(opsBody.cliHealth.length >= 4);

      const restartEngRes = await httpReq(
        `http://127.0.0.1:${srv.port}/api/projects/restart-engine`,
        'POST',
        { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        JSON.stringify({ projectId: added.entry.id }),
      );
      assert.equal(restartEngRes.status, 200);

      fs.mkdirSync(path.join(pHome, 'records'), { recursive: true });
      fs.writeFileSync(path.join(pHome, 'records', 'run.json'), JSON.stringify({ start: 'npm start', stop: 'npm stop', url: 'http://127.0.0.1:3000' }));
      const prevStatus = await httpReq(`http://127.0.0.1:${srv.port}/api/preview/status`);
      assert.equal(prevStatus.status, 200);
      const prevBody = JSON.parse(prevStatus.body) as { ok: boolean; activeProjectId: string | null; projects: { id: string }[] };
      assert.equal(prevBody.ok, true);
      assert.equal(prevBody.projects.length, 1);
      assert.equal(prevBody.activeProjectId, added.entry.id);

      const selRes = await httpReq(
        `http://127.0.0.1:${srv.port}/api/preview/select`,
        'POST',
        { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        JSON.stringify({ projectId: added.entry.id }),
      );
      assert.equal(selRes.status, 200);
    } finally {
      await srv.close();
      await new Promise<void>((r) => mockUpdater.close(() => r()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('install-host-terminal.sh validates syntax, rejects root/wildcard binds, and renders hardened systemd units', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const installer = path.join(repoRoot, 'scripts', 'install-host-terminal.sh');
    execFileSync('bash', ['-n', installer]);

    const dryOut = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-host-term-dry-'));
    try {
      execFileSync('bash', [
        installer,
        '--cf-team-domain',
        'solitary-leaf-5b0e.cloudflareaccess.com',
        '--cf-audience',
        'aud-test-123',
        '--cf-emails',
        'owner@example.com',
        '--user',
        'shep',
        '--bind',
        '172.19.0.1',
        '--allow-cidr',
        '172.19.0.0/16',
        '--dry-run',
        dryOut,
      ]);
      const envText = fs.readFileSync(path.join(dryOut, 'env'), 'utf8');
      assert.match(envText, /^TERMINAL_BIND_HOST=172\.19\.0\.1$/m);
      assert.match(envText, /^TERMINAL_ALLOW_CIDR=172\.19\.0\.0\/16$/m);
      assert.match(envText, /^TERMINAL_CF_AUDIENCE=aud-test-123$/m);

      const ttydUnit = fs.readFileSync(path.join(dryOut, 'homeserver-terminal-ttyd.service'), 'utf8');
      assert.match(ttydUnit, /User=shep/);
      assert.match(ttydUnit, /RuntimeDirectoryMode=0700/);
      assert.match(ttydUnit, /ttyd -W -i \/run\/homeserver-terminal\/ttyd\.sock -b \/terminal/);
      assert.match(ttydUnit, /tmux new-session -A -s host/);

      const proxyUnit = fs.readFileSync(path.join(dryOut, 'homeserver-terminal-proxy.service'), 'utf8');
      assert.match(proxyUnit, /User=shep/);
      assert.match(proxyUnit, /NoNewPrivileges=true/);
      assert.match(proxyUnit, /host-terminal-proxy|proxy\.py/);

      // Rejects root user and wildcard bind
      assert.throws(() =>
        execFileSync('bash', [installer, '--cf-team-domain', 'a.cloudflareaccess.com', '--cf-audience', 'aud', '--user', 'root', '--dry-run', dryOut], { stdio: 'pipe' }),
      );
      assert.throws(() =>
        execFileSync('bash', [installer, '--cf-team-domain', 'a.cloudflareaccess.com', '--cf-audience', 'aud', '--user', 'shep', '--bind', '0.0.0.0', '--dry-run', dryOut], { stdio: 'pipe' }),
      );
    } finally {
      fs.rmSync(dryOut, { recursive: true, force: true });
    }
  });

  test('repo retires GitHub Actions release scaffolding while keeping CI and registry release recipe intact', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    assert.equal(fs.existsSync(path.join(repoRoot, '.github', 'workflows', 'release.yml')), false);
    assert.equal(fs.existsSync(path.join(repoRoot, 'scripts', 'release.mjs')), false);
    assert.equal(fs.existsSync(path.join(repoRoot, 'scripts', 'sign-update.mjs')), false);

    const ciYml = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
    assert.match(ciYml, /branches:\s*\[main\]/);
    assert.match(ciYml, /\bnpm test\b/);

    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
      relay?: { registry?: { image?: string } };
    };
    assert.equal(pkg.scripts?.release, undefined);
    assert.equal(pkg.relay?.registry?.image, 'shepless/relay');

    const git: GitRunner = { run: async () => ({ code: 0, stdout: '', stderr: '' }) };
    const prevReg = process.env.RELAY_REGISTRY;
    try {
      process.env.RELAY_REGISTRY = '10.99.0.1:5000';
      const found = await findRecipe(git, repoRoot);
      assert.deepEqual(found?.recipe, {
        kind: 'registry',
        registry: '10.99.0.1:5000',
        image: 'shepless/relay',
        dockerfile: 'Dockerfile',
      });
    } finally {
      if (prevReg === undefined) {
        delete process.env.RELAY_REGISTRY;
      } else {
        process.env.RELAY_REGISTRY = prevReg;
      }
    }
  });
});
