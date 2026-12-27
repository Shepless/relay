import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readlinkSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { selfUpdate, type SelfUpdateOptions } from './self-update';

const root = mkdtempSync(join(realpathSync(tmpdir()), 'relay-self-update-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TARBALL = Buffer.from('the release');
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const sums = (digest: string): string => `${digest}  relay-v3.93.0.tar.gz\n`;

let install = '';
let script = '';
beforeEach(() => {
  install = mkdtempSync(join(root, 'install-'));
  const running = join(install, 'versions', '3.92.0');
  mkdirSync(join(running, 'dist'), { recursive: true });
  script = join(running, 'dist', 'relay-worker.mjs');
  writeFileSync(script, '');
  symlinkSync(running, join(install, 'current'));
});

/** GitHub as the updater sees it: the two release files, each answering `status`. */
function github(files: { tarball?: number; sums?: string; sumsStatus?: number } = {}, asked: string[] = []): typeof fetch {
  return (async (url: string) => {
    asked.push(String(url));
    const tarball = String(url).endsWith('.tar.gz');
    const status = (tarball ? files.tarball : files.sumsStatus) ?? 200;
    return new Response(status === 200 ? (tarball ? TARBALL : (files.sums ?? sums(sha(TARBALL)))) : 'no', { status });
  }) as unknown as typeof fetch;
}

const RELEASE = ['relay-cli.mjs', 'relay-server.mjs', 'relay-engine.mjs', 'relay-mcp.mjs', 'relay-worker.mjs', 'web/index.html'];

/** Unpacks a whole release, but for the `missing` file. */
const unpacksWorker = (missing?: string): SelfUpdateOptions['extract'] => async (_archive, folder) => {
  await mkdir(join(folder, 'dist', 'web'), { recursive: true });
  for (const file of RELEASE) if (file !== missing) await writeFile(join(folder, 'dist', file), 'new');
};

test('a verified release, named with or without a v, is unpacked beside the running one, current is swapped, and a restart is asked for', async () => {
  const restart = vi.fn();
  const asked: string[] = [];
  expect(await selfUpdate('v3.93.0', { script, fetch: github({}, asked), extract: unpacksWorker(), restart, env: { RELAY_REPO: 'o/r' } })).toEqual({ ok: true, error: null });
  expect(restart).toHaveBeenCalledOnce();
  expect(asked.sort()).toEqual(['SHA256SUMS.txt', 'relay-v3.93.0.tar.gz'].map((file) => `https://github.com/o/r/releases/download/v3.93.0/${file}`));
  expect(readlinkSync(join(install, 'current'))).toBe(join(install, 'versions', '3.93.0'));
  expect(readdirSync(join(install, 'versions')).sort()).toEqual(['3.92.0', '3.93.0']); // no staging folder left
});

test('a private release is fetched through the asset API with the token', async () => {
  const asked: { url: string; auth: string | null }[] = [];
  const api = 'https://api.github.com/repos/o/r/releases';
  const fetchFn = (async (url: string, init?: RequestInit) => {
    asked.push({ url, auth: new Headers(init?.headers).get('authorization') });
    if (url.endsWith('/tags/v3.93.0')) return Response.json({ assets: [{ name: 'relay-v3.93.0.tar.gz', url: `${api}/assets/1` }, { name: 'SHA256SUMS.txt', url: `${api}/assets/2` }] });
    return new Response(url.endsWith('/1') ? TARBALL : sums(sha(TARBALL)));
  }) as unknown as typeof fetch;
  const restart = vi.fn();
  expect(await selfUpdate('3.93.0', { script, fetch: fetchFn, extract: unpacksWorker(), restart, env: { RELAY_REPO: 'o/r', GITHUB_TOKEN: 't' } })).toEqual({ ok: true, error: null });
  expect(asked.map(({ url }) => url).sort()).toEqual([`${api}/assets/1`, `${api}/assets/2`, `${api}/tags/v3.93.0`]);
  expect(asked.every(({ auth }) => auth === 'Bearer t')).toBe(true);
});

test('nothing changes for a bad checksum, an incomplete release, a missing release, busy jobs or a copy that is not an install', async () => {
  const restart = vi.fn();
  const attempt = (options: Partial<SelfUpdateOptions>, version = '3.93.0') => selfUpdate(version, { script, fetch: github(), extract: unpacksWorker(), restart, env: {}, ...options });
  const wrong = await attempt({ fetch: github({ sums: sums('0'.repeat(64)) }) });
  expect(wrong).toMatchObject({ ok: false, error: expect.stringContaining('SHA-256 mismatch') });
  expect(wrong.retryable).toBe(false);
  expect(await attempt({ extract: unpacksWorker('relay-worker.mjs') })).toMatchObject({ ok: false, error: expect.stringContaining('dist/relay-worker.mjs') });
  // the CLI and a server here run from the same `current`
  expect(await attempt({ extract: unpacksWorker('relay-server.mjs') })).toMatchObject({ ok: false, error: expect.stringContaining('dist/relay-server.mjs') });
  // the release is still being published (or private, without a token): tried again later
  expect(await attempt({ fetch: github({ tarball: 404 }) })).toMatchObject({ ok: false, retryable: true, error: expect.stringContaining('RELAY_GITHUB_TOKEN') });
  expect(await attempt({ fetch: github({ sumsStatus: 404 }) })).toMatchObject({ ok: false, retryable: true });
  // a job taken on while the release downloaded: the switch waits for it, before or during the swap
  expect(await attempt({ busy: () => true })).toMatchObject({ ok: false, retryable: true, error: expect.stringContaining('running jobs') });
  let checks = 0;
  expect(await attempt({ busy: () => (checks += 1) > 1 })).toMatchObject({ ok: false, retryable: true });
  expect(await attempt({}, '3.91.0')).toMatchObject({ ok: false, error: expect.stringContaining('older') });
  expect(await attempt({}, 'latest')).toMatchObject({ ok: false, error: expect.stringContaining('not a release') });
  expect(await attempt({ script: join(root, 'checkout', 'dist', 'relay-worker.mjs') })).toMatchObject({ ok: false, error: expect.stringContaining('from source') });
  expect(restart).not.toHaveBeenCalled();
  expect(readlinkSync(join(install, 'current'))).toBe(join(install, 'versions', '3.92.0'));
  expect(readdirSync(join(install, 'versions')).filter((name) => name.startsWith('.'))).toEqual([]); // no staging folder left
});

test('updating to the running release changes nothing and asks for no restart', async () => {
  const restart = vi.fn();
  expect(await selfUpdate('3.92.0', { script, restart })).toEqual({ ok: true, error: null });
  expect(restart).not.toHaveBeenCalled();
});
