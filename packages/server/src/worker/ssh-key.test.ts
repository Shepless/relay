import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { ensureRelaySshPublicKey } from './ssh-key';

const line = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDMIVrLvF3lx/phB+xqZTrGxyH7kAqmWzwvpIBk8Ur+C relay-server';

test('creates a private SSH directory and reuses only a single public key line', async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), 'relay-key-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.ssh');
  const key = join(dir, 'id_ed25519');
  const pub = key + '.pub';
  const unavailable = async (): Promise<string> => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  expect(await ensureRelaySshPublicKey({ home, run: unavailable })).toBeNull();
  const run = async (args: readonly string[]) => {
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(args).toEqual(['-t', 'ed25519', '-N', '', '-f', key, '-C', 'relay-server']);
    await writeFile(pub, line + '\n');
    return '';
  };
  expect(await ensureRelaySshPublicKey({ home, run })).toBe(line);
  expect(await ensureRelaySshPublicKey({ home, run: unavailable })).toBe(line);
  await writeFile(pub, line + '\n' + line);
  await expect(ensureRelaySshPublicKey({ home, run })).rejects.toThrow('single');
  await rm(pub);
  await writeFile(key, 'preserve');
  expect(await ensureRelaySshPublicKey({ home, run: async (args) => {
    expect(args).toEqual(['-y', '-P', '', '-f', key]);
    return line;
  } })).toBe(line);
  expect(await readFile(key, 'utf8')).toBe('preserve');
});
