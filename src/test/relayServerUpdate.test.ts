import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GitRunner } from '../runtime/git/Git';
import { dryRun, findRecipe, registryBuildPushCommand, registryRollbackCommand, runsLine } from '../runtime/release/recipe';
import { checkRegistryUpdate, pickLatestSemverTag } from '../server/registryCheck';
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

  test('checkRegistryUpdate detects new image digests and picks highest semver tag', async () => {
    assert.equal(pickLatestSemverTag(['latest', 'v2.1.9', 'v2.1.12', 'v2.1.11', 'beta']), 'v2.1.12');
    assert.equal(pickLatestSemverTag(['latest', 'dev']), null);

    const mockFetch = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('/manifests/')) {
        return new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:newdigest' } });
      }
      return new Response(JSON.stringify({ name: 'shepless/relay', tags: ['latest', 'v2.1.11', 'v2.1.12'] }), { status: 200 });
    }) as typeof fetch;

    const status = await checkRegistryUpdate({
      registry: '10.99.0.1:5000',
      image: 'shepless/relay',
      runningDigest: 'sha256:olddigest',
      fetchImpl: mockFetch,
    });
    assert.equal(status.updateAvailable, true);
    assert.equal(status.latestDigest, 'sha256:newdigest');
    assert.equal(status.latestTag, 'v2.1.12');

    const upToDate = await checkRegistryUpdate({
      registry: '10.99.0.1:5000',
      image: 'shepless/relay',
      runningDigest: 'sha256:newdigest',
      fetchImpl: mockFetch,
    });
    assert.equal(upToDate.updateAvailable, false);
  });

  test('reusable app-updater sidecar reports status, runs preHook, updates, and auto-rolls back when unhealthy', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const esmImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
    const updaterMod = (await esmImport(pathToFileURL(path.join(repoRoot, 'scripts', 'server', 'app-updater.mjs')).href)) as {
      createUpdaterConfig: (env?: Record<string, string>) => Record<string, unknown>;
      createUpdaterController: (
        cfg: Record<string, unknown>,
        deps: { runCmd: (cmd: string, args: string[]) => Promise<string>; fetchImpl: typeof fetch },
      ) => {
        getStatus: () => Promise<{ updateAvailable: boolean; latestTag: string | null }>;
        applyUpdate: () => Promise<{ ok: boolean; status: number; rolledBack?: boolean; message: string }>;
      };
    };

    const cmds: string[] = [];
    let currentImageId = 'sha256:old-img-id';
    let currentDigest = 'sha256:old-digest';
    let healthPasses = true;

    const cfg = updaterMod.createUpdaterConfig({
      UPDATER_REGISTRY: '10.99.0.1:5000',
      UPDATER_IMAGE: 'shepless/relay',
      UPDATER_SERVICE: 'relay-server',
      UPDATER_COMPOSE_FILE: '/opt/relay/docker-compose.yml',
      UPDATER_HEALTH_URL: 'http://127.0.0.1:4170/api/health',
      UPDATER_HEALTH_TIMEOUT_SEC: '1',
      UPDATER_PRE_HOOK: 'echo backup-ok',
    });
    // Speed up health timeout in test
    cfg.healthTimeoutMs = 80;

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
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s.includes('/api/health')) {
          return new Response(JSON.stringify({ ok: healthPasses }), { status: healthPasses ? 200 : 500 });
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

    // 1. Healthy update
    const okRes = await ctrl.applyUpdate();
    assert.equal(okRes.ok, true);
    assert.ok(cmds.some((c) => c.startsWith('bash -euo pipefail -c echo backup-ok')), 'ran pre-update hook');
    assert.ok(cmds.some((c) => c.includes('compose -f /opt/relay/docker-compose.yml pull relay-server')));

    // 2. Unhealthy update → automatically tags previous image back and restarts
    cmds.length = 0;
    currentImageId = 'sha256:good-prev-id';
    currentDigest = 'sha256:old-digest';
    healthPasses = false;
    const failRes = await ctrl.applyUpdate();
    assert.equal(failRes.ok, false);
    assert.equal(failRes.rolledBack, true);
    assert.ok(cmds.some((c) => c === 'docker tag sha256:good-prev-id 10.99.0.1:5000/shepless/relay:latest'));
    assert.ok(cmds.some((c) => c.includes('--pull never relay-server')));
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
      // RFC 8291 header: 16 salt + 4 rs(4096) + 1 idlen(65) + 65 asPub = 86 bytes + ciphertext + 16 tag
      assert.ok(encrypted.length > 102);
      assert.equal(encrypted.readUInt32BE(16), 4096);
      assert.equal(encrypted[20], 65);

      // End-to-end manager: 1 succeeds (201), 1 returns 410 Gone and gets pruned
      const sentTo: string[] = [];
      const mgr = createWebPushManager(tmp, {
        fetchImpl: (async (url: string | URL) => {
          const s = String(url);
          sentTo.push(s);
          return new Response(null, { status: s.includes('gone') ? 410 : 201 });
        }) as typeof fetch,
      });
      assert.equal(mgr.subscribe({ endpoint: 'https://push.example.com/ok', keys: { p256dh: uaPub, auth: authSecret } }).ok, true);
      assert.equal(mgr.subscribe({ endpoint: 'https://push.example.com/gone', keys: { p256dh: uaPub, auth: authSecret } }).ok, true);
      assert.equal(mgr.list().length, 2);

      const res = await mgr.sendAll({ title: 'Needs you', body: 'Approve slice' });
      assert.deepEqual(res, { sent: 1, removed: 1, failed: 0 });
      assert.equal(mgr.list().length, 1);
      assert.equal(mgr.list()[0].endpoint, 'https://push.example.com/ok');

      // Also verify generateVapidKeys produces unique keypairs
      assert.notEqual(generateVapidKeys().publicKey, k1.publicKey);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('server exposes /sw.js, /api/push/*, /api/server/status & proxies POST /api/server/update to sidecar', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-p3-'));
    const relayHome = path.join(tmp, 'home');
    fs.mkdirSync(path.join(tmp, 'dist', 'app'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'resources'), { recursive: true });
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '2.1.11' }));

    let applyCalls = 0;
    const srv = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmp,
      relayHome,
      updaterUrl: 'http://127.0.0.1:4179',
      spawnEngines: false,
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        const s = String(url);
        if (s.endsWith('/status')) {
          return new Response(JSON.stringify({ ok: true, updateAvailable: true, latestTag: 'v2.2.0', busy: false }), { status: 200 });
        }
        if (s.endsWith('/apply') && init?.method === 'POST') {
          applyCalls++;
          return new Response(JSON.stringify({ ok: true, message: 'Updated and healthy.' }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
      log: () => undefined,
    });

    try {
      const sw = await httpReq(`http://127.0.0.1:${srv.port}/sw.js`);
      assert.equal(sw.status, 200);
      assert.match(sw.body, /addEventListener\('push'/);

      const boot = await httpReq(`http://127.0.0.1:${srv.port}/all?open=settings`);
      assert.equal(boot.status, 200);
      assert.match(boot.body, /"open":"settings"/);

      const st = await httpReq(`http://127.0.0.1:${srv.port}/api/server/status`);
      const stJson = JSON.parse(st.body) as { updateAvailable: boolean; latestTag: string };
      assert.equal(stJson.updateAvailable, true);
      assert.equal(stJson.latestTag, 'v2.2.0');

      const denied = await httpReq(`http://127.0.0.1:${srv.port}/api/server/update`, 'POST');
      assert.equal(denied.status, 403);

      const ok = await httpReq(`http://127.0.0.1:${srv.port}/api/server/update`, 'POST', { 'X-Relay-Action': '1' });
      assert.equal(ok.status, 200);
      assert.equal(applyCalls, 1);

      const pushKey = await httpReq(`http://127.0.0.1:${srv.port}/api/push/key`);
      assert.equal(pushKey.status, 200);
      assert.ok((JSON.parse(pushKey.body) as { publicKey: string }).publicKey.length > 40);
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('registry release recipe auto-discovers Dockerfile when RELAY_REGISTRY is set and builds exact docker push/rollback commands', async () => {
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
      assert.match(pushCmd, /docker build -f 'Dockerfile' -t '10\.99\.0\.1:5000\/shepless\/iptv:v1\.4\.0' -t '10\.99\.0\.1:5000\/shepless\/iptv:latest' \./);
      assert.match(pushCmd, /docker push '10\.99\.0\.1:5000\/shepless\/iptv:v1\.4\.0'/);
      assert.match(pushCmd, /docker push '10\.99\.0\.1:5000\/shepless\/iptv:latest'/);

      const rbCmd = registryRollbackCommand(found.recipe, 'v1.3.9');
      assert.match(rbCmd, /docker tag '10\.99\.0\.1:5000\/shepless\/iptv:v1\.3\.9' '10\.99\.0\.1:5000\/shepless\/iptv:latest'/);
    } finally {
      if (prevReg === undefined) {
        delete process.env.RELAY_REGISTRY;
      } else {
        process.env.RELAY_REGISTRY = prevReg;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('minimal install-server.sh passes syntax check, strips Watchtower, and renders valid cloud-init & registry-compose', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const installer = path.join(repoRoot, 'scripts', 'install-server.sh');
    execFileSync('bash', ['-n', installer]);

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
      assert.match(cloudInit, /docker-compose\.server\.yml/);
      assert.match(cloudInit, /"insecure-registries": \["10\.99\.0\.1:5000"\]/);

      const compose = fs.readFileSync(path.join(dryOut, 'registry-compose.yml'), 'utf8');
      assert.ok(!compose.includes('watchtower'), 'no Watchtower service');
      assert.match(compose, /10\.99\.0\.1}:5000:5000/);
      assert.match(compose, /127\.0\.0\.1:5000:5000/);
    } finally {
      fs.rmSync(dryOut, { recursive: true, force: true });
    }
  });
});
