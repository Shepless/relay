import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { EnvironmentError, prepareEnvironment } from './environment';

let base: string;
let n = 0;
let checkout: string;
let toolsRoot: string;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'relay-env-'));
});
afterAll(async () => {
  execFileSync('chmod', ['-R', 'u+w', base]); // the tool folders are read-only
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  const dir = join(base, `t${n++}`);
  checkout = join(dir, 'checkout');
  toolsRoot = join(dir, 'tools');
  await mkdir(checkout, { recursive: true });
});

const declare = (file: object): Promise<void> => writeFile(join(checkout, 'relay.environment.json'), JSON.stringify({ version: 1, os: ['linux', 'darwin'], ...file }));
const options = (extra: object = {}) => ({ toolsRoot, platform: 'linux', arch: 'x64', ...extra });
const withSetup = async (script = 'mkdir -p "$RELAY_TOOLS/bin" && echo run >> ../runs'): Promise<void> => {
  await writeFile(join(checkout, 'setup.sh'), script);
  await declare({ setup: 'setup.sh', path: ['bin'], env: { TOOL_HOME: 'bin' } });
};
const runs = async (): Promise<number> => (await readFile(join(checkout, '..', 'runs'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
const reason = async (promise: Promise<unknown>): Promise<EnvironmentError> => (await promise.catch((e: unknown) => e)) as EnvironmentError;

describe('prepareEnvironment', () => {
  test('the ready marker records the project the tools are for, and stays empty without one', async () => {
    await withSetup();
    const prepared = await prepareEnvironment(checkout, options({ projectId: 'p1' }));
    expect(JSON.parse(await readFile(join(toolsRoot, `${prepared?.key}.ready`), 'utf8'))).toEqual({ projectId: 'p1' });
    await declare({ setup: 'setup.sh', path: ['bin'], env: { TOOL_HOME: 'bin' }, arch: ['x64'] });
    const plain = await prepareEnvironment(checkout, options());
    expect(await readFile(join(toolsRoot, `${plain?.key}.ready`), 'utf8')).toBe('');
  });

  test('is null without a file and refuses an invalid one or the wrong machine', async () => {
    expect(await prepareEnvironment(checkout, options())).toBeNull();
    await writeFile(join(checkout, 'relay.environment.json'), '{ nope');
    expect((await reason(prepareEnvironment(checkout, options()))).code).toBe('invalid_file');
    await declare({ os: ['darwin'] });
    expect((await reason(prepareEnvironment(checkout, options()))).code).toBe('wrong_machine');
    await declare({ arch: ['arm64'] });
    expect((await reason(prepareEnvironment(checkout, options()))).code).toBe('wrong_machine');
    await declare({ setup: 'missing.sh' });
    expect((await reason(prepareEnvironment(checkout, options()))).code).toBe('invalid_file');
  });

  test('builds once, returns the environment, makes the folder read-only and hits the cache', async () => {
    await withSetup();
    const first = await prepareEnvironment(checkout, options());
    const second = await prepareEnvironment(checkout, options());
    expect(await runs()).toBe(1);
    expect(second).toEqual(first);
    const [key] = (await readdir(toolsRoot)).filter((name) => !name.endsWith('.ready'));
    expect(first?.env.TOOL_HOME).toBe(join(toolsRoot, key!, 'bin'));
    expect(first?.env.PATH?.split(delimiter)[0]).toBe(join(toolsRoot, key!, 'bin'));
    expect((await stat(join(toolsRoot, key!, 'bin'))).mode & 0o222).toBe(0);
  });

  test('rebuilds when the script or an input changes, and per platform (darwin and linux)', async () => {
    await withSetup();
    await declare({ setup: 'setup.sh', setupInputs: ['pin.txt'] });
    await writeFile(join(checkout, 'pin.txt'), '1');
    await prepareEnvironment(checkout, options());
    await writeFile(join(checkout, 'pin.txt'), '2');
    await prepareEnvironment(checkout, options());
    await prepareEnvironment(checkout, options({ platform: 'darwin' }));
    expect(await runs()).toBe(3);
  });

  test('the setup script is boxed to write only the tools folder, reading the checkout', async () => {
    await withSetup();
    const places: object[] = [];
    const prepared = await prepareEnvironment(checkout, options({ box: (place: object) => (places.push(place), undefined) }));
    expect(places).toEqual([{ workDir: checkout, root: checkout, stagingDir: join(toolsRoot, prepared!.key) }]);
  });

  test('concurrent callers share one build', async () => {
    await withSetup();
    await Promise.all([prepareEnvironment(checkout, options()), prepareEnvironment(checkout, options())]);
    expect(await runs()).toBe(1);
  });

  test('a failing setup reports its output and leaves nothing ready; an abort leaves no folder', async () => {
    await withSetup('echo boom >&2; exit 3');
    const failed = await reason(prepareEnvironment(checkout, options()));
    expect(failed.code).toBe('setup_failed');
    expect(failed.publicReason).toContain('boom');
    expect(await readdir(toolsRoot)).toEqual([]);

    await withSetup('sleep 30');
    const controller = new AbortController();
    const aborted = prepareEnvironment(checkout, options({ signal: controller.signal }));
    setTimeout(() => controller.abort(new Error('stopped')), 100);
    await expect(aborted).rejects.toThrow('stopped');
    expect(await readdir(toolsRoot)).toEqual([]);
  });

  test('prunes folders unused for 14 days and keeps at most 8, never the one handed out', async () => {
    await withSetup();
    const day = 24 * 3_600_000;
    let clock = Date.now();
    for (let i = 0; i < 10; i++) {
      await writeFile(join(checkout, 'pin.txt'), String(i));
      await declare({ setup: 'setup.sh', setupInputs: ['pin.txt'] });
      await prepareEnvironment(checkout, options({ now: () => clock }));
      clock += 1000;
    }
    const readyKeys = async (): Promise<string[]> => (await readdir(toolsRoot)).filter((name) => name.endsWith('.ready'));
    expect(await readyKeys()).toHaveLength(8);
    const [stale] = await readyKeys();
    await utimes(join(toolsRoot, stale!), new Date(clock - 20 * day), new Date(clock - 20 * day));
    await writeFile(join(checkout, 'pin.txt'), 'last');
    await prepareEnvironment(checkout, options({ now: () => clock }));
    const left = await readyKeys();
    expect(left).not.toContain(stale);
    expect(left.length).toBeLessThanOrEqual(8);
    expect((await readdir(toolsRoot)).filter((name) => !name.endsWith('.ready'))).toHaveLength(left.length);
  });
});
