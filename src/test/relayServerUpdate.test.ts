import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GitRunner } from '../runtime/git/Git';
import { dryRun, findRecipe, registryBuildPushCommand, runsLine } from '../runtime/release/recipe';
import { startRelayServer } from '../server/server';
import { httpReq } from './relayServerUpdateFixture';
import { buildVapidAuthHeader, createWebPushManager, encryptPushPayload, generateVapidKeys, loadOrCreateVapidKeys } from '../server/webPush';

suite('Phase 2 & 3 — Registry Updater Sidecar, Web Push, Registry Release Recipe & Minimal Installer', function () {
  this.timeout(20000);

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

  test('/api/health is not ok while no project engine is up, and stays ok with one project unwell beside one up', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-health-'));
    const relayHome = path.join(tmp, 'home');
    const projRoot = path.join(tmp, 'proj-h');
    const brokenRoot = path.join(tmp, 'proj-broken');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(projRoot, { recursive: true });
    fs.mkdirSync(brokenRoot, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '2.1.11' }));

    // A project folder ending in "broken" reports a failed engine; any other comes up after 250 ms.
    const fakeEngine = path.join(tmp, 'fake-engine.js');
    fs.writeFileSync(
      fakeEngine,
      [
        'process.on("message", (msg) => {',
        '  if (msg && msg.type === "quit") process.exit(0);',
        '});',
        'if (String(process.env.RELAY_APP_PROJECT || "").endsWith("broken")) {',
        '  process.send && process.send({ type: "engine", state: "failed", message: "disk full" });',
        '} else {',
        '  setTimeout(() => process.send && process.send({ type: "engine", state: "ready" }), 250);',
        '}',
      ].join('\n'),
    );

    const srv = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmp,
      engineEntry: fakeEngine,
      relayHome,
      spawnEngines: true,
      log: () => undefined,
    });
    type Health = { ok: boolean; projectsUnwell: { id: string; problem: string }[] };
    const check = async () => {
      const res = await httpReq(`http://127.0.0.1:${srv.port}/api/health`);
      return { status: res.status, body: JSON.parse(res.body) as Health };
    };
    const waitFor = async (done: (h: { status: number; body: Health }) => boolean) => {
      const deadline = Date.now() + 4000;
      let last = await check();
      while (!done(last) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
        last = await check();
      }
      return last;
    };
    try {
      // No projects -> healthy
      assert.equal((await check()).status, 200);

      // One project listed, its engine not up yet -> 503, not ok
      const added = srv.addProjectFolder(projRoot);
      assert.equal(added.ok, true);
      const starting = await check();
      assert.equal(starting.status, 503);
      assert.equal(starting.body.ok, false);

      // Its engine comes up -> healthy
      assert.equal((await waitFor((h) => h.status === 200)).status, 200);

      // A second project fails -> still healthy, and the failed one is named with its problem
      const broken = srv.addProjectFolder(brokenRoot);
      assert.ok(broken.ok);
      const mixed = await waitFor((h) => h.body.projectsUnwell.some((one) => one.problem.includes('disk full')));
      assert.equal(mixed.status, 200);
      assert.equal(mixed.body.ok, true);
      assert.deepEqual(mixed.body.projectsUnwell, [{ id: broken.entry.id, problem: 'It stopped with: disk full.' }]);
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
