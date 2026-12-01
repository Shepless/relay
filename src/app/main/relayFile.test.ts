import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { relayFileCorsDecision, resolveRelayFile } from './relayFile';

suite('relay-file protocol allowlist and CORS', () => {
  let tmp: string;
  let appRoot: string;
  let relayHome: string;
  let projectRoot: string;
  let outsideRoot: string;
  let fakeTmp: string;

  const urlFor = (file: string) => `relay-file://local${pathToFileURL(file).pathname}`;

  setup(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-proto-')));
    appRoot = path.join(tmp, 'app');
    relayHome = path.join(tmp, 'home');
    projectRoot = path.join(tmp, 'proj');
    outsideRoot = path.join(tmp, 'outside');
    fakeTmp = path.join(tmp, 'sys-tmp');

    fs.mkdirSync(path.join(appRoot, 'dist', 'app'), { recursive: true });
    fs.mkdirSync(path.join(relayHome, 'attachments', 'a1'), { recursive: true });
    fs.mkdirSync(path.join(relayHome, 'worktrees', 'w1'), { recursive: true });
    fs.mkdirSync(path.join(relayHome, 'projects', 'abc123def456', 'shown'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, 'docs'), { recursive: true });
    fs.mkdirSync(outsideRoot, { recursive: true });
    fs.mkdirSync(path.join(fakeTmp, 'relay-preview-1'), { recursive: true });
    fs.mkdirSync(path.join(fakeTmp, 'other-app'), { recursive: true });

    fs.writeFileSync(path.join(appRoot, 'dist', 'app', 'pdf.worker.min.mjs'), 'export default 1;');
    fs.writeFileSync(path.join(projectRoot, 'docs', 'chart.png'), 'PNG');
    fs.writeFileSync(path.join(projectRoot, 'docs', 'evil.js'), 'alert(1)');
    fs.writeFileSync(path.join(relayHome, 'attachments', 'a1', 'spec.pdf'), 'PDF');
    fs.writeFileSync(path.join(relayHome, 'worktrees', 'w1', 'img.png'), 'PNG');
    fs.writeFileSync(path.join(relayHome, 'projects', 'abc123def456', 'shown', 'compare.diff'), 'diff');
    fs.writeFileSync(path.join(relayHome, 'projects', 'abc123def456', 'relay.db'), 'sqlite');
    fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'TOP_SECRET');
    fs.writeFileSync(path.join(fakeTmp, 'relay-preview-1', 'shot.png'), 'PNG');
    fs.writeFileSync(path.join(fakeTmp, 'other-app', 'token.txt'), 'OTHER_SECRET');
  });

  teardown(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const opts = () => ({
    appRoot,
    relayHome,
    projects: [{ id: 'abc123def456', root: projectRoot }],
    tmpDir: fakeTmp,
  });

  test('returns 400 on malformed percent-encoding or bad protocol', () => {
    assert.deepEqual(resolveRelayFile('relay-file://local/%E0%A4%A', opts()), { ok: false, status: 400 });
    assert.deepEqual(resolveRelayFile('https://example.com/a.png', opts()), { ok: false, status: 400 });
  });

  test('allows files inside registered project roots, attachments, worktrees, shown, Relay tmp, and dist/app', () => {
    const allowed = [
      path.join(projectRoot, 'docs', 'chart.png'),
      path.join(relayHome, 'attachments', 'a1', 'spec.pdf'),
      path.join(relayHome, 'worktrees', 'w1', 'img.png'),
      path.join(relayHome, 'projects', 'abc123def456', 'shown', 'compare.diff'),
      path.join(fakeTmp, 'relay-preview-1', 'shot.png'),
    ];
    for (const file of allowed) {
      const got = resolveRelayFile(urlFor(file), opts());
      assert.deepEqual(got, { ok: true, file, isScript: false }, file);
    }
    const worker = path.join(appRoot, 'dist', 'app', 'pdf.worker.min.mjs');
    assert.deepEqual(resolveRelayFile(urlFor(worker), opts()), { ok: true, file: worker, isScript: true });
  });

  test('blocks files outside allowlisted roots, symlinks escaping roots, project databases, non-Relay tmp files, and scripts outside dist/app', () => {
    const symlinkEscape = path.join(projectRoot, 'docs', 'link.txt');
    fs.symlinkSync(path.join(outsideRoot, 'secret.txt'), symlinkEscape);

    const denied = [
      path.join(outsideRoot, 'secret.txt'),
      symlinkEscape,
      path.join(projectRoot, 'docs', 'evil.js'),
      path.join(relayHome, 'projects', 'abc123def456', 'relay.db'),
      path.join(fakeTmp, 'other-app', 'token.txt'),
    ];
    for (const file of denied) {
      assert.deepEqual(resolveRelayFile(urlFor(file), opts()), { ok: false, status: 403 }, file);
    }
    assert.deepEqual(resolveRelayFile(urlFor(path.join(projectRoot, 'missing.png')), opts()), { ok: false, status: 404 });
  });

  test('CORS decision never returns wildcard and rejects web or loopback origins', () => {
    assert.deepEqual(relayFileCorsDecision(null), { allow: true });
    assert.deepEqual(relayFileCorsDecision('file://'), { allow: true, origin: 'file://' });
    assert.deepEqual(relayFileCorsDecision('null'), { allow: true, origin: 'null' });
    assert.deepEqual(relayFileCorsDecision('http://127.0.0.1:4000'), { allow: false });
    assert.deepEqual(relayFileCorsDecision('https://evil.example'), { allow: false });
  });
});
