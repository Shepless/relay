import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseShellEnvOutput, readCachedShellEnv, SHELL_ENV_MAX_AGE_MS, writeCachedShellEnv } from './shellEnv';

suite('Shell environment cache', () => {
  let tmp: string;

  setup(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-shell-env-'));
  });

  teardown(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('parses env -0 output after the marker and skips transient shell keys', () => {
    const raw = 'noisy motd\n__RELAY_ENV__\nPATH=/opt/homebrew/bin:/usr/bin\0SHLVL=2\0ELECTRON_RUN_AS_NODE=1\0HOME=/Users/me\0';
    assert.deepEqual(parseShellEnvOutput(raw), { PATH: '/opt/homebrew/bin:/usr/bin', HOME: '/Users/me' });
    assert.equal(parseShellEnvOutput('no marker here'), undefined);
  });

  test('reads a fresh cache for the same shell and rejects stale or mismatched-shell caches', () => {
    const cachePath = path.join(tmp, 'shell-env.json');
    const now = 1_700_000_000_000;
    writeCachedShellEnv(cachePath, '/bin/zsh', { PATH: '/opt/homebrew/bin:/usr/bin', LANG: 'en_US.UTF-8' }, now);

    assert.deepEqual(readCachedShellEnv(cachePath, '/bin/zsh', now + 1000), { PATH: '/opt/homebrew/bin:/usr/bin', LANG: 'en_US.UTF-8' });
    assert.equal(readCachedShellEnv(cachePath, '/bin/bash', now + 1000), undefined);
    assert.equal(readCachedShellEnv(cachePath, '/bin/zsh', now + SHELL_ENV_MAX_AGE_MS + 1), undefined);
  });
});
