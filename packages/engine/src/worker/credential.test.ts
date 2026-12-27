import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { readPairing, savePairing, workerHome, type PairedWorker } from './credential';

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
