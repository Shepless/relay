import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test, afterEach, describe } from 'vitest';
import { openGlobalStore } from '@relay-v3/storage';
import { readSecret, workerCommand, type WorkerCliDeps } from '../../src/cli/worker';
import { SecretBox, loadIntegrationKey } from '../../src/control/secret-box';
import { readToken, resetAccess, storedPort } from '../../src/cli/auth-cli';

describe('worker', () => {
  function cli(code = 'one-time-code', paired = true) {
    const lines: string[] = [];
    const runs: unknown[][] = [];
    const installs: string[] = [];
    const deps: WorkerCliDeps = {
      out: (line) => void lines.push(line),
      run: async (...call) => (runs.push(call), 0),
      readCode: async () => code,
      paired: () => paired,
      service: { install: async () => (installs.push('install'), null), status: async () => ({ installed: true, enabled: true, active: false }), uninstall: async () => undefined },
    };
    return { deps, lines, runs, installs };
  }

  test('the pairing code goes to the worker on standard input only, and is refused on the command line', async () => {
    const { deps, lines, runs } = cli();
    expect(await workerCommand(['pair', 'https://relay.example'], deps)).toBe(0);
    expect(runs).toEqual([[['pair', 'https://relay.example'], 'one-time-code']]);
    expect(await workerCommand(['pair', 'https://relay.example', 'typed-code'], deps)).toBe(1);
    expect(runs).toHaveLength(1);
    expect(lines.join('\n')).not.toMatch(/typed-code|one-time-code/);
    expect(await workerCommand(['pair', 'https://relay.example'], cli('').deps)).toBe(1);
    expect(await workerCommand(['service', 'status'], deps)).toBe(0);
    expect(lines.at(-1)).toContain('active: false');
  });

  test('the service is installed only on a paired machine, where the daemon can stay up', async () => {
    const unpaired = cli('', false);
    expect(await workerCommand(['service', 'install'], unpaired.deps)).toBe(1);
    expect(unpaired.installs).toEqual([]);
    expect(unpaired.lines.join('\n')).toContain('not paired');
    const paired = cli();
    expect(await workerCommand(['service', 'install'], paired.deps)).toBe(0);
    expect(paired.installs).toEqual(['install']);
    // one command: approved, then running in the background
    const joined = cli();
    expect(await workerCommand(['join', 'https://relay.example'], joined.deps)).toBe(0);
    expect(joined.runs).toEqual([[['join', 'https://relay.example']]]);
    expect(joined.installs).toEqual(['install']);
  });

  test('the prompt never echoes what is typed', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = new PassThrough();
    let shown = '';
    output.on('data', (chunk) => void (shown += String(chunk)));
    const answer = readSecret('Pairing code: ', input, output);
    input.write('secret-code\r');
    expect(await answer).toBe('secret-code');
    expect(shown).toBe('Pairing code: \n');
  });

  const ROOT = join(__dirname, '..', '..', '..', '..');
  const BLOCK_SQLITE = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from 'node:module';
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'node:sqlite') throw new Error('node:sqlite was loaded');
      return next(specifier, context);
    }
  });
`)}`;

  test('worker commands never load node:sqlite, while commands that read the database still do', ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-cli-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    execFileSync(process.execPath, [join(ROOT, 'scripts/build.mjs'), '--cli-only', dir], { timeout: 5_000 });
    const runCli = (args: string[], blocked: boolean) =>
      spawnSync(process.execPath, [...(blocked ? ['--import', BLOCK_SQLITE] : []), join(dir, 'relay-cli.mjs'), ...args], {
        cwd: dir, encoding: 'utf8', timeout: 5_000, env: { HOME: dir, RELAY_WORKER_HOME: join(dir, 'worker'), RELAY_GLOBAL_DB: join(dir, 'data', 'global.db') },
      });

    const worker = runCli(['worker', 'join'], true);
    expect(worker.status).toBe(1);
    expect(worker.stdout).toContain('usage: relay worker join');
    expect(worker.stderr).not.toMatch(/sqlite/i);
    expect(runCli(['--version'], true).status).toBe(0);
    const unblocked = runCli(['auth', 'token'], false);
    expect(unblocked.stdout).toContain('No Relay data found');
    expect(runCli(['auth', 'token'], true).stderr).toContain('node:sqlite was loaded');
  });
});

