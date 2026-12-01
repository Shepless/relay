import * as assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assetsOf, checkDue, latestAnswer, latestHeaders, lockHolder, newer, signedBy, UPDATE_SCHEDULE, Updater, versionOf, type UpdateState } from './updater';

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

  test('when it looks: 15 s after start, every 5 minutes, and whenever the window comes to the front; a look under way is joined, never doubled', () => {
    assert.deepEqual(UPDATE_SCHEDULE, { firstMs: 15_000, everyMs: 5 * 60_000, onFocus: true });
    assert.deepEqual([checkDue('start', false), checkDue('timer', false), checkDue('asked', false), checkDue('focus', false)], [true, true, true, true]);
    assert.deepEqual([checkDue('focus', true), checkDue('timer', true)], [false, false]);
  });

  test('GitHub is asked with the token and the last settled answer\'s ETag; 304 means nothing newer, 404 no release, anything else not 2xx a failure', () => {
    assert.equal(latestHeaders('t', undefined).Authorization, 'Bearer t');
    assert.equal('If-None-Match' in latestHeaders('t', undefined), false);
    assert.equal(latestHeaders('t', { etag: 'W/"abc"' })['If-None-Match'], 'W/"abc"');
    assert.deepEqual([304, 404, 200, 403, 500].map(latestAnswer), ['unchanged', 'none', 'release', 'failed', 'failed']);
  });

  test('every outcome of a look is logged, "nothing newer" with the latest version; the next look sends its ETag, and a 304 is "nothing newer"', async () => {
    const logged: [string, unknown][] = [];
    const sent: (string | undefined)[] = [];
    let answer = (): Response => new Response(JSON.stringify({ tag_name: 'v1.0.0', assets: [] }), { status: 200, headers: { etag: 'W/"one"' } });
    const fetch = (async (_url: string, init?: { headers?: Record<string, string> }) => (sent.push(init?.headers?.['If-None-Match']), answer())) as unknown as typeof globalThis.fetch;
    const updater = new Updater({ version: '1.0.0', folder: fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-')), token: async () => 'token', fetch, tell: () => undefined, log: (event, facts) => logged.push([event, facts]) });
    await updater.checkIfDue('start');
    assert.deepEqual(logged, [['update.none', { latest: '1.0.0', running: '1.0.0' }]]);
    answer = () => new Response(null, { status: 304 });
    await updater.checkIfDue('focus');
    assert.deepEqual(logged.at(-1), ['update.none', { latest: 'unchanged', running: '1.0.0' }]);
    // (a failure forgets the ETag: the next look reads the release whole)
    answer = () => new Response('', { status: 500 });
    await updater.checkIfDue('timer');
    assert.deepEqual(logged.at(-1), ['update.check_failed', { error: 'GitHub answered 500' }]);
    answer = () => new Response(JSON.stringify({ tag_name: 'v1.0.1-rc', assets: [], prerelease: true }), { status: 200 });
    await updater.checkIfDue('asked');
    assert.deepEqual(logged.at(-1), ['update.none', { latest: '1.0.1-rc', running: '1.0.0', prerelease: true }]);
    assert.deepEqual(sent, [undefined, 'W/"one"', 'W/"one"', undefined]);
    answer = () => new Response('', { status: 404 });
    await updater.check();
    assert.deepEqual(logged.at(-1), ['update.none', { latest: null, running: '1.0.0' }]);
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
    assert.deepEqual([told, updater.state(), logged], [[], null, ['update.found', 'update.bad_signature']]);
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

  test('downloads no longer of use are removed when asked: every version folder but the one ready, nothing else, and nothing while an install holds the lock (no download needed, so on any computer)', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-'));
    const app = (version: string) => (fs.mkdirSync(path.join(folder, version, 'Relay.app', 'Contents'), { recursive: true }), fs.writeFileSync(path.join(folder, version, 'Relay.app', 'Contents', 'Info.plist'), 'x'));
    ['2.1.5', '2.1.7', '2.1.8'].forEach(app);
    fs.writeFileSync(path.join(folder, 'update.log'), 'a line\n');
    fs.writeFileSync(path.join(folder, 'swap-app.sh'), '#!/bin/sh\n');
    fs.mkdirSync(path.join(folder, 'notes'));
    const logged: [string, unknown][] = [];
    const updater = new Updater({ version: '2.1.7', folder, token: async () => undefined, fetch: globalThis.fetch, tell: () => undefined, log: (event, facts) => logged.push([event, facts]) });
    // An install under way (another Relay's app:install, or a swap still copying): nothing is touched
    const lock = path.join(folder, 'installing.lock');
    fs.writeFileSync(lock, `${process.pid} 0\n`);
    await updater.prune();
    assert.deepEqual(fs.readdirSync(folder).sort(), ['2.1.5', '2.1.7', '2.1.8', 'installing.lock', 'notes', 'swap-app.sh', 'update.log']);
    assert.deepEqual(logged.at(-1), ['update.prune_skipped', { holder: process.pid }]);
    fs.rmSync(lock);
    // 2.1.9 is ready: every other version goes (2.1.8 too, never made ready in this run: a download is always written afresh)
    app('2.1.9');
    (updater as unknown as { ready: { version: string; app: string } }).ready = { version: '2.1.9', app: path.join(folder, '2.1.9', 'Relay.app') };
    await updater.prune();
    assert.deepEqual(fs.readdirSync(folder).sort(), ['2.1.9', 'notes', 'swap-app.sh', 'update.log']);
    assert.deepEqual(logged.filter(([event]) => event === 'update.pruned').map(([, facts]) => (facts as { version: string }).version).sort(), ['2.1.5', '2.1.7', '2.1.8']);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test('"Don\'t quit" after "Update to" calls the install off: its swap script is stopped and its lock let go, so a later quit swaps nothing and "Update to" works again; another install holding the lock is said, never a dead button', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-'));
    const folder = path.join(work, 'updates');
    fs.mkdirSync(folder, { recursive: true });
    const lock = path.join(folder, 'installing.lock');
    // (a stand-in for swap-app.sh's update: takes the lock, then waits for Relay to quit; it swaps and opens nothing)
    const script = path.join(work, 'swap.sh');
    fs.writeFileSync(script, ['#!/bin/sh', 'lock=$4 relay=$5', '( set -C; echo "$$ 0" > "$lock" ) 2>/dev/null || exit 3', 'while kill -0 "$relay" 2>/dev/null; do sleep 1; done', 'rm -f "$lock"', 'echo swapped >> "$(dirname "$lock")/swapped"', ''].join('\n'));
    // (Relay, as the script sees it: a process the test ends)
    const relay = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
    const logged: string[] = [];
    const updater = new Updater({ version: '1.0.0', folder, token: async () => undefined, fetch: globalThis.fetch, tell: () => undefined, log: (event) => logged.push(event), swapScript: script });
    (updater as unknown as { ready: { version: string; app: string } }).ready = { version: '1.0.1', app: path.join(folder, '1.0.1', 'Relay.app') };
    const holderNow = async (what: string, want: (pid: number | undefined) => boolean) => {
      const deadline = Date.now() + 5000;
      while (!want(lockHolder(lock))) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return lockHolder(lock);
    };
    let quits = 0;
    const busy: string[] = [];
    try {
      assert.equal(updater.install('/nowhere/Relay.app', relay.pid as number, () => quits++), true);
      const first = await holderNow('the script to take the lock', (pid) => pid !== undefined);
      // (pressed again while it waits: the same install carries on, no second script)
      assert.equal(updater.install('/nowhere/Relay.app', relay.pid as number, () => quits++), true);
      assert.deepEqual([quits, lockHolder(lock)], [2, first]);
      // The owner says "Don't quit": the script is gone, and so is its lock
      updater.disarm();
      await holderNow('the lock to be let go', (pid) => pid === undefined);
      assert.equal(fs.existsSync(lock), false);
      assert.equal(logged.includes('update.install_cancelled'), true);
      // "Update to" works again: a new script, and Relay quits for it
      assert.equal(updater.install('/nowhere/Relay.app', relay.pid as number, () => quits++), true);
      const second = await holderNow('a new script to take the lock', (pid) => pid !== undefined);
      assert.notEqual(second, first);
      updater.disarm();
      await holderNow('the lock to be let go', (pid) => pid === undefined);
      // Another install holds the lock: refused, and said
      fs.writeFileSync(lock, `${process.pid} 0\n`);
      assert.equal(updater.install('/nowhere/Relay.app', relay.pid as number, () => quits++, (said) => busy.push(said)), false);
      assert.deepEqual(busy, [`Relay is already being installed (process ${process.pid}), so this update waits until that install is over.`]);
      assert.equal(quits, 3);
      updater.disarm();
      assert.equal(fs.existsSync(lock), true, 'another install\'s lock is never let go');
    } finally {
      updater.disarm();
      relay.kill();
    }
    // (Relay gone now: no script was left to swap it)
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(fs.existsSync(path.join(folder, 'swapped')), false);
    fs.rmSync(work, { recursive: true, force: true });
  });

  test('downloads no longer of use are removed: every version folder but the one ready, never the log or the lock, and nothing while an install holds the lock', async function () {
    if (process.platform !== 'darwin') {
      this.skip();
    }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-'));
    fs.mkdirSync(path.join(work, 'Relay.app', 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(work, 'Relay.app', 'Contents', 'MacOS', 'Relay'), '#!/bin/sh\n', { mode: 0o755 });
    const zipFile = path.join(work, 'Relay-2.1.8-mac-arm64.zip');
    execFileSync('ditto', ['-c', '-k', '--keepParent', path.join(work, 'Relay.app'), zipFile]);
    const zip = fs.readFileSync(zipFile);
    let latest = '2.1.7';
    const fetch = (async (url: string) =>
      url.endsWith('/releases/latest')
        ? new Response(JSON.stringify({ tag_name: `v${latest}`, assets: [{ name: `Relay-${latest}-mac-arm64.zip`, url: 'https://api.github.com/zip' }, { name: `Relay-${latest}-mac-arm64.zip.sig`, url: 'https://api.github.com/sig' }] }))
        : new Response(url.endsWith('/zip') ? zip : sign(zip))) as unknown as typeof globalThis.fetch;
    const folder = path.join(work, 'updates');
    const old = (version: string) => fs.mkdirSync(path.join(folder, version, 'Relay.app'), { recursive: true });
    old('2.1.5');
    old('2.1.6');
    fs.mkdirSync(path.join(folder, 'notes'));
    fs.writeFileSync(path.join(folder, 'update.log'), 'a line\n');
    fs.writeFileSync(path.join(folder, 'swap-app.sh'), '#!/bin/sh\n');
    // (a lock whose process is gone holds nothing)
    fs.writeFileSync(path.join(folder, 'installing.lock'), '999999 0\n');
    const logged: [string, unknown][] = [];
    const updater = new Updater({ version: '2.1.7', folder, token: async () => 'token', fetch, tell: () => undefined, log: (event, facts) => void logged.push([event, facts]), key, seal: async () => undefined });
    const left = () => fs.readdirSync(folder).sort();
    // (a lock held by a live process: an install is under way, so nothing is touched)
    fs.writeFileSync(path.join(folder, 'installing.lock'), `${process.pid} 0\n`);
    await updater.check();
    assert.deepEqual(left(), ['2.1.5', '2.1.6', 'installing.lock', 'notes', 'swap-app.sh', 'update.log']);
    fs.writeFileSync(path.join(folder, 'installing.lock'), '999999 0\n');
    await updater.check();
    assert.deepEqual(left(), ['installing.lock', 'notes', 'swap-app.sh', 'update.log'], 'put in place some other way, and older than this app: let go');
    assert.deepEqual(logged.filter(([event]) => event === 'update.pruned'), [['update.pruned', { version: '2.1.5' }], ['update.pruned', { version: '2.1.6' }]]);
    latest = '2.1.8';
    await updater.check();
    assert.deepEqual([updater.state(), left()], [{ version: '2.1.8' }, ['2.1.8', 'installing.lock', 'notes', 'swap-app.sh', 'update.log']], 'the one ready to install is kept');
    // (a newer release while one is ready: the one it replaces goes once the newer is ready)
    old('2.1.9-part');
    latest = '2.1.9';
    await updater.check();
    assert.deepEqual([updater.state(), left()], [{ version: '2.1.9' }, ['2.1.9', '2.1.9-part', 'installing.lock', 'notes', 'swap-app.sh', 'update.log']]);
  });

  test('an armed install is never overwritten by a background check while waiting to quit', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-update-'));
    const folder = path.join(work, 'updates');
    fs.mkdirSync(folder, { recursive: true });
    const script = path.join(work, 'swap.sh');
    fs.writeFileSync(script, ['#!/bin/sh', 'lock=$4 relay=$5', '( set -C; echo "$$ 0" > "$lock" ) 2>/dev/null || exit 3', 'while kill -0 "$relay" 2>/dev/null; do sleep 1; done', 'rm -f "$lock"', ''].join('\n'));
    const relay = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
    let fetched = 0;
    const told: UpdateState[] = [];
    const logged: string[] = [];
    const fetch = (async () => {
      fetched += 1;
      return new Response(JSON.stringify({ tag_name: 'v2.0.0', assets: [] }));
    }) as unknown as typeof globalThis.fetch;
    const updater = new Updater({
      version: '1.0.0',
      folder,
      token: async () => 'token',
      fetch,
      tell: (state) => told.push(state),
      log: (event) => logged.push(event),
      swapScript: script,
    });
    (updater as unknown as { ready: { version: string; app: string } }).ready = { version: '1.0.1', app: path.join(folder, '1.0.1', 'Relay.app') };
    try {
      assert.equal(updater.install('/nowhere/Relay.app', relay.pid as number, () => undefined), true);
      await updater.check();
      assert.deepEqual(updater.state(), { version: '1.0.1' });
      assert.equal(fetched, 0);
      assert.deepEqual(told, []);
      assert.equal(logged.includes('update.check_skipped_armed'), true);
    } finally {
      updater.disarm();
      relay.kill();
      fs.rmSync(work, { recursive: true, force: true });
    }
  });
});
