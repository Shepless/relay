import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assetsOf, newer, signedBy, Updater, versionOf, type UpdateState } from './updater';

suite('Updates from GitHub', () => {
  const pair = crypto.generateKeyPairSync('ed25519');
  const key = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const sign = (data: Buffer) => crypto.sign(null, data, pair.privateKey).toString('base64');

  test('a later version is told apart; a pre-release or anything else is never one', () => {
    assert.deepEqual([versionOf('v1.2.3'), versionOf('1.0.0'), versionOf('v1.0.0-beta'), versionOf('main')], [[1, 2, 3], [1, 0, 0], undefined, undefined]);
    assert.deepEqual([newer('1.0.1', '1.0.0'), newer('v1.10.0', '1.9.9'), newer('2.0.0', '2.0.0'), newer('0.9.0', '1.0.0'), newer('1.0.1-rc', '1.0.0')], [true, true, false, false, false]);
  });

  test('a release carries the app and its signature; only what was signed with Relay\'s key is good', () => {
    const release = { tag_name: 'v1.0.1', assets: [{ name: 'Relay-1.0.1-mac-arm64.zip', url: 'z' }, { name: 'Relay-1.0.1-mac-arm64.zip.sig', url: 's' }] };
    assert.deepEqual(assetsOf(release), { zip: release.assets[0], sig: release.assets[1] });
    assert.equal(assetsOf({ tag_name: 'v1.0.1', assets: [release.assets[0]] }), undefined, 'no signature: nothing to install');
    const data = Buffer.from('the app');
    assert.equal(signedBy(data, sign(data), key), true);
    assert.equal(signedBy(Buffer.from('another app'), sign(data), key), false);
    assert.equal(signedBy(data, sign(data)), false, 'signed with another key than Relay\'s');
    assert.equal(signedBy(data, 'not a signature', key), false);
  });

  test('without a gh sign-in, or with no newer release, nothing is downloaded and nothing is said', async () => {
    const told: UpdateState[] = [];
    const calls: string[] = [];
    const fetch = (async (url: string) => (calls.push(url), new Response(JSON.stringify({ tag_name: 'v1.0.0', assets: [] }), { status: 200 }))) as unknown as typeof globalThis.fetch;
    const base = { version: '1.0.0', folder: fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-')), fetch, tell: (state: UpdateState) => told.push(state), log: () => undefined };
    await new Updater({ ...base, token: async () => undefined }).check();
    assert.deepEqual(calls, []);
    await new Updater({ ...base, token: async () => 'token' }).check();
    assert.deepEqual([calls.length, told], [1, []]);
  });

  test('a newer release whose signature is not Relay\'s is never kept', async () => {
    const told: UpdateState[] = [];
    const logged: string[] = [];
    const zip = Buffer.from('a tampered app');
    const fetch = (async (url: string) =>
      url.endsWith('/releases/latest')
        ? new Response(JSON.stringify({ tag_name: 'v1.0.1', assets: [{ name: 'Relay-1.0.1-mac-arm64.zip', url: 'https://api.github.com/zip' }, { name: 'Relay-1.0.1-mac-arm64.zip.sig', url: 'https://api.github.com/sig' }] }))
        : new Response(url.endsWith('/zip') ? zip : sign(Buffer.from('the real app')))) as unknown as typeof globalThis.fetch;
    const updater = new Updater({ version: '1.0.0', folder: fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-')), token: async () => 'token', fetch, tell: (state) => told.push(state), log: (event) => logged.push(event) });
    await updater.check();
    assert.deepEqual([told, updater.state(), logged], [[], null, ['update.bad_signature']]);
    assert.equal(updater.install('/Applications/Relay.app', 1, () => assert.fail('nothing is ready, so nothing quits')), false);
  });

  test('a newer release signed with Relay\'s key is downloaded, unpacked, signed for this Mac and said to be ready, once', async function () {
    // (unpacked with the Mac's own ditto, as the installed app does)
    if (process.platform !== 'darwin') {
      this.skip();
    }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-'));
    fs.mkdirSync(path.join(work, 'Relay.app', 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(work, 'Relay.app', 'Contents', 'MacOS', 'Relay'), '#!/bin/sh\n', { mode: 0o755 });
    const zipFile = path.join(work, 'Relay-1.0.1-mac-arm64.zip');
    execFileSync('ditto', ['-c', '-k', '--keepParent', path.join(work, 'Relay.app'), zipFile]);
    const zip = fs.readFileSync(zipFile);
    const told: UpdateState[] = [];
    let asked = 0;
    const fetch = (async (url: string) =>
      url.endsWith('/releases/latest')
        ? (asked++, new Response(JSON.stringify({ tag_name: 'v1.0.1', assets: [{ name: 'Relay-1.0.1-mac-arm64.zip', url: 'https://api.github.com/zip' }, { name: 'Relay-1.0.1-mac-arm64.zip.sig', url: 'https://api.github.com/sig' }] })))
        : new Response(url.endsWith('/zip') ? zip : sign(zip))) as unknown as typeof globalThis.fetch;
    const folder = path.join(work, 'updates');
    const sealed: string[] = [];
    const updater = new Updater({ version: '1.0.0', folder, token: async () => 'token', fetch, tell: (state) => told.push(state), log: () => undefined, key, seal: async (app) => void sealed.push(app) });
    await updater.check();
    assert.deepEqual([told, updater.state()], [[{ version: '1.0.1' }], { version: '1.0.1' }]);
    assert.deepEqual(sealed, [path.join(folder, '1.0.1', 'Relay.app')]);
    assert.ok(fs.existsSync(path.join(folder, '1.0.1', 'Relay.app', 'Contents', 'MacOS', 'Relay')));
    // (checked again later: the same release is not downloaded or said twice)
    await updater.check();
    assert.deepEqual([asked, told.length], [2, 1]);
  });
});
