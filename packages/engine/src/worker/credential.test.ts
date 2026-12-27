import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { claimHome, readPairing, savePairing, workerHome, type PairedWorker } from './credential';

const root = mkdtempSync(join(tmpdir(), 'relay-worker-cred-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const pairing = { server: 'https://relay.example', workerId: '11111111-1111-4111-8111-111111111111', credential: 'secret-credential' } as PairedWorker;

test('the credential is saved owner-only, and a file others can reach or a damaged one is refused', async () => {
  const home = join(root, 'home');
  expect(await readPairing(home)).toBeNull();
  await savePairing(home, pairing);
  await savePairing(home, pairing);
  const file = join(home, 'credential.json');
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(await readPairing(home)).toEqual(pairing);
  chmodSync(file, 0o644);
  await expect(readPairing(home)).rejects.toThrow('other users');
  chmodSync(file, 0o600);
  writeFileSync(file, `${readFileSync(file, 'utf8').trim()}oops`);
  const refused = await readPairing(home).catch((error: Error) => error.message);
  expect(refused).toContain('damaged');
  expect(refused).not.toContain(pairing.credential);
  const shared = join(root, 'shared');
  mkdirSync(join(shared, 'photos'), { recursive: true });
  mkdirSync(join(shared, 'jobs'));
  await expect(savePairing(shared, pairing)).rejects.toThrow('already holds other files');
  expect(await readPairing(shared)).toBeNull();
  expect(workerHome({ RELAY_WORKER_HOME: '/srv/w' }, '/home/me')).toBe('/srv/w');
  expect(workerHome({}, '/home/me')).toBe(join('/home/me', '.relay-worker'));
});

test('off Linux one home has one claim, whatever the temporary folder or alias, and a dead owner is taken over', async () => {
  const home = join(root, 'claimed');
  mkdirSync(home);
  const alias = join(root, 'alias');
  symlinkSync(home, alias);
  vi.stubEnv('TMPDIR', join(root, 'tmp-a'));
  const first = await claimHome(home, 'darwin');
  expect(first).not.toBeNull();
  vi.stubEnv('TMPDIR', join(root, 'tmp-b'));
  expect(await claimHome(alias, 'darwin')).toBeNull();
  vi.unstubAllEnvs();
  first!.release();
  const claim = (): string => join(home, readdirSync(home).sort().at(-1)!);
  const second = await claimHome(alias, 'darwin');
  expect(second).not.toBeNull();

  // a crash leaves the claim unreleased; its owner's ID may since belong to another process
  writeFileSync(claim(), JSON.stringify({ pid: process.pid, started: 'an earlier process' }));
  const takers = await Promise.all([claimHome(home, 'darwin'), claimHome(home, 'darwin')]);
  expect(takers.filter(Boolean)).toHaveLength(1);
  expect(readdirSync(home)).toHaveLength(1);
  takers.find(Boolean)!.release();

  writeFileSync(claim(), 'not a claim'); // unclear ownership is never taken over
  expect(await claimHome(home, 'darwin')).toBeNull();
});
