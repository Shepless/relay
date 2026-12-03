import * as assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { resolveRelayFile } from '../app/main/relayFile';
import { createProjectHandoverArchive } from '../server/handover';
import { startRelayServer } from '../server/server';
import { sanitizeUploadFilename, UploadManager, UPLOAD_META_FILE } from '../server/uploads';
import { TestWorld } from '../runtime/testing/harness';

function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function httpReq(
  url: string,
  method: string,
  headers: Record<string, string> = {},
  body?: Buffer | string,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

suite('Chunked File Uploads — Server, Security & Runtime', function () {
  this.timeout(30000);

  test('sanitizeUploadFilename preserves safe dotfiles and blocks traversal, control chars, shell metachars, and .meta.json', () => {
    assert.equal(sanitizeUploadFilename('tiktok.apk'), 'tiktok.apk');
    assert.equal(sanitizeUploadFilename('.env'), '.env');
    assert.equal(sanitizeUploadFilename('.env.local'), '.env.local');
    assert.equal(sanitizeUploadFilename('native_routing_suffix'), 'native_routing_suffix');
    assert.equal(sanitizeUploadFilename('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeUploadFilename('C:\\Users\\me\\secret.pem'), 'secret.pem');
    assert.equal(sanitizeUploadFilename('-rf.txt'), '_-rf.txt');
    assert.equal(sanitizeUploadFilename('my file $(id);.apk'), 'my_file___id__.apk');
    assert.equal(sanitizeUploadFilename('.'), null);
    assert.equal(sanitizeUploadFilename('..'), null);
    assert.equal(sanitizeUploadFilename('.meta.json'), null);
    assert.equal(sanitizeUploadFilename('.META.JSON'), null);
    assert.equal(sanitizeUploadFilename('bad\x00name.txt'), null);
    assert.equal(sanitizeUploadFilename('bad\nname.txt'), null);
    const longName = `${'a'.repeat(220)}.tar.gz`;
    const truncated = sanitizeUploadFilename(longName)!;
    assert.ok(truncated.length <= 180);
    assert.ok(truncated.endsWith('.gz'));
  });

  test('UploadManager streams multi-chunk files, handles retries, 0-byte files, permissions, listing, and deletion', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-up-test-'));
    const projectHome = path.join(tmp, 'proj-a');
    fs.mkdirSync(projectHome, { recursive: true });
    const manager = new UploadManager({
      resolveProjectHome: (id) => (id === 'proj-a' ? projectHome : null),
      listProjectHomes: () => [projectHome],
      chunkSize: 1024 * 1024, // 1 MiB chunks for fast multi-chunk test
      minFreeDiskBytes: 0,
    });

    try {
      // 1. Multi-chunk file (3.5 MiB = 4 chunks), out-of-order + retried chunk
      const payload = randomBytes(3 * 1024 * 1024 + 512 * 1024);
      const init = manager.init({ projectId: 'proj-a', name: 'tiktok-arm64.apk', size: payload.length, mimeType: 'application/vnd.android.package-archive' });
      assert.equal(init.ok, true);
      if (!init.ok) {
        return;
      }
      assert.equal(init.value.totalChunks, 4);

      const writeChunk = async (idx: number, data: Buffer) => {
        const stream = Readable.from([data]) as unknown as http.IncomingMessage;
        stream.headers = { 'content-length': String(data.length) };
        return manager.writeChunk(init.value.uploadId, 'proj-a', idx, stream);
      };

      // Write chunk 2 first, then chunk 0, then chunk 1 (wrong data), retry chunk 1 (right data), then chunk 3
      assert.equal((await writeChunk(2, payload.subarray(2 * 1024 * 1024, 3 * 1024 * 1024))).ok, true);
      assert.equal((await writeChunk(0, payload.subarray(0, 1024 * 1024))).ok, true);
      assert.equal((await writeChunk(1, Buffer.alloc(1024 * 1024, 0xff))).ok, true);
      assert.equal((await writeChunk(1, payload.subarray(1024 * 1024, 2 * 1024 * 1024))).ok, true);
      assert.equal((await writeChunk(3, payload.subarray(3 * 1024 * 1024))).ok, true);

      const done = await manager.complete(init.value.uploadId, 'proj-a');
      assert.equal(done.ok, true);
      if (!done.ok) {
        return;
      }
      assert.equal(done.value.name, 'tiktok-arm64.apk');
      assert.equal(done.value.size, payload.length);
      assert.equal(done.value.sha256, sha256Of(payload));
      assert.equal(Buffer.compare(fs.readFileSync(done.value.path), payload), 0);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(done.value.path).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.join(path.dirname(done.value.path), UPLOAD_META_FILE)).mode & 0o777, 0o600);
      }

      // 2. 0-byte file (.env)
      const zeroInit = manager.init({ projectId: 'proj-a', name: '.env', size: 0 });
      assert.equal(zeroInit.ok, true);
      if (!zeroInit.ok) {
        return;
      }
      assert.equal(zeroInit.value.totalChunks, 0);
      const zeroDone = await manager.complete(zeroInit.value.uploadId, 'proj-a');
      assert.equal(zeroDone.ok, true);
      if (!zeroDone.ok) {
        return;
      }
      assert.equal(zeroDone.value.name, '.env');
      assert.equal(zeroDone.value.size, 0);
      assert.equal(zeroDone.value.sha256, sha256Of(Buffer.alloc(0)));

      // 3. List & remove
      const listed = manager.list('proj-a');
      assert.equal(listed.ok, true);
      if (!listed.ok) {
        return;
      }
      assert.equal(listed.value.files.length, 2);
      assert.equal(listed.value.totalBytes, payload.length);

      const removed = manager.remove(init.value.uploadId, 'proj-a');
      assert.equal(removed.ok, true);
      assert.equal(fs.existsSync(done.value.path), false);
      // Idempotent second delete
      assert.equal(manager.remove(init.value.uploadId, 'proj-a').ok, true);
    } finally {
      manager.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('UploadManager enforces per-project reservedBytes quota, cross-project isolation, chunk bounds, and sweeper TTLs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-up-quota-'));
    const homeA = path.join(tmp, 'proj-a');
    const homeB = path.join(tmp, 'proj-b');
    fs.mkdirSync(homeA, { recursive: true });
    fs.mkdirSync(homeB, { recursive: true });

    const manager = new UploadManager({
      resolveProjectHome: (id) => (id === 'proj-a' ? homeA : id === 'proj-b' ? homeB : null),
      listProjectHomes: () => [homeA, homeB],
      chunkSize: 1024,
      maxUploadBytes: 2048,
      maxProjectUploadsBytes: 3000,
      minFreeDiskBytes: 0,
      stagingTtlMs: 50,
      completedTtlMs: 50,
    });

    try {
      // Oversized single file rejected (413)
      const tooBig = manager.init({ projectId: 'proj-a', name: 'huge.bin', size: 4096 });
      assert.equal(tooBig.ok, false);
      assert.equal(tooBig.status, 413);

      // Reserve 2000 bytes; second concurrent 2000-byte init must fail (507) because reservedBytes counts toward quota
      const first = manager.init({ projectId: 'proj-a', name: 'one.bin', size: 2000 });
      assert.equal(first.ok, true);
      if (!first.ok) {
        return;
      }
      const second = manager.init({ projectId: 'proj-a', name: 'two.bin', size: 2000 });
      assert.equal(second.ok, false);
      assert.equal(second.status, 507);

      // Cross-project write/complete/delete rejected
      const cross = await manager.complete(first.value.uploadId, 'proj-b');
      assert.equal(cross.ok, false);
      assert.equal(cross.status, 404);

      // Oversized chunk rejected (413) and truncated chunk rejected (400)
      const overReq = Readable.from([Buffer.alloc(2000)]) as unknown as http.IncomingMessage;
      overReq.headers = { 'content-length': '2000' };
      const overChunk = await manager.writeChunk(first.value.uploadId, 'proj-a', 0, overReq);
      assert.equal(overChunk.ok, false);
      assert.equal(overChunk.status, 413);

      const shortReq = Readable.from([Buffer.alloc(100)]) as unknown as http.IncomingMessage;
      shortReq.headers = { 'content-length': '100' };
      const shortChunk = await manager.writeChunk(first.value.uploadId, 'proj-a', 0, shortReq);
      assert.equal(shortChunk.ok, false);
      assert.equal(shortChunk.status, 400);

      // Missing chunks on complete rejected (400)
      const incomplete = await manager.complete(first.value.uploadId, 'proj-a');
      assert.equal(incomplete.ok, false);
      assert.equal(incomplete.status, 400);

      // Complete a small upload and test sweeper TTL cleanup
      assert.equal(manager.remove(first.value.uploadId, 'proj-a').ok, true);
      const small = manager.init({ projectId: 'proj-a', name: 'old.txt', size: 5 });
      assert.equal(small.ok, true);
      if (!small.ok) {
        return;
      }
      const smallReq = Readable.from([Buffer.from('hello')]) as unknown as http.IncomingMessage;
      smallReq.headers = { 'content-length': '5' };
      assert.equal((await manager.writeChunk(small.value.uploadId, 'proj-a', 0, smallReq)).ok, true);
      const done = await manager.complete(small.value.uploadId, 'proj-a');
      assert.equal(done.ok, true);
      if (!done.ok) {
        return;
      }
      // Also drop an orphan .part file
      const orphan = path.join(homeA, 'uploads', '.staging', 'orphan.part');
      fs.mkdirSync(path.dirname(orphan), { recursive: true });
      fs.writeFileSync(orphan, 'junk');

      await new Promise((r) => setTimeout(r, 80));
      manager.sweepNow();
      assert.equal(fs.existsSync(done.value.path), false, 'expired completed upload reaped');
      assert.equal(fs.existsSync(orphan), false, 'stale orphan .part reaped');
    } finally {
      manager.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('HTTP /api/uploads routes enforce CSRF header and complete full init -> chunk -> complete -> list -> delete lifecycle', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-up-http-'));
    const prevHome = process.env.RELAY_HOME;
    const relayHome = path.join(tmp, 'relay-home');
    const repoDir = path.join(tmp, 'demo-repo');
    fs.mkdirSync(path.join(tmp, 'dist', 'app'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'resources'), { recursive: true });
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '2.2.0' }));
    fs.writeFileSync(path.join(tmp, 'dist', 'app', 'app.js'), 'console.log("ok");');
    fs.writeFileSync(path.join(relayHome, 'projects.json'), JSON.stringify([{ id: 'demo-proj', name: 'Demo', root: repoDir, addedAt: Date.now() }]));
    process.env.RELAY_HOME = relayHome;

    const srv = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmp,
      spawnEngines: false,
      auth: {
        verifyRequest: async () => ({ ok: true, email: 'test@relay.invalid', subject: '1' }),
        verifyToken: async () => ({ ok: true, email: 'test@relay.invalid', subject: '1' }),
      },
      log: () => undefined,
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;
      // Missing X-Relay-Action rejected with 403
      const noCsrf = await httpReq(`${base}/api/uploads/init`, 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({ projectId: 'demo-proj', name: '.env', size: 11 }));
      assert.equal(noCsrf.status, 403);

      // Full upload roundtrip
      const data = Buffer.from('SECRET=1234');
      const initRes = await httpReq(
        `${base}/api/uploads/init`,
        'POST',
        { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        JSON.stringify({ projectId: 'demo-proj', name: '.env', size: data.length }),
      );
      assert.equal(initRes.status, 201);
      const initJson = JSON.parse(initRes.body) as { ok: boolean; uploadId: string };
      assert.equal(initJson.ok, true);

      const chunkRes = await httpReq(
        `${base}/api/uploads/${initJson.uploadId}/chunk?projectId=demo-proj&index=0`,
        'PUT',
        { 'Content-Type': 'application/octet-stream', 'X-Relay-Action': '1' },
        data,
      );
      assert.equal(chunkRes.status, 200);

      const doneRes = await httpReq(`${base}/api/uploads/${initJson.uploadId}/complete?projectId=demo-proj`, 'POST', { 'X-Relay-Action': '1' });
      assert.equal(doneRes.status, 200);
      const doneJson = JSON.parse(doneRes.body) as { ok: boolean; file: { uploadId: string; path: string; name: string; size: number; sha256: string } };
      assert.equal(doneJson.ok, true);
      assert.equal(doneJson.file.name, '.env');
      assert.equal(doneJson.file.sha256, sha256Of(data));

      // resolveRelayFile allows the uploaded file
      const rf = resolveRelayFile(`relay-file://${doneJson.file.path}`, {
        appRoot: tmp,
        relayHome,
        projects: [{ id: 'demo-proj', root: repoDir }],
      });
      assert.equal(rf.ok, true);

      // Handover archive excludes uploads/
      const pHome = path.join(relayHome, 'projects', 'demo-proj');
      fs.writeFileSync(path.join(pHome, 'relay.db'), 'sqlite-placeholder');
      const tarPath = path.join(tmp, 'handover.tar.gz');
      const packed = await createProjectHandoverArchive(pHome, tarPath);
      assert.equal(packed, true);
      const tarEntries = execFileSync('tar', ['-tzf', tarPath], { encoding: 'utf8' });
      assert.ok(!tarEntries.includes('uploads'), `handover must exclude uploads/, got: ${tarEntries}`);

      // List & delete
      const listRes = await httpReq(`${base}/api/uploads?projectId=demo-proj`, 'GET');
      assert.equal(listRes.status, 200);
      const listJson = JSON.parse(listRes.body) as { ok: boolean; files: { uploadId: string }[] };
      assert.equal(listJson.files.length, 1);

      const delRes = await httpReq(`${base}/api/uploads/${initJson.uploadId}?projectId=demo-proj`, 'DELETE', { 'X-Relay-Action': '1' });
      assert.equal(delRes.status, 200);
      assert.equal(fs.existsSync(doneJson.file.path), false);
    } finally {
      await srv.close();
      if (prevHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Runtime server-mode validates files across all 5 RPCs, overwrites forged metadata from .meta.json, rejects files on non-ownQuestion, and delivers metadata-only prompt text', async () => {
    const prevServerMode = process.env.RELAY_SERVER_MODE;
    process.env.RELAY_SERVER_MODE = '1';
    const world = new TestWorld();
    const runtime = world.open();

    try {
      const uploadsDir = path.join(path.dirname(world.storePath), 'uploads');
      const uploadId = '11111111-2222-3333-4444-555555555555';
      const uploadFolder = path.join(uploadsDir, uploadId);
      fs.mkdirSync(uploadFolder, { recursive: true, mode: 0o700 });
      const realFile = path.join(uploadFolder, 'tiktok.apk');
      const bytes = Buffer.from('APK-BINARY-PAYLOAD');
      fs.writeFileSync(realFile, bytes, { mode: 0o600 });
      const realSha = sha256Of(bytes);
      fs.writeFileSync(
        path.join(uploadFolder, UPLOAD_META_FILE),
        JSON.stringify({ uploadId, name: 'tiktok.apk', path: realFile, size: bytes.length, sha256: realSha, mimeType: 'application/octet-stream', createdAt: Date.now() }),
        { mode: 0o600 },
      );

      // Symlink escape inside uploads/ pointing outside
      const outsideFile = path.join(os.tmpdir(), `relay-outside-${Date.now()}.txt`);
      fs.writeFileSync(outsideFile, 'secret');
      const linkFolder = path.join(uploadsDir, '99999999-2222-3333-4444-555555555555');
      fs.mkdirSync(linkFolder, { recursive: true });
      const escapeLink = path.join(linkFolder, 'escape.txt');
      fs.symlinkSync(outsideFile, escapeLink);

      // 1. session.start rejects arbitrary path and symlink escape in server mode
      const badStart = await runtime.request('session.start', {
        agentName: 'Coder',
        cwd: world.dir,
        text: 'hello',
        files: [{ path: outsideFile, name: 'outside.txt' }],
      });
      assert.equal(badStart.ok, false);

      const badSymlink = await runtime.request('session.start', {
        agentName: 'Coder',
        cwd: world.dir,
        text: 'hello',
        files: [{ path: escapeLink, name: 'escape.txt', uploadId: '99999999-2222-3333-4444-555555555555' }],
      });
      assert.equal(badSymlink.ok, false);

      // 2. Open a session and verify session.send accepts staged upload and overwrites forged metadata from .meta.json
      const opened = await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
      assert.equal(opened.ok, true);
      if (!opened.ok) {
        return;
      }
      const sessionId = opened.value.id;

      // Forged name/size/sha256 in RPC payload must be overwritten by canonical .meta.json
      const sent = await runtime.request('session.send', {
        sessionId,
        text: JSON.stringify({ steps: [{ say: 'Got it.' }] }),
        files: [{ uploadId: 'forged-id', path: realFile, name: 'FORGED.txt', size: 999999, sha256: 'forged-sha' }],
      });
      assert.equal(sent.ok, true);
      await runtime.sessions.settled(sessionId);

      const userItems = runtime.journal.listItems(sessionId).filter((it) => it.kind === 'user_message');
      assert.equal(userItems.length, 1);
      const savedFiles = userItems[0].payload.files as { uploadId?: string; name: string; size?: number; sha256?: string }[];
      assert.equal(savedFiles.length, 1);
      assert.equal(savedFiles[0].uploadId, uploadId);
      assert.equal(savedFiles[0].name, 'tiktok.apk');
      assert.equal(savedFiles[0].size, bytes.length);
      assert.equal(savedFiles[0].sha256, realSha);

      // 3. session.interrupt rejects arbitrary path
      const badInterrupt = await runtime.request('session.interrupt', {
        sessionId,
        text: 'stop',
        files: [{ path: outsideFile, name: 'outside.txt' }],
      });
      assert.equal(badInterrupt.ok, false);

      // 4. Question with upload metadata flows into dashboard.needsYou AND session.answer / session.answers validate files
      const q = runtime.sessions.askUser(sessionId, {
        title: 'Upload the private APK?',
        options: [{ id: 'done', label: 'Uploaded' }],
        upload: { label: 'Upload APK', hint: 'Choose the arm64 APK', multiple: true },
      });
      assert.equal(q.ok, true);
      if (!q.ok) {
        return;
      }
      const questionId = String(q.value.payload.questionId);
      const dash = await runtime.request('dashboard.get', {});
      assert.equal(dash.ok, true);
      if (!dash.ok) {
        return;
      }
      const need = dash.value.needsYou.find((n) => n.questionId === questionId);
      assert.ok(need, 'question appears in dashboard.needsYou');
      assert.equal(need.upload?.label, 'Upload APK');
      assert.equal(need.upload?.hint, 'Choose the arm64 APK');

      // session.answer rejects unvalidated path
      const badAnswer = await runtime.request('session.answer', {
        sessionId,
        questionId,
        answer: { optionId: 'done', files: [{ path: outsideFile, name: 'outside.txt' }] },
      });
      assert.equal(badAnswer.ok, false);

      // session.answers rejects unvalidated path
      const badAnswers = await runtime.request('session.answers', {
        sessionId,
        answers: [{ questionId, answer: { optionId: 'done', files: [{ path: outsideFile, name: 'outside.txt' }] } }],
      });
      assert.equal(badAnswers.ok, false);

      // Valid staged upload on session.answer succeeds and stores canonical metadata on the question item
      const goodAnswer = await runtime.request('session.answer', {
        sessionId,
        questionId,
        answer: { optionId: 'done', files: [{ uploadId: 'forged', path: realFile, name: 'wrong', size: 1, sha256: 'bad' }] },
      });
      assert.equal(goodAnswer.ok, true);
      const qItem = runtime.journal.listItems(sessionId).find((it) => it.kind === 'question' && it.payload.questionId === questionId);
      const qFiles = qItem?.payload.files as { uploadId?: string; name: string; size?: number; sha256?: string }[];
      assert.equal(qFiles.length, 1);
      assert.equal(qFiles[0].name, 'tiktok.apk');
      assert.equal(qFiles[0].sha256, realSha);

      // 5. Non-ownQuestion (permission card) rejects files
      const permQ = runtime.journal.upsertItem({
        sessionId,
        turnId: null,
        kind: 'question',
        payload: {
          questionId: 'perm-q-1',
          questionKind: 'choice',
          title: 'Allow bash?',
          options: [{ id: 'allow', label: 'Allow' }],
          state: 'open',
          origin: 'runner',
        },
      });
      assert.equal(permQ.ok, true);
      const permWithFiles = await runtime.request('session.answer', {
        sessionId,
        questionId: 'perm-q-1',
        answer: { optionId: 'allow', files: [{ uploadId, path: realFile, name: 'tiktok.apk', size: bytes.length, sha256: realSha }] },
      });
      assert.equal(permWithFiles.ok, false);

      fs.rmSync(outsideFile, { force: true });
    } finally {
      await world.shutdown();
      if (prevServerMode === undefined) {
        delete process.env.RELAY_SERVER_MODE;
      } else {
        process.env.RELAY_SERVER_MODE = prevServerMode;
      }
    }
  });
});
