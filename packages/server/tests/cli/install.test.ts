import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, onTestFinished, test, afterEach, vi, describe } from 'vitest';
import { layoutOf, type InstallMode } from '../../src/cli/runtime';
import { uninstallFlagsOf, uninstallRelay, type UninstallDeps } from '../../src/cli/uninstall';

describe('install-script', () => {
  const INSTALL_SH = join(__dirname, '..', '..', '..', '..', 'install.sh');
  /** A hang fails its test: `spawnSync` blocks the event loop, so Vitest's own timeout cannot end one. */
  const CHILD = { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' } as const;
  /** Every curl call bounds both its connection and its whole transfer. */
  const BOUNDED = /--connect-timeout \d+ --max-time \d+/;
  const linesOf = (text: string) => text.trim().split('\n');

  function installDir() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-install-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  /** Runs install.sh against a fake curl: the redirect lookup answers `effectiveUrl`, the API answers v9.9.9, any download fails (ending the run). */
  function resolveVersion(effectiveUrl: string) {
    const dir = installDir();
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
    const run = spawnSync('sh', [INSTALL_SH], { ...CHILD, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_REPO: 'o/r', RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: '' } });
    return { out: run.stdout, calls: readFileSync(log, 'utf8') };
  }

  test('install.sh resolves the latest tag from the github.com redirect without calling the rate-limited API', () => {
    const { out, calls } = resolveVersion('https://github.com/o/r/releases/tag/v3.33.0');
    expect(out).toContain('Downloading Relay v3.33.0...');
    expect(calls).not.toContain('api.github.com');
    for (const call of linesOf(calls)) expect(call).toMatch(BOUNDED);
  });

  test('install.sh falls back to the API when the redirect names no release tag', () => {
    const { out, calls } = resolveVersion('https://github.com/o/r/releases');
    expect(calls).toContain('api.github.com');
    for (const call of linesOf(calls)) expect(call).toMatch(BOUNDED);
    expect(out).toContain('Downloading Relay v9.9.9...');
  });

  /** A `node` that runs the real one but reports `version`, so install.sh's own `node -e` floor check is what decides. */
  function fakeNode(dir: string, version: string): void {
    const preload = join(dir, 'as-version.cjs');
    writeFileSync(preload, `Object.defineProperty(process.versions, 'node', { value: '${version}' });\n`);
    writeFileSync(join(dir, 'node'), `#!/bin/sh\nif [ "$1" = "-v" ]; then echo v${version}; exit 0; fi\nexec "${process.execPath}" --require "${preload}" "$@"\n`);
    chmodSync(join(dir, 'node'), 0o755);
  }

  const RUNTIME_FILES = ['relay-cli.mjs', 'relay-server.mjs', 'relay-engine.mjs', 'relay-mcp.mjs', 'web/index.html'];
  const releases = realpathSync(mkdtempSync(join(tmpdir(), 'relay-releases-')));
  const packed = new Map<string, string>();
  afterAll(() => rmSync(releases, { recursive: true, force: true }));

  /** The folder holding release `version` without the file `omit`: packed once, then only read. Its worker ships from 3.92.0. */
  function releaseOf(version: string, omit: string): string {
    const key = `${version} ${omit}`;
    const known = packed.get(key);
    if (known) return known;
    const release = mkdtempSync(join(releases, 'release-'));
    const dist = join(release, 'pkg', 'dist');
    mkdirSync(join(dist, 'web'), { recursive: true });
    const files = version === '1.2.3' ? RUNTIME_FILES : [...RUNTIME_FILES, 'relay-worker.mjs'];
    for (const file of files) if (file !== omit) writeFileSync(join(dist, file), file === 'relay-cli.mjs' ? '#!/bin/sh\necho "$*" >> "$RELAY_TEST_LOG"\nexit "$RELAY_TEST_EXIT"\n' : '');
    const tarball = `relay-v${version}.tar.gz`;
    spawnSync('tar', ['-czf', join(release, tarball), '-C', join(release, 'pkg'), 'dist'], CHILD);
    writeFileSync(join(release, 'SHA256SUMS.txt'), `${createHash('sha256').update(readFileSync(join(release, tarball))).digest('hex')}  ${tarball}\n`);
    packed.set(key, release);
    return release;
  }

  /** Runs install.sh end to end against a local release (fake curl copies it) whose `relay` logs the arguments it is run with. */
  function install(nodeVersion: string, args: readonly string[], dir = installDir(), serviceExit = 0, omit = '', version = '1.2.3') {
    fakeNode(dir, nodeVersion);
    const release = releaseOf(version, omit);
    const relayLog = join(dir, 'relay.log');
    const curlLog = join(dir, 'curl.log');
    rmSync(relayLog, { force: true });
    writeFileSync(join(dir, 'curl'), `#!/bin/sh\necho "$*" >> "${curlLog}"\nwhile [ "$#" -gt 1 ]; do [ "$1" = "-o" ] && out="$2"; shift; done\ncp "${release}/$(basename "$1")" "$out"\n`);
    chmodSync(join(dir, 'curl'), 0o755);
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: version, RELAY_TEST_LOG: relayLog, RELAY_TEST_EXIT: String(serviceExit) };
    const run = spawnSync('sh', [INSTALL_SH, ...args], { ...CHILD, env });
    const read = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8') : '');
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, relayCalls: read(relayLog), curlCalls: read(curlLog) };
  }

  test('install.sh refuses Node 22.19 with its own version check', () => {
    const run = install('22.19.0', []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Node.js >= 22.20 is required (found v22.19.0).');
    expect(run.relayCalls).toBe('');
  });

  test('install.sh accepts Node 22.20 and forwards --no-open to `relay service install`', () => {
    expect(install('22.20.0', []).relayCalls).toBe('service install\n');
    const quiet = install('22.20.0', ['--no-open']);
    expect(quiet.status).toBe(0);
    expect(quiet.relayCalls).toBe('service install --no-open\n');
    expect(linesOf(quiet.curlCalls)).toHaveLength(2);
    for (const call of linesOf(quiet.curlCalls)) expect(call).toMatch(BOUNDED);
  });

  test('install.sh keeps the active version directory in place when re-run for that version', () => {
    const dir = installDir();
    install('22.20.0', [], dir);
    const marker = join(dir, 'home', 'versions', '1.2.3', 'in-use');
    writeFileSync(marker, '');
    const again = install('22.20.0', [], dir);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('already the active version');
    expect(existsSync(marker)).toBe(true);
    expect(again.relayCalls).toBe('service install\n');
  });

  // one test per file: each is three installs, which together would outlast the default timeout on a loaded machine
  test.each([...RUNTIME_FILES, 'relay-worker.mjs'])('install.sh refuses a release missing %s, and replaces an active version that is missing it', (file) => {
    const dir = installDir();
    const run = (omit = '') => install('22.20.0', [], dir, 0, omit, '3.92.0');
    expect(run(file).stderr).toContain('the release is missing its dist files');
    expect(existsSync(join(dir, 'home', 'versions', '3.92.0'))).toBe(false);
    run();
    const installed = join(dir, 'home', 'versions', '3.92.0', 'dist', file);
    rmSync(installed);
    expect(run().status).toBe(0);
    expect(existsSync(installed)).toBe(true);
  });

  test('install.sh takes the self-updater\'s update.lock: a live holder blocks it, a dead one does not, and it is released', () => {
    const dir = installDir();
    const lock = join(dir, 'home', 'update.lock');
    mkdirSync(join(dir, 'home'));
    writeFileSync(lock, String(process.pid));
    const blocked = install('22.20.0', [], dir);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain(`already running (pid ${process.pid})`);
    expect(existsSync(join(dir, 'home', 'versions', '1.2.3'))).toBe(false);
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
    writeFileSync(lock, String(spawnSync('true', CHILD).pid));
    expect(install('22.20.0', [], dir).status).toBe(0);
    expect(existsSync(lock)).toBe(false);
    // a run that fails while holding the lock releases it too
    writeFileSync(join(dir, 'curl'), '#!/bin/sh\nexit 22\n');
    const failed = spawnSync('sh', [INSTALL_SH], { ...CHILD, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: '2.0.0' } });
    expect(failed.stderr).toContain('download of relay-v2.0.0.tar.gz failed');
    expect(existsSync(lock)).toBe(false);
  });

  /** Runs install.sh over an empty update.lock, with a `sleep` that returns at once after running `during`. */
  function installOverEmptyLock(during: string) {
    const dir = installDir();
    const lock = join(dir, 'home', 'update.lock');
    mkdirSync(join(dir, 'home'));
    writeFileSync(lock, '');
    writeFileSync(join(dir, 'sleep'), `#!/bin/sh\necho "$1" >> "${join(dir, 'sleep.log')}"\n${during.replace('$LOCK', lock)}\n`);
    chmodSync(join(dir, 'sleep'), 0o755);
    return { ...install('22.20.0', [], dir), lock, slept: readFileSync(join(dir, 'sleep.log'), 'utf8') };
  }

  test('install.sh takes over an empty update.lock only once the grace period has passed', () => {
    const run = installOverEmptyLock('');
    expect(run.status).toBe(0);
    expect(run.slept).toBe('1\n1\n');
  });

  test('install.sh leaves an empty update.lock to a creator that writes its pid within the grace period', () => {
    const run = installOverEmptyLock(`printf '%s' ${process.pid} > "$LOCK"`);
    expect(run.stderr).toContain(`already running (pid ${process.pid})`);
    expect(readFileSync(run.lock, 'utf8')).toBe(String(process.pid));
  });

  test('install.sh exits non-zero when the service install fails', () => {
    const run = install('22.20.0', [], undefined, 3);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('service install failed');
  });
});

