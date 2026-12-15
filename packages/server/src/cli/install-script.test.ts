import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const INSTALL_SH = join(__dirname, '..', '..', '..', '..', 'install.sh');

/** Runs install.sh against a fake curl: the redirect lookup answers `effectiveUrl`, the API answers v9.9.9, any download fails (ending the run). */
function resolveVersion(effectiveUrl: string) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-install-'));
  const log = join(dir, 'curl.log');
  const curl = join(dir, 'curl');
  writeFileSync(curl, `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *-w*github.com/o/r/releases/latest*) printf '%s' '${effectiveUrl}' ;;
  *api.github.com*) printf '{"tag_name": "v9.9.9"}' ;;
  *) exit 22 ;;
esac
`);
  chmodSync(curl, 0o755);
  const run = spawnSync('sh', [INSTALL_SH], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_REPO: 'o/r', RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: '' } });
  return { out: run.stdout, calls: readFileSync(log, 'utf8') };
}

test('install.sh resolves the latest tag from the github.com redirect without calling the rate-limited API', () => {
  const { out, calls } = resolveVersion('https://github.com/o/r/releases/tag/v3.33.0');
  expect(out).toContain('Downloading Relay v3.33.0...');
  expect(calls).not.toContain('api.github.com');
});

test('install.sh falls back to the API when the redirect names no release tag', () => {
  const { out, calls } = resolveVersion('https://github.com/o/r/releases');
  expect(calls).toContain('api.github.com');
  expect(out).toContain('Downloading Relay v9.9.9...');
});

test('install.sh rejects Node older than 22.20 and accepts --no-open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-install-'));
  const node = join(dir, 'node');
  writeFileSync(node, `#!/bin/sh\nif [ "$1" = "-v" ]; then echo v22.19.0; else exit 1; fi\n`);
  chmodSync(node, 0o755);
  const run = spawnSync('sh', [INSTALL_SH, '--no-open'], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('Node.js >= 22.20 is required');
});
