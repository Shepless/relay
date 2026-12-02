import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { setDiskFreeOverrideForTests } from '../runtime/core/diskGuard';
import {
  applyLocalUpdate,
  backupAllProjectStores,
  pruneOldReleases,
  readReleaseState,
  rollbackSymlink,
  stageRelease,
  switchCurrentSymlink,
} from '../server/selfUpdate';
import { startRelayServer } from '../server/server';

function makeFakeBundle(dir: string, version: string): void {
  fs.mkdirSync(path.join(dir, 'dist', 'app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
  fs.writeFileSync(path.join(dir, 'dist', 'relay-server.js'), 'if (process.argv.includes("--check")) { console.log("ok"); process.exit(0); }\n');
  fs.writeFileSync(path.join(dir, 'dist', 'app', 'app.js'), 'console.log("ok");');
}

function httpReq(
  url: string,
  method: 'GET' | 'POST' = 'GET',
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

suite('Phase 2 — Local Self-Updater, Rollback, Server Status API & Installer Dry-Run', function () {
  this.timeout(20000);

  teardown(() => {
    setDiskFreeOverrideForTests(null);
  });

  test('stageRelease, switchCurrentSymlink, rollbackSymlink, and pruneOldReleases maintain atomic symlinks', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-upd-sym-'));
    const src1 = path.join(tmp, 'src1');
    const src2 = path.join(tmp, 'src2');
    const src3 = path.join(tmp, 'src3');
    const base = path.join(tmp, 'opt');
    makeFakeBundle(src1, '2.1.11');
    makeFakeBundle(src2, '2.1.12');
    makeFakeBundle(src3, '2.1.13');

    try {
      assert.equal(readReleaseState(base).managed, false);

      const r1 = stageRelease(src1, base, '20261202-01-aaa');
      switchCurrentSymlink(base, r1);
      let state = readReleaseState(base);
      assert.equal(state.managed, true);
      assert.equal(state.current, '20261202-01-aaa');
      assert.equal(state.prev, null);
      assert.equal(state.version, '2.1.11');

      const r2 = stageRelease(src2, base, '20261202-02-bbb');
      switchCurrentSymlink(base, r2);
      state = readReleaseState(base);
      assert.equal(state.current, '20261202-02-bbb');
      assert.equal(state.prev, '20261202-01-aaa');
      assert.equal(state.version, '2.1.12');

      const r3 = stageRelease(src3, base, '20261202-03-ccc');
      switchCurrentSymlink(base, r3);
      state = readReleaseState(base);
      assert.equal(state.current, '20261202-03-ccc');
      assert.equal(state.prev, '20261202-02-bbb');

      // Prune down to 1 — must STILL protect current & prev
      const pruned = pruneOldReleases(base, 1);
      assert.deepEqual(pruned, ['20261202-01-aaa']);
      assert.ok(fs.existsSync(r2));
      assert.ok(fs.existsSync(r3));

      // Roll back restores r2
      const rolled = rollbackSymlink(base);
      assert.deepEqual(rolled, { ok: true, restored: '20261202-02-bbb' });
      assert.equal(readReleaseState(base).current, '20261202-02-bbb');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('backupAllProjectStores backs up every project relay.db and respects low-disk guard', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-upd-bak-'));
    const relayHome = path.join(tmp, 'home');
    const backups = path.join(tmp, 'backups');
    fs.mkdirSync(path.join(relayHome, 'projects', 'proj-a'), { recursive: true });
    fs.mkdirSync(path.join(relayHome, 'projects', 'proj-b'), { recursive: true });
    fs.writeFileSync(path.join(relayHome, 'projects', 'proj-a', 'relay.db'), 'db-a');
    fs.writeFileSync(path.join(relayHome, 'projects', 'proj-a', 'relay.db-wal'), 'wal-a');
    fs.writeFileSync(path.join(relayHome, 'projects', 'proj-b', 'relay.db'), 'db-b');

    try {
      const summary = backupAllProjectStores(relayHome, backups, 2);
      assert.deepEqual(summary.projectsBackedUp.sort(), ['proj-a', 'proj-b']);
      assert.equal(fs.readFileSync(path.join(summary.backupDir, 'proj-a', 'relay.db'), 'utf8'), 'db-a');
      assert.equal(fs.readFileSync(path.join(summary.backupDir, 'proj-a', 'relay.db-wal'), 'utf8'), 'wal-a');

      // Low disk blocks backups safely
      setDiskFreeOverrideForTests(1024);
      assert.throws(() => backupAllProjectStores(relayHome, backups, 2), /Low disk space/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('applyLocalUpdate gates on --check, updates cleanly, and auto-rolls back when health check fails', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-upd-flow-'));
    const base = path.join(tmp, 'opt');
    const relayHome = path.join(tmp, 'home');
    const srcV1 = path.join(tmp, 'v1');
    const srcV2 = path.join(tmp, 'v2');
    const srcBad = path.join(tmp, 'v3-bad');
    fs.mkdirSync(path.join(relayHome, 'projects', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(relayHome, 'projects', 'demo', 'relay.db'), 'sqlite');
    makeFakeBundle(srcV1, '2.1.11');
    makeFakeBundle(srcV2, '2.1.12');
    makeFakeBundle(srcBad, '2.1.13');

    try {
      let restarts = 0;
      const r1 = await applyLocalUpdate({
        sourceDir: srcV1,
        baseDir: base,
        relayHome,
        releaseId: 'rel-1',
        restartService: async () => void restarts++,
        probeHealth: async () => true,
      });
      assert.equal(r1.ok, true);
      assert.equal(readReleaseState(base).current, 'rel-1');
      assert.equal(restarts, 1);

      // Smoke check fails → symlink untouched, staged dir removed
      const rFailCheck = await applyLocalUpdate({
        sourceDir: srcBad,
        baseDir: base,
        relayHome,
        releaseId: 'rel-bad-check',
        runCheck: async () => ({ ok: false, error: 'syntax boom' }),
        restartService: async () => void restarts++,
        probeHealth: async () => true,
      });
      assert.equal(rFailCheck.ok, false);
      assert.match(rFailCheck.error ?? '', /syntax boom/);
      assert.equal(readReleaseState(base).current, 'rel-1');
      assert.equal(fs.existsSync(path.join(base, 'releases', 'rel-bad-check')), false);
      assert.equal(restarts, 1);

      // Health check fails after restart → automatically rolls back current -> rel-1 and restarts again
      const rFailHealth = await applyLocalUpdate({
        sourceDir: srcV2,
        baseDir: base,
        relayHome,
        releaseId: 'rel-2-unhealthy',
        healthTimeoutMs: 60,
        healthIntervalMs: 20,
        restartService: async () => void restarts++,
        probeHealth: async () => false,
      });
      assert.equal(rFailHealth.ok, false);
      assert.equal(rFailHealth.rolledBack, true);
      assert.equal(readReleaseState(base).current, 'rel-1');
      assert.equal(restarts, 3, 'restarted once for rel-2 and once for rollback to rel-1');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('server HTTP endpoints expose /api/server/status and guard POST /api/server/update & /rollback', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-p2-'));
    const base = path.join(tmp, 'opt');
    const src = path.join(tmp, 'src');
    makeFakeBundle(src, '2.1.11');
    const r1 = stageRelease(src, base, 'rel-a');
    const r2 = stageRelease(src, base, 'rel-b');
    switchCurrentSymlink(base, r1);
    switchCurrentSymlink(base, r2);

    let updateCalls = 0;
    let rollbackCalls = 0;
    const srv = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: src,
      installBase: base,
      spawnEngines: false,
      onUpdate: async () => ({ ok: true, message: `updated-${++updateCalls}` }),
      onRollback: async () => ({ ok: true, message: `rolled-${++rollbackCalls}` }),
      log: () => undefined,
    });

    try {
      const st = await httpReq(`http://127.0.0.1:${srv.port}/api/server/status`);
      assert.equal(st.status, 200);
      const parsed = JSON.parse(st.body) as { version: string; canUpdate: boolean; canRollback: boolean; release: { current: string; prev: string } };
      assert.equal(parsed.version, '2.1.11');
      assert.equal(parsed.canUpdate, true);
      assert.equal(parsed.canRollback, true);
      assert.equal(parsed.release.current, 'rel-b');
      assert.equal(parsed.release.prev, 'rel-a');

      // CSRF guard: missing X-Relay-Action header → 403
      const denied = await httpReq(`http://127.0.0.1:${srv.port}/api/server/update`, 'POST');
      assert.equal(denied.status, 403);

      const upd = await httpReq(`http://127.0.0.1:${srv.port}/api/server/update`, 'POST', { 'X-Relay-Action': '1' });
      assert.equal(upd.status, 200);
      assert.equal((JSON.parse(upd.body) as { message: string }).message, 'updated-1');

      const rb = await httpReq(`http://127.0.0.1:${srv.port}/api/server/rollback`, 'POST', { 'X-Relay-Action': '1' });
      assert.equal(rb.status, 200);
      assert.equal((JSON.parse(rb.body) as { message: string }).message, 'rolled-1');
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('installer & server bash scripts pass syntax checks and --dry-run renders complete configs', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const scripts = [
      path.join(repoRoot, 'scripts', 'install-server.sh'),
      path.join(repoRoot, 'scripts', 'server', 'wait-health.sh'),
      path.join(repoRoot, 'scripts', 'server', 'relay-update.sh'),
      path.join(repoRoot, 'scripts', 'server', 'relay-rollback.sh'),
    ];
    for (const s of scripts) {
      execFileSync('bash', ['-n', s]);
    }

    const dryOut = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-inst-dry-'));
    try {
      execFileSync('bash', [
        scripts[0],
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
      assert.match(cloudInit, /RELAY_CF_TEAM_DOMAIN=shep\.cloudflareaccess\.com/);
      assert.match(cloudInit, /RELAY_PREVIEW_HOST=preview\.example\.com/);
      assert.match(cloudInit, /"insecure-registries": \["10\.99\.0\.1:5000"\]/);

      const compose = fs.readFileSync(path.join(dryOut, 'registry-compose.yml'), 'utf8');
      assert.match(compose, /WATCHTOWER_LABEL_ENABLE: "true"/);
      assert.match(compose, /10\.99\.0\.1}:5000:5000/);
    } finally {
      fs.rmSync(dryOut, { recursive: true, force: true });
    }
  });
});