describe('uninstall', () => {
  const HOME = '/home/ann';
  const layout = layoutOf({}, HOME);

  function harness(over: { mode?: InstallMode; platform?: NodeJS.Platform; serviceInstalled?: boolean; worker?: boolean; pid?: number | null; stubborn?: boolean; interactive?: boolean; answer?: boolean; layout?: UninstallDeps['layout']; killError?: string } = {}) {
    const lines: string[] = [];
    const removed: string[] = [];
    const emptied: string[] = [];
    const events: string[] = [];
    const ops: string[] = [];
    let alive = over.pid != null;
    const deps: UninstallDeps = {
      layout: over.layout ?? layout,
      mode: over.mode ?? 'native-direct',
      home: HOME,
      platform: over.platform ?? 'linux',
      out: (line) => void lines.push(line),
      serviceInstalled: async () => over.serviceInstalled ?? false,
      removeService: async () => void events.push('removeService'),
      workerInstalled: async () => over.worker ?? false,
      removeWorker: async () => void (events.push('removeWorker'), ops.push('removeWorker')),
      workerPairing: over.worker ? '/home/ann/.relay-worker/credential.json' : null,
      readPid: async () => over.pid ?? null,
      kill: (pid) => {
        if (over.killError) throw Object.assign(new Error(over.killError), { code: over.killError });
        events.push(`kill ${pid}`);
        alive = over.stubborn === true;
      },
      alive: () => alive,
      sleep: async () => undefined,
      remove: async (path) => void (removed.push(path), ops.push(`rm ${path}`)),
      removeIfEmpty: async (path) => void (emptied.push(path), ops.push(`rmdir ${path}`)),
      interactive: over.interactive ?? false,
      confirm: async () => over.answer ?? false,
    };
    return { deps, lines, removed, emptied, events, ops };
  }

  test('uninstall removes both services before the app files they run from, stops a running pid and app files, and keeps data and backups', async () => {
    const h = harness({ serviceInstalled: true, worker: true, pid: 77 });
    expect(await uninstallRelay(h.deps, { purge: false, yes: false })).toBe(0);
    expect(h.events).toEqual(['removeService', 'removeWorker', 'kill 77']);
    expect(h.removed).toEqual([layout.versionsDir, layout.toolsDir, layout.currentLink, `${layout.currentLink}.next`, join(layout.installDir, 'bin', 'relay'), layout.pidFile, layout.stateFile, layout.lockFile]);
    expect(h.emptied).toEqual([join(layout.installDir, 'bin'), layout.installDir]);
    expect(h.ops[0]).toBe('removeWorker');
    expect(h.lines.join('\n')).toContain(`Kept your data in ${layout.dataHome}`);
    expect(h.lines.join('\n')).toContain('worker pairing in /home/ann/.relay-worker/credential.json');
  });

  test('macOS uninstall also clears the launchd logs; Linux does not', async () => {
    const mac = harness({ platform: 'darwin' });
    await uninstallRelay(mac.deps, { purge: false, yes: false });
    expect(mac.removed).toContain(join(HOME, 'Library', 'Logs', 'Relay'));
    const linux = harness();
    await uninstallRelay(linux.deps, { purge: false, yes: false });
    expect(linux.removed).not.toContain(join(HOME, 'Library', 'Logs', 'Relay'));
  });

  test('a pid that ignores the signal, or that belongs to another user (EPERM), aborts with nothing deleted, even with --purge', async () => {
    for (const over of [{ stubborn: true }, { killError: 'EPERM' }]) {
      const h = harness({ pid: 5, ...over });
      expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(1);
      expect(h.removed).toEqual([]);
      expect(h.emptied).toEqual([]);
      expect(h.lines.join('\n')).toMatch(/did not stop|Not allowed to stop pid 5/);
    }
  });

  test('a pid that exits before the signal (ESRCH) does not abort the uninstall', async () => {
    const gone = harness({ pid: 9, killError: 'ESRCH' });
    expect(await uninstallRelay(gone.deps, { purge: false, yes: false })).toBe(0);
    expect(gone.removed).toContain(layout.versionsDir);
  });

  test('a running Relay is stopped in Homebrew mode too, before --purge deletes its data home', async () => {
    const h = harness({ mode: 'homebrew', pid: 12 });
    expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(0);
    expect(h.events).toEqual(['kill 12']);
    expect(h.removed).toEqual([layout.backupsDir, layout.dataHome]);
    const stuck = harness({ mode: 'homebrew', pid: 12, stubborn: true });
    expect(await uninstallRelay(stuck.deps, { purge: true, yes: true })).toBe(1);
    expect(stuck.removed).toEqual([]);
  });

  test('an install folder that is the root or the home folder is refused before anything is removed', async () => {
    for (const installDir of ['/', HOME]) {
      const h = harness({ serviceInstalled: true, layout: { ...layout, installDir } });
      expect(await uninstallRelay(h.deps, { purge: false, yes: false })).toBe(1);
      expect([...h.removed, ...h.emptied, ...h.events]).toEqual([]);
    }
  });

  test('--purge --yes deletes backups before the emptied install folder is removed, then the data home', async () => {
    const h = harness();
    expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(0);
    expect(h.ops.indexOf(`rm ${layout.backupsDir}`)).toBeLessThan(h.ops.indexOf(`rmdir ${layout.installDir}`));
    expect(h.ops.at(-1)).toBe(`rm ${layout.dataHome}`);
  });

  test('--purge without --yes needs a terminal answer and removes nothing otherwise', async () => {
    const headless = harness();
    expect(await uninstallRelay(headless.deps, { purge: true, yes: false })).toBe(1);
    const declined = harness({ interactive: true, answer: false });
    expect(await uninstallRelay(declined.deps, { purge: true, yes: false })).toBe(1);
    expect([...headless.removed, ...declined.removed, ...headless.events]).toEqual([]);
    const accepted = harness({ interactive: true, answer: true });
    expect(await uninstallRelay(accepted.deps, { purge: true, yes: false })).toBe(0);
    expect(accepted.removed).toContain(layout.dataHome);
  });

  test('purge refuses the filesystem root and the home folder, before removing anything', async () => {
    for (const dataHome of ['/', HOME, '/home']) {
      const refused = harness({ layout: { ...layout, dataHome } });
      expect(await uninstallRelay(refused.deps, { purge: true, yes: true })).toBe(1);
      expect(refused.removed).toEqual([]);
    }
    const h = harness({ layout: { ...layout, backupsDir: HOME } });
    expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(1);
    expect(h.removed).toEqual([]);
  });

  test('docker is refused with a compose hint', async () => {
    const h = harness({ mode: 'docker' });
    expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(1);
    expect(h.lines.join('\n')).toContain('docker compose down');
    expect(h.removed).toEqual([]);
  });

  test('homebrew removes the service, leaves files to brew, and still guards --purge', async () => {
    const h = harness({ mode: 'homebrew', serviceInstalled: true });
    expect(await uninstallRelay(h.deps, { purge: false, yes: false })).toBe(0);
    expect(h.events).toEqual(['removeService']);
    expect(h.removed).toEqual([]);
    expect(h.lines.join('\n')).toContain('brew uninstall relay');
    const purge = harness({ mode: 'homebrew' });
    expect(await uninstallRelay(purge.deps, { purge: true, yes: false })).toBe(1);
  });

  test('uninstall reads --purge and --yes/-y and rejects unknown options', () => {
    expect(uninstallFlagsOf([])).toEqual({ purge: false, yes: false });
    expect(uninstallFlagsOf(['--purge', '-y'])).toEqual({ purge: true, yes: true });
    expect(uninstallFlagsOf(['--yes'])).toEqual({ purge: false, yes: true });
    expect(() => uninstallFlagsOf(['--purgee'])).toThrow();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** Runs `main.ts` as `relay <args>` in-process, capturing its output and exit code; nothing real is removed. */
  async function runRelay(args: readonly string[]): Promise<{ code: number; text: string }> {
    vi.resetModules();
    const dir = '/nonexistent/relay-uninstall-test';
    vi.stubEnv('RELAY_INSTALL_MODE', 'native-direct');
    vi.stubEnv('RELAY_INSTALL_DIR', join(dir, '.relay'));
    vi.stubEnv('RELAY_GLOBAL_DB', join(dir, '.relay-v3', 'global.db'));
    vi.stubEnv('RELAY_PORT', '1');
    const chunks: string[] = [];
    const capture = (chunk: string | Uint8Array): boolean => (chunks.push(String(chunk)), true);
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    const exited = new Promise<number>((done) => vi.spyOn(process, 'exit').mockImplementation(((code?: number) => done(code ?? 0)) as typeof process.exit));
    vi.spyOn(process, 'argv', 'get').mockReturnValue([process.execPath, 'relay', ...args]);
    await import('../../src/cli/main');
    const code = await exited;
    return { code, text: chunks.join('') };
  }

  test('`relay --help` lists uninstall [--purge] [--yes]', async () => {
    const { code, text } = await runRelay(['--help']);
    expect(code).toBe(0);
    expect(text).toContain('uninstall [--purge] [--yes]');
  });

  test('`relay uninstall` dispatches to the uninstaller with its flags parsed', async () => {
    // Headless stdin, so the unconfirmed purge is refused before anything is touched.
    expect(process.stdin.isTTY).toBeFalsy();
    const headless = await runRelay(['uninstall', '--purge']);
    expect(headless.code).toBe(1);
    expect(headless.text).toContain('pass --yes to confirm');
    const typo = await runRelay(['uninstall', '--purgee']);
    expect(typo.code).toBe(1);
    expect(typo.text).toContain('--purgee');
  });
});
