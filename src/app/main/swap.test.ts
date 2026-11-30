import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { lockHolder } from './updater';

/** resources/app/swap-app.sh, the one way both the updater and `npm run app:install` put a new Relay.app in place. */
const SCRIPT = path.resolve(__dirname, '..', '..', '..', 'resources', 'app', 'swap-app.sh');
/** A pid that is never a live process (above macOS's and Linux's default limits). */
const GONE = 4_000_000;

suite('Swapping the app in, one install at a time', () => {
  let work: string;
  setup(() => (work = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-swap-'))));
  teardown(() => fs.rmSync(work, { recursive: true, force: true }));

  const run = (args: string[], bin?: string) =>
    spawnSync('/bin/sh', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: `${bin ? `${bin}:` : ''}/usr/bin:/bin:/usr/sbin:/sbin` } });
  /** An app folder holding one file that says which it is. */
  const appAt = (where: string, says: string) => {
    fs.mkdirSync(path.join(where, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(where, 'Contents', 'which'), says);
    return where;
  };
  const says = (app: string) => fs.readFileSync(path.join(app, 'Contents', 'which'), 'utf8');
  /** A folder of stand-ins for commands, put first on PATH: `name` fails when its first argument matches. */
  const failing = (name: string, when: string) => {
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const real = ['/bin', '/usr/bin'].map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\ncase "$1" in ${when}) exit 1;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    return bin;
  };

  test('the lock: taken by one, refused to another with one plain line, taken over when its pid is gone', () => {
    const lock = path.join(work, 'updates', 'installing.lock');
    assert.equal(run(['lock', lock, String(process.pid)]).status, 0);
    assert.match(fs.readFileSync(lock, 'utf8'), new RegExp(`^${process.pid} \\d+\\n$`));
    assert.equal(lockHolder(lock), process.pid);
    assert.equal(run(['lock', lock, String(process.pid)]).status, 0, 'its own holder takes it again');
    const refused = run(['lock', lock, '12345']);
    assert.equal(refused.status, 3);
    assert.equal(refused.stderr, `Relay is already being installed (process ${process.pid}), so this install gave up.\n`);
    assert.equal(run(['unlock', lock, '12345']).status, 0);
    assert.ok(fs.existsSync(lock), 'only its holder lets it go');
    run(['unlock', lock, String(process.pid)]);
    assert.equal(fs.existsSync(lock), false);
    // (stale: the install that took it is gone)
    fs.writeFileSync(lock, `${GONE} 1700000000\n`);
    assert.equal(lockHolder(lock), undefined);
    assert.equal(run(['lock', lock, String(process.pid)]).status, 0);
    assert.equal(lockHolder(lock), process.pid);
  });

  test('the new app is put in place whole: copied beside it, renamed in, the old one removed', function () {
    if (process.platform !== 'darwin') {
      this.skip(); // (ditto is the Mac's)
    }
    const app = appAt(path.join(work, 'Applications', 'Relay.app'), 'old');
    const next = appAt(path.join(work, 'build', 'Relay.app'), 'new');
    const done = run(['swap', next, app]);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(says(app), 'new');
    assert.deepEqual(fs.readdirSync(path.join(work, 'Applications')), ['Relay.app']);
    // (nothing installed yet: put in place all the same)
    const fresh = path.join(work, 'Elsewhere', 'Relay.app');
    fs.mkdirSync(path.dirname(fresh));
    assert.equal(run(['swap', next, fresh]).status, 0);
    assert.equal(says(fresh), 'new');
  });

  test('a step failing in the middle puts the old app back, with nothing left beside it', function () {
    if (process.platform !== 'darwin') {
      this.skip();
    }
    const app = appAt(path.join(work, 'Applications', 'Relay.app'), 'old');
    const next = appAt(path.join(work, 'build', 'Relay.app'), 'new');
    // (renaming the new one into place fails, after the old one was moved aside)
    const middle = run(['swap', next, app], failing('mv', '*.new'));
    assert.equal(middle.status, 1);
    assert.equal(middle.stderr, 'Putting the new Relay.app in place failed, so the old one was put back.\n');
    assert.equal(says(app), 'old');
    assert.deepEqual(fs.readdirSync(path.join(work, 'Applications')), ['Relay.app']);
    // (the copy fails: the installed one is never touched)
    fs.rmSync(path.join(work, 'bin'), { recursive: true });
    const copy = run(['swap', next, app], failing('ditto', '*'));
    assert.equal(copy.status, 1);
    assert.equal(says(app), 'old');
    assert.deepEqual(fs.readdirSync(path.join(work, 'Applications')), ['Relay.app']);
  });

  test('a swap cut off between its renames is mended by the next one', function () {
    if (process.platform !== 'darwin') {
      this.skip();
    }
    appAt(path.join(work, 'Applications', '.Relay.app.old'), 'old');
    const app = path.join(work, 'Applications', 'Relay.app');
    const next = appAt(path.join(work, 'build', 'Relay.app'), 'new');
    assert.equal(run(['swap', next, app]).status, 0);
    assert.equal(says(app), 'new');
    assert.deepEqual(fs.readdirSync(path.join(work, 'Applications')), ['Relay.app']);
  });

  test('the updater\'s update gives up at once while another install holds the lock, touching nothing', () => {
    const lock = path.join(work, 'updates', 'installing.lock');
    const app = appAt(path.join(work, 'Applications', 'Relay.app'), 'old');
    const next = appAt(path.join(work, 'build', 'Relay.app'), 'new');
    run(['lock', lock, String(process.pid)]);
    const update = run(['update', next, app, lock, String(GONE)]);
    assert.equal(update.status, 3);
    assert.match(update.stderr, /already being installed/);
    assert.equal(says(app), 'old');
  });
});
