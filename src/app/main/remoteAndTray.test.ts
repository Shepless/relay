import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildMdnsQueryPacket, buildMdnsResponsePacket, parseMdnsResponsePacket } from '../../server/mdns';
import {
  appendHandoverChunk,
  detectHandoverEnvFiles,
  exportProjectHandover,
  importProjectHandover,
  isSafeHandoverArchiveEntry,
  stagedHandoverPath,
  type HandoverArchiveFormat,
} from '../../server/handover';
import { executeAtomicHandover, inspectLocalGitForHandover, probeRemoteServerAuth } from './moveToServer';
import { buildRemoteSshUri, normalizeRemoteServerUrl, readDesktopServerProfile, writeDesktopServerProfile } from './remoteMode';
import { buildTrayCompanionMenu, formatTrayProjectLabel, formatTrayTitle } from './trayCompanion';

suite('Phase 3 — Dual-Mode Electron, mDNS Discovery, Atomic Handover & Menu Bar Companion', () => {
  test('mDNS packet encoder/decoder round-trips _relay._tcp.local discovery responses', () => {
    const query = buildMdnsQueryPacket();
    assert.ok(query.length > 12);
    assert.equal(query.readUInt16BE(4), 1);

    const response = buildMdnsResponsePacket({
      instanceName: 'Relay on homeserver',
      hostname: 'homeserver',
      ipv4: '192.168.1.50',
      port: 4170,
      version: '2.1.11',
    });
    const parsed = parseMdnsResponsePacket(response);
    assert.ok(parsed);
    assert.equal(parsed.name, 'Relay on homeserver');
    assert.equal(parsed.host, '192.168.1.50');
    assert.equal(parsed.port, 4170);
    assert.equal(parsed.url, 'http://192.168.1.50:4170');
    assert.equal(parsed.version, '2.1.11');
  });

  test('desktop remote profile validates URLs, preserves JSONC comments, and builds safe Remote-SSH URIs', () => {
    assert.equal(normalizeRemoteServerUrl('https://relay.shepless.uk/'), 'https://relay.shepless.uk');
    assert.equal(normalizeRemoteServerUrl('ftp://bad.host'), null);
    assert.equal(normalizeRemoteServerUrl('not-a-url'), null);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-profile-'));
    try {
      fs.writeFileSync(path.join(tmp, 'settings.json'), '// owner comment\n{\n  "theme": "midnight"\n}\n');
      assert.deepEqual(readDesktopServerProfile(tmp), { mode: 'local', url: '', sshHost: '' });

      const saved = writeDesktopServerProfile(tmp, { mode: 'remote', url: 'https://relay.shepless.uk/', sshHost: 'relay-dev' });
      assert.deepEqual(saved, { mode: 'remote', url: 'https://relay.shepless.uk', sshHost: 'relay-dev' });
      assert.deepEqual(readDesktopServerProfile(tmp), saved);
      assert.match(fs.readFileSync(path.join(tmp, 'settings.json'), 'utf8'), /\/\/ owner comment/);

      assert.equal(buildRemoteSshUri('relay-dev', '/home/relay/Development/relay'), 'vscode://vscode-remote/ssh-remote+relay-dev/home/relay/Development/relay');
      assert.equal(buildRemoteSshUri('relay-dev; rm -rf /', '/home/relay'), null);
      assert.equal(buildRemoteSshUri('relay-dev', 'relative/path'), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Menu Bar Companion formats live counts and builds Local & Remote menu trees', () => {
    assert.equal(formatTrayTitle(0, 0), '');
    assert.equal(formatTrayTitle(2, 0), ' 2');
    assert.equal(formatTrayTitle(2, 1), ' 2 · 1 active');
    assert.equal(formatTrayTitle(0, 3), ' 3 active');
    assert.equal(formatTrayTitle(2, 1, true), ' waiting to quit');

    assert.equal(formatTrayProjectLabel({ id: 'a', name: 'relay', root: '/a', up: true, needs: 2, working: 0, problem: null }), '● relay — 2 needs you');
    assert.equal(formatTrayProjectLabel({ id: 'b', name: 'iptv', root: '/b', up: true, needs: 0, working: 1, problem: null }), '◐ iptv — 1 working');
    assert.equal(formatTrayProjectLabel({ id: 'c', name: 'argus', root: '/c', up: true, needs: 0, working: 0, problem: null }), '○ argus — idle');

    const menu = buildTrayCompanionMenu({
      profile: { mode: 'remote', url: 'https://relay.shepless.uk', sshHost: 'relay-dev' },
      projects: [{ id: 'a', name: 'relay', root: '/home/relay/Development/relay', up: true, needs: 1, working: 0, problem: null }],
      hasUpdater: true,
      waitingToQuit: false,
      onOpenRelay: () => undefined,
      onNewRemoteWindow: () => undefined,
      onSelectProject: () => undefined,
      onOpenRemoteSsh: () => undefined,
      onSwitchToRemote: () => undefined,
      onSwitchToLocal: () => undefined,
      onCheckUpdates: () => undefined,
      onCancelQuit: () => undefined,
      onQuit: () => undefined,
    });
    const labels = menu.map((m) => m.label).filter(Boolean);
    assert.ok(labels.includes('Remote: relay.shepless.uk'));
    assert.ok(labels.includes('New Remote Window'));
    assert.ok(labels.includes('● relay — 1 need you'));
    assert.ok(labels.includes('Open relay in VS Code (Remote-SSH)'));
    assert.ok(labels.includes('Switch to Local Mac Mode'));
  });

  test('atomic project handover exports and imports relay.db + records cleanly without WAL/SHM corruption', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-handover-'));
    try {
      const srcProj = path.join(tmp, 'src-repo');
      const srcHome = path.join(tmp, 'src-home');
      const dstRoot = path.join(tmp, 'dst-dev');
      const dstProj = path.join(dstRoot, 'relay');
      const dstHome = path.join(tmp, 'dst-home');
      fs.mkdirSync(srcProj, { recursive: true });
      fs.mkdirSync(path.join(srcHome, 'records'), { recursive: true });
      fs.mkdirSync(dstProj, { recursive: true });
      fs.writeFileSync(path.join(srcHome, 'relay.db'), 'SQLITE-SNAPSHOT-BYTES');
      fs.writeFileSync(path.join(srcHome, 'records', 'rules.md'), 'check-command: npm test\n');

      const bundle = await exportProjectHandover({ id: 'p1', name: 'relay', root: srcProj, addedAt: 1 }, srcHome);
      assert.equal(bundle.version, 1);
      assert.equal(bundle.records['rules.md'], 'check-command: npm test\n');
      assert.ok(bundle.dbBase64);

      // Seed a fake remoteUrl and stale WAL/SHM in destination to verify clean overwrite
      bundle.project.remoteUrl = 'https://github.com/Shepless/relay.git';
      fs.mkdirSync(dstHome, { recursive: true });
      fs.writeFileSync(path.join(dstHome, 'relay.db-wal'), 'STALE');
      fs.writeFileSync(path.join(dstHome, 'relay.db-shm'), 'STALE');

      const res = await importProjectHandover({
        bundle,
        projectsRoot: dstRoot,
        resolveProjectHome: () => dstHome,
      });
      assert.equal(res.ok, true);
      assert.equal(fs.readFileSync(path.join(dstHome, 'relay.db'), 'utf8'), 'SQLITE-SNAPSHOT-BYTES');
      assert.equal(fs.readFileSync(path.join(dstHome, 'records', 'rules.md'), 'utf8'), 'check-command: npm test\n');
      assert.equal(fs.existsSync(path.join(dstHome, 'relay.db-wal')), false);
      assert.equal(fs.existsSync(path.join(dstHome, 'relay.db-shm')), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Move to Server inspects git/env, transfers .env securely with 0600, and restarts local engine on failure', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-move-srv-'));
    try {
      const repo = path.join(tmp, 'my-app');
      const pHome = path.join(tmp, 'local-home');
      const dstRoot = path.join(tmp, 'server-dev');
      const dstProj = path.join(dstRoot, 'my-app');
      const dstHome = path.join(tmp, 'server-home');
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(path.join(pHome, 'records'), { recursive: true });
      fs.mkdirSync(dstProj, { recursive: true });
      fs.writeFileSync(path.join(repo, 'README.md'), '# hello\n');
      fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=secret123\n');
      fs.writeFileSync(path.join(repo, '.env.example'), 'API_KEY=\n');
      fs.writeFileSync(path.join(pHome, 'relay.db'), 'DB-BYTES');
      fs.writeFileSync(path.join(pHome, 'records', 'run.json'), '{"ok":true}\n');

      spawnSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.email', 'test@local'], { cwd: repo, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
      spawnSync('git', ['add', 'README.md', '.env.example'], { cwd: repo, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

      // Without remote -> clear error
      const noRemote = await inspectLocalGitForHandover(repo);
      assert.equal(noRemote.ok, false);
      assert.deepEqual(detectHandoverEnvFiles(repo), ['.env']);

      // With GitHub remote + dirty .env untracked
      spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/Shepless/my-app.git'], { cwd: repo, stdio: 'ignore' });
      const info = await inspectLocalGitForHandover(repo);
      assert.equal(info.ok, true);
      assert.equal(info.branch, 'main');
      assert.equal(info.unpushedCount, 1);
      assert.deepEqual(info.envFiles, ['.env']);

      // Auth probe detects 200 JSON vs 302 Cloudflare Access redirect
      const okAuth = await probeRemoteServerAuth('https://relay.example.com', async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
      );
      const cfRedirect = await probeRemoteServerAuth('https://relay.example.com', async () =>
        new Response('', { status: 302, headers: { location: 'https://team.cloudflareaccess.com/login' } }),
      );
      assert.equal(okAuth, true);
      assert.equal(cfRedirect, false);

      // Failure rollback restarts local engine cleanly
      let stopped = 0;
      let restarted = 0;
      const failed = await executeAtomicHandover({
        entry: { id: 'local1', name: 'my-app', root: repo, addedAt: 1 },
        projectHomeDir: pHome,
        serverUrl: 'https://relay.example.com',
        includeEnvFiles: true,
        stopLocalEngine: async () => { stopped++; },
        restartLocalEngine: () => { restarted++; },
        fetchFn: async () => new Response(JSON.stringify({ ok: false, error: 'Disk full' }), { status: 500 }),
      });
      assert.equal(failed.ok, false);
      assert.equal(stopped, 1);
      assert.equal(restarted, 1);

      // Archive path safety guard rejects traversal and non-allowlisted entries
      assert.equal(isSafeHandoverArchiveEntry('relay.db'), true);
      assert.equal(isSafeHandoverArchiveEntry('records/milestones/m1/slice.md'), true);
      assert.equal(isSafeHandoverArchiveEntry('blobs/abc123'), true);
      assert.equal(isSafeHandoverArchiveEntry('../etc/passwd'), false);
      assert.equal(isSafeHandoverArchiveEntry('/etc/passwd'), false);
      assert.equal(isSafeHandoverArchiveEntry('other/file.txt'), false);

      // Successful multi-chunk project-tar-gz upload + import transfers full records/, blobs/, remaps SQLite paths, writes .env 0o600
      const localDb = path.join(pHome, 'relay.db');
      fs.rmSync(localDb, { force: true });
      const seedSql = `
        PRAGMA journal_mode=WAL;
        CREATE TABLE plan_projects(project TEXT PRIMARY KEY, title TEXT);
        CREATE TABLE baselines(project TEXT PRIMARY KEY, recipe_json TEXT);
        CREATE TABLE project_state(key TEXT PRIMARY KEY, json TEXT);
        CREATE TABLE product_runs(project TEXT PRIMARY KEY, folder TEXT, state TEXT);
        INSERT INTO plan_projects VALUES ('${repo.replace(/'/g, "''")}', 'My App Roadmap');
        INSERT INTO baselines VALUES ('${repo.replace(/'/g, "''")}', '{"test":"make test"}');
        INSERT INTO project_state VALUES ('core.switch:${repo.replace(/'/g, "''")}', '"on"');
        INSERT INTO product_runs VALUES ('${repo.replace(/'/g, "''")}', '${repo.replace(/'/g, "''")}', 'running');
      `;
      const seeded = spawnSync('sqlite3', [localDb, seedSql], { encoding: 'utf8' });
      assert.equal(seeded.status, 0, seeded.stderr);
      fs.mkdirSync(path.join(pHome, 'records', 'milestones', 'm1'), { recursive: true });
      fs.mkdirSync(path.join(pHome, 'blobs'), { recursive: true });
      fs.writeFileSync(path.join(pHome, 'records', 'roadmap.md'), '# My App Roadmap\n');
      fs.writeFileSync(path.join(pHome, 'records', 'milestones', 'm1', 'slice-1.md'), '# Slice 1\n');
      fs.writeFileSync(path.join(pHome, 'records', 'settings.json'), '{"release.byItself":true}\n');
      fs.writeFileSync(path.join(pHome, 'blobs', 'img.bin'), Buffer.alloc(2048, 0x42));

      const srvHome = path.join(tmp, 'srv-relay-home');
      let capturedBundle: Parameters<typeof importProjectHandover>[0]['bundle'] | undefined;
      let capturedUploadId: string | undefined;
      let capturedFormat: HandoverArchiveFormat | undefined;
      let chunkCalls = 0;
      const succeeded = await executeAtomicHandover({
        entry: { id: 'local1', name: 'my-app', root: repo, addedAt: 1 },
        projectHomeDir: pHome,
        serverUrl: 'https://relay.example.com',
        includeEnvFiles: true,
        chunkBytes: 1024,
        stopLocalEngine: async () => { stopped++; },
        restartLocalEngine: () => { restarted++; },
        fetchFn: async (url, init) => {
          const parsedUrl = new URL(url);
          if (parsedUrl.pathname === '/api/projects/import-chunk') {
            chunkCalls++;
            const uid = parsedUrl.searchParams.get('uploadId')!;
            const idx = Number(parsedUrl.searchParams.get('index'));
            const buf = Buffer.from(init?.body as Uint8Array);
            const staged = appendHandoverChunk(srvHome, uid, idx, buf);
            assert.equal(staged.ok, true);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            bundle: Parameters<typeof importProjectHandover>[0]['bundle'];
            dbUploadId?: string;
            archiveFormat?: HandoverArchiveFormat;
          };
          capturedBundle = parsed.bundle;
          capturedUploadId = parsed.dbUploadId;
          capturedFormat = parsed.archiveFormat;
          return new Response(JSON.stringify({ ok: true, project: { id: 'srv1', name: 'my-app' }, url: '/p/srv1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      assert.equal(succeeded.ok, true);
      assert.equal(restarted, 1);
      assert.ok(chunkCalls >= 2, `expected multi-chunk upload, got ${chunkCalls}`);
      assert.equal(capturedFormat, 'project-tar-gz');
      assert.equal(capturedBundle?.dbBase64, null);
      assert.equal(capturedBundle?.project.sourceRoot, repo);
      assert.ok(capturedUploadId);
      assert.ok(capturedBundle?.envFiles?.['.env'] === 'API_KEY=secret123\n');

      const stagedFile = stagedHandoverPath(srvHome, capturedUploadId!);
      assert.equal(fs.existsSync(stagedFile), true);
      let beforeWriteCalled = false;
      const imp = await importProjectHandover({
        bundle: capturedBundle!,
        projectsRoot: dstRoot,
        targetRelayHome: srvHome,
        stagedDbGzPath: stagedFile,
        archiveFormat: capturedFormat,
        resolveProjectHome: () => dstHome,
        beforeWriteDb: async () => { beforeWriteCalled = true; },
      });
      assert.equal(imp.ok, true);
      assert.equal(beforeWriteCalled, true);
      assert.equal(fs.existsSync(stagedFile), false, 'staged archive should be cleaned up');
      assert.equal(fs.readFileSync(path.join(dstHome, 'records', 'roadmap.md'), 'utf8'), '# My App Roadmap\n');
      assert.equal(fs.readFileSync(path.join(dstHome, 'records', 'milestones', 'm1', 'slice-1.md'), 'utf8'), '# Slice 1\n');
      assert.equal(fs.readFileSync(path.join(dstHome, 'records', 'settings.json'), 'utf8'), '{"release.byItself":true}\n');
      assert.equal(fs.statSync(path.join(dstHome, 'blobs', 'img.bin')).size, 2048);

      // Verify SQLite path remapping & product_runs state reset
      const dstDb = path.join(dstHome, 'relay.db');
      const remappedTitle = spawnSync('sqlite3', [dstDb, `SELECT title FROM plan_projects WHERE project = '${dstProj.replace(/'/g, "''")}';`], { encoding: 'utf8' }).stdout.trim();
      const remappedBase = spawnSync('sqlite3', [dstDb, `SELECT recipe_json FROM baselines WHERE project = '${dstProj.replace(/'/g, "''")}';`], { encoding: 'utf8' }).stdout.trim();
      const remappedCore = spawnSync('sqlite3', [dstDb, `SELECT json FROM project_state WHERE key = 'core.switch:${dstProj.replace(/'/g, "''")}';`], { encoding: 'utf8' }).stdout.trim();
      const runState = spawnSync('sqlite3', [dstDb, `SELECT state FROM product_runs WHERE project = '${dstProj.replace(/'/g, "''")}';`], { encoding: 'utf8' }).stdout.trim();
      assert.equal(remappedTitle, 'My App Roadmap');
      assert.equal(remappedBase, '{"test":"make test"}');
      assert.equal(remappedCore, '"on"');
      assert.equal(runState, 'stopped');
      assert.equal(fs.readFileSync(path.join(dstProj, '.env'), 'utf8'), 'API_KEY=secret123\n');
      assert.equal(fs.statSync(path.join(dstProj, '.env')).mode & 0o777, 0o600);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
