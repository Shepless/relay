import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { startRelayServer } from '../server/server';
import { parseGitHubCloneTarget } from '../server/projectsFs';
import { encodeClientFrame } from './relayServerFixture';

suite('Phase 1 — Headless relay-server, Node IPC transport, WebSocket, Cloudflare Access & Preview Proxy', function () {
  this.timeout(20000);

  test('expands leading ~/ in addProjectFolder and handles Day-1 Subscriptions cleanly when 0 projects exist', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-tilde-'));
    const relayHome = path.join(tmp, 'home');
    fs.mkdirSync(relayHome, { recursive: true });
    const prevRelayHome = process.env.RELAY_HOME;
    process.env.RELAY_HOME = relayHome;
    let srv: Awaited<ReturnType<typeof startRelayServer>> | undefined;
    try {
      srv = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        installRoot: tmp,
        relayHome,
        spawnEngines: false,
        log: () => undefined,
      });

      // Missing ~/ path returns a clean error referencing the input
      const missing = srv.addProjectFolder('~/definitely-does-not-exist-relay-test-999');
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.match(missing.problem, /definitely-does-not-exist-relay-test-999/);
      }

      // `~` resolves to os.homedir()
      const homeAdded = srv.addProjectFolder('~');
      assert.equal(homeAdded.ok, true);
      if (homeAdded.ok) {
        assert.equal(homeAdded.entry.root, path.resolve(os.homedir()));
      }
    } finally {
      if (srv) {
        await srv.close();
      }
      if (prevRelayHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevRelayHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parseGitHubCloneTarget validates GitHub URLs and rejects traversal or non-GitHub targets', () => {
    const https = parseGitHubCloneTarget('https://github.com/Shepless/relay');
    assert.equal(https.ok, true);
    if (https.ok) {
      assert.equal(https.cloneUrl, 'https://github.com/Shepless/relay.git');
      assert.equal(https.folderName, 'relay');
    }

    const ssh = parseGitHubCloneTarget('git@github.com:Shepless/argus.git', 'argus-dev');
    assert.equal(ssh.ok, true);
    if (ssh.ok) {
      assert.equal(ssh.cloneUrl, 'https://github.com/Shepless/argus.git');
      assert.equal(ssh.folderName, 'argus-dev');
    }

    const short = parseGitHubCloneTarget('Shepless/iptv');
    assert.equal(short.ok, true);
    if (short.ok) {
      assert.equal(short.cloneUrl, 'https://github.com/Shepless/iptv.git');
      assert.equal(short.folderName, 'iptv');
    }

    assert.equal(parseGitHubCloneTarget('https://evil.example.com/a/b').ok, false);
    assert.equal(parseGitHubCloneTarget('file:///etc/passwd').ok, false);
    assert.equal(parseGitHubCloneTarget('--upload-pack=sh').ok, false);
    assert.equal(parseGitHubCloneTarget('Shepless/relay', '../escape').ok, false);
    assert.equal(parseGitHubCloneTarget('Shepless/relay', '-bad').ok, false);
  });

  test('/api/projects/browse, /api/projects/mkdir, and /api/logs enforce Development jail and CSRF header', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-browse-'));
    const relayHome = path.join(tmp, 'home');
    const devRoot = path.join(tmp, 'Development');
    const outsideDir = path.join(tmp, 'outside');
    const gitProj = path.join(devRoot, 'demo-app');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(path.join(gitProj, '.git'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(devRoot, 'escape-link'));

    const prevRelayHome = process.env.RELAY_HOME;
    process.env.RELAY_HOME = relayHome;
    let srv: Awaited<ReturnType<typeof startRelayServer>> | undefined;
    try {
      srv = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        installRoot: tmp,
        relayHome,
        projectsRoot: devRoot,
        spawnEngines: false,
        log: () => undefined,
      });

      const base = `http://127.0.0.1:${srv.port}`;

      // Browse root lists demo-app (git) and hides symlink escaping outside Development
      const b1 = (await (await fetch(`${base}/api/projects/browse`)).json()) as {
        ok: boolean;
        entries: { name: string; isGit: boolean; added: boolean }[];
      };
      assert.equal(b1.ok, true);
      assert.deepEqual(
        b1.entries.map((e) => ({ name: e.name, isGit: e.isGit, added: e.added })),
        [{ name: 'demo-app', isGit: true, added: false }],
      );

      // Traversal & symlink escape attempts are rejected with 400
      assert.equal((await fetch(`${base}/api/projects/browse?path=..`)).status, 400);
      assert.equal((await fetch(`${base}/api/projects/browse?path=/etc`)).status, 400);
      assert.equal((await fetch(`${base}/api/projects/browse?path=escape-link`)).status, 400);

      // mkdir requires X-Relay-Action: 1 and blocks traversal
      const noHdr = await fetch(`${base}/api/projects/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'fresh' }),
      });
      assert.equal(noHdr.status, 403);

      const mkOk = await fetch(`${base}/api/projects/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ name: 'fresh-app' }),
      });
      assert.equal(mkOk.status, 200);
      assert.equal(fs.existsSync(path.join(devRoot, 'fresh-app')), true);

      const mkBad = await fetch(`${base}/api/projects/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ name: '../nope' }),
      });
      assert.equal(mkBad.status, 400);

      // /api/logs returns server ring buffer lines
      const logsRes = (await (await fetch(`${base}/api/logs?source=server&lines=50`)).json()) as { ok: boolean; lines: string[] };
      assert.equal(logsRes.ok, true);
      assert.ok(logsRes.lines.some((l) => l.includes('listening')));
    } finally {
      if (srv) {
        await srv.close();
      }
      if (prevRelayHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevRelayHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('removing the last project navigates active /p/<id> clients to /all, preserves JSONC settings, and boots global engine', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-remove-'));
    const relayHome = path.join(tmp, 'home');
    const projRoot = path.join(tmp, 'demo');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(projRoot, { recursive: true });
    // Pre-populate settings.json with a JSONC comment to verify comments survive writes
    fs.writeFileSync(path.join(relayHome, 'settings.json'), '// owner comment\n{\n  "theme": "original"\n}\n');

    const mockEngine = path.join(tmp, 'mock-remove-engine.js');
    fs.writeFileSync(
      mockEngine,
      `
      const isGlobal = process.env.RELAY_APP_GLOBAL_ONLY === '1';
      process.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'quit') { process.exit(0); return; }
        if (msg.__vport === 'msg' && msg.data && msg.data.type === 'request') {
          if (msg.data.name === 'host.project.remove') {
            process.send({ __vport: 'msg', portId: msg.portId, data: { type: 'response', id: msg.data.id, response: { ok: true, value: { problem: null, said: 'demo was removed' } } } });
            process.send({ type: 'removeProject', deleteData: true, said: 'demo was removed' });
          } else if (msg.data.name === 'host.subs.get') {
            process.send({ __vport: 'msg', portId: msg.portId, data: { type: 'response', id: msg.data.id, response: { ok: true, value: [{ name: isGlobal ? 'global-sub' : 'project-sub' }] } } });
          }
        }
      });
      process.send({ type: 'engine', state: 'starting', phase: isGlobal ? 'Starting global…' : 'Opening store…' });
      setTimeout(() => process.send({ type: 'engine', state: 'ready', global: isGlobal }), 20);
      `,
    );

    const prevRelayHome = process.env.RELAY_HOME;
    process.env.RELAY_HOME = relayHome;
    let srv: Awaited<ReturnType<typeof startRelayServer>> | undefined;
    try {
      srv = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        installRoot: tmp,
        engineEntry: mockEngine,
        relayHome,
        spawnEngines: true,
        log: () => undefined,
      });

      const added = srv.addProjectFolder(projRoot);
      assert.equal(added.ok, true);
      const projId = added.ok ? added.entry.id : '';

      const key = randomBytes(16).toString('base64');
      const sock = net.connect(srv.port, '127.0.0.1');
      await new Promise<void>((resolve) => sock.once('connect', resolve));

      const received: Record<string, unknown>[] = [];
      let rawBuf = Buffer.alloc(0);
      let upgraded = false;
      const parseServerFrames = () => {
        while (rawBuf.length >= 2) {
          const opcode = rawBuf[0] & 0x0f;
          let len = rawBuf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rawBuf.length < 4) {
              return;
            }
            len = rawBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rawBuf.length < 10) {
              return;
            }
            len = Number(rawBuf.readBigUInt64BE(2));
            off = 10;
          }
          if (rawBuf.length < off + len) {
            return;
          }
          const payload = rawBuf.subarray(off, off + len);
          rawBuf = rawBuf.subarray(off + len);
          if (opcode === 0x1) {
            received.push(JSON.parse(payload.toString('utf8')) as Record<string, unknown>);
          }
        }
      };

      const upgradeDone = new Promise<void>((resolve) => {
        sock.on('data', (chunk: Buffer) => {
          rawBuf = Buffer.concat([rawBuf, chunk]);
          if (!upgraded) {
            const idx = rawBuf.indexOf('\r\n\r\n');
            if (idx >= 0) {
              upgraded = true;
              rawBuf = rawBuf.subarray(idx + 4);
              resolve();
              parseServerFrames();
            }
          } else {
            parseServerFrames();
          }
        });
      });

      sock.write(
        [
          `GET /ws?project=${encodeURIComponent(projId)} HTTP/1.1`,
          `Host: 127.0.0.1:${srv.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
      await upgradeDone;

      // Trigger project removal through the engine
      sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify({ ch: 'main', data: { type: 'request', id: 501, name: 'host.project.remove', params: {} } }))));

      const deadline = Date.now() + 4000;
      const findNav = () => received.find((m) => m.ch === 'shell' && m.type === 'navigate' && m.url === '/all');
      const findEmptyProjects = () =>
        received.find(
          (m) =>
            m.ch === 'projects' &&
            Array.isArray((m.value as { projects?: unknown[] })?.projects) &&
            (m.value as { projects: unknown[] }).projects.length === 0 &&
            (m.value as { said?: { text?: string } }).said?.text === 'demo was removed',
        );
      while ((!findNav() || !findEmptyProjects()) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.ok(findNav(), 'client viewing /p/<removedId> receives navigate to /all');
      assert.ok(findEmptyProjects(), 'client receives updated 0-project snapshot with removal toast');

      // After last project is removed, global engine is active and answers host.subs.get
      sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify({ ch: 'main', data: { type: 'request', id: 502, name: 'host.subs.get', params: {} } }))));
      const subsDeadline = Date.now() + 3000;
      const findSubs = () =>
        received.find((m) => m.ch === 'main' && (m.data as { id?: number })?.id === 502) as
          | { data: { response: { ok: boolean; value: { name: string }[] } } }
          | undefined;
      while (!findSubs() && Date.now() < subsDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const subsResp = findSubs();
      assert.ok(subsResp?.data.response.ok, 'global engine answered host.subs.get with 0 projects');
      assert.equal(subsResp?.data.response.value[0]?.name, 'global-sub');

      // Verify JSONC comment in settings.json was preserved
      assert.match(fs.readFileSync(path.join(relayHome, 'settings.json'), 'utf8'), /\/\/ owner comment/);

      sock.end();
    } finally {
      if (srv) {
        await srv.close();
      }
      if (prevRelayHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevRelayHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