describe('auth-cli', () => {
  const scratchDirs: string[] = [];
  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A unique temporary directory, removed after the test whether it passes or fails. */
  function scratch(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    scratchDirs.push(dir);
    return dir;
  }

  /** A data home holding a real database and `integrations.key`, with the token sealed as the server seals it. */
  async function homeWithToken(token: string | null, home = scratch('relay-auth-'), dbName = 'global.db') {
    const { conn, store } = openGlobalStore(join(home, dbName));
    if (token) {
      const sealed = new SecretBox(await loadIntegrationKey(home), 1, 'host_access').seal('token', token);
      store.hostAccess.save({ listenMode: 'network', authMode: 'token', tokenBlob: sealed.blob, tokenKeyVersion: 1, tokenHint: sealed.hint });
    }
    conn.db.close();
    return home;
  }

  test('`auth token` prints the sealed token, and says why when there is none to print', async () => {
    expect(await readToken(await homeWithToken('rly_secret'))).toEqual({ token: 'rly_secret' });
    expect(await readToken(await homeWithToken(null))).toMatchObject({ message: expect.stringContaining('not using token access') });
    expect(await readToken(join(scratch('relay-auth-'), 'missing'))).toMatchObject({ message: expect.stringContaining('No Relay data') });
  });

  test('a token sealed under another host key is reported, not leaked', async () => {
    const home = await homeWithToken('rly_secret');
    const other = scratch('relay-auth-key-');
    await loadIntegrationKey(other);
    copyFileSync(join(other, 'integrations.key'), join(home, 'integrations.key'));
    expect(await readToken(home)).toMatchObject({ message: expect.stringContaining('cannot be opened') });
  });

  test('`auth reset` returns the host to local-only and clears the token', async () => {
    const home = await homeWithToken('rly_secret');
    expect(resetAccess(home)).toBe('token');
    expect(await readToken(home)).toMatchObject({ message: expect.stringContaining('not using token access') });
    const { conn, store } = openGlobalStore(join(home, 'global.db'));
    expect(store.hostAccess.get()).toMatchObject({ listenMode: 'local', authMode: 'local', tokenBlob: null, cookieSecretBlob: null });
    conn.db.close();
  });

  test('without a `global.db` reset and the saved port report null and create nothing; with one the saved port is read', async () => {
    const empty = scratch('relay-auth-empty-');
    expect(resetAccess(empty)).toBeNull();
    expect(storedPort(empty)).toBeNull();
    expect(existsSync(join(empty, 'global.db'))).toBe(false);
    expect(storedPort(await homeWithToken(null))).toBe(4170);
  });

  test('a custom database file is the only one read or reset when an older `global.db` sits beside it', async () => {
    const home = await homeWithToken('rly_old');
    await homeWithToken('rly_custom', home, 'custom.db');
    const custom = join(home, 'custom.db');
    const older = openGlobalStore(join(home, 'global.db'));
    older.store.hostAccess.save({ port: 4001 });
    const before = older.store.hostAccess.get();
    older.conn.db.close();

    expect(await readToken(home, custom)).toEqual({ token: 'rly_custom' });
    expect(storedPort(home, custom)).toBe(4170);
    expect(resetAccess(home, custom)).toBe('token');
    expect(await readToken(home, custom)).toMatchObject({ message: expect.stringContaining('not using token access') });

    const after = openGlobalStore(join(home, 'global.db'));
    expect(after.store.hostAccess.get()).toEqual(before);
    after.conn.db.close();
  });
});
