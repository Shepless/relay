import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, onTestFinished, test } from 'vitest';
import { releasePidFile } from '../../src/cli/pid-file';
import { detectInstallMode, layoutOf, plistPath, unitPath, type InstallMode, type Probe } from '../../src/cli/runtime';
import { installService, renderLaunchdPlist, renderSystemdUnit, restartService, serviceStatus, startService, stopService, uninstallService, workerService, type ServiceContext } from '../../src/cli/service';
import { uninstallRelay, type UninstallDeps } from '../../src/cli/uninstall';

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

  test('install.sh resolves the latest tag from the redirect without the rate-limited API, and falls back to the API', () => {
    {
      const { out, calls } = resolveVersion('https://github.com/o/r/releases/tag/v3.33.0');
      expect(out).toContain('Downloading Relay v3.33.0...');
      expect(calls).not.toContain('api.github.com');
      for (const call of linesOf(calls)) expect(call).toMatch(BOUNDED);
    }
    {
      const { out, calls } = resolveVersion('https://github.com/o/r/releases');
      expect(calls).toContain('api.github.com');
      for (const call of linesOf(calls)) expect(call).toMatch(BOUNDED);
      expect(out).toContain('Downloading Relay v9.9.9...');
    }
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

  test('install.sh enforces the Node floor, forwards --no-open with bounded downloads, and fails when the service install fails', () => {
    {
      const run = install('22.19.0', []);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('Node.js >= 22.20 is required (found v22.19.0).');
      expect(run.relayCalls).toBe('');
    }
    {
      expect(install('22.20.0', []).relayCalls).toBe('service install\n');
      const quiet = install('22.20.0', ['--no-open']);
      expect(quiet.status).toBe(0);
      expect(quiet.relayCalls).toBe('service install --no-open\n');
      expect(linesOf(quiet.curlCalls)).toHaveLength(2);
      for (const call of linesOf(quiet.curlCalls)) expect(call).toMatch(BOUNDED);
    }
    {
      const run = install('22.20.0', [], undefined, 3);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('service install failed');
    }
  });


  test('install.sh refuses an incomplete release, repairs a broken active version and leaves a complete one in place', () => {
    const file = 'relay-worker.mjs';
    const dir = installDir();
    const run = (omit = '') => install('22.20.0', [], dir, 0, omit, '3.92.0');
    expect(run(file).stderr).toContain('the release is missing its dist files');
    expect(existsSync(join(dir, 'home', 'versions', '3.92.0'))).toBe(false);
    run();
    const installed = join(dir, 'home', 'versions', '3.92.0', 'dist', file);
    rmSync(installed);
    expect(run().status).toBe(0);
    expect(existsSync(installed)).toBe(true);
    const marker = join(dir, 'home', 'versions', '3.92.0', 'in-use');
    writeFileSync(marker, '');
    expect(run().stdout).toContain('already the active version');
    expect(existsSync(marker)).toBe(true);
  });

  test('install.sh takes the update.lock only from a dead or long-empty holder, and releases it even when the run fails', () => {
    {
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
    }
    {
      const run = installOverEmptyLock('');
      expect(run.status).toBe(0);
      expect(run.slept).toBe('1\n1\n');
    }
    {
      const run = installOverEmptyLock(`printf '%s' ${process.pid} > "$LOCK"`);
      expect(run.stderr).toContain(`already running (pid ${process.pid})`);
      expect(readFileSync(run.lock, 'utf8')).toBe(String(process.pid));
    }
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

  test('uninstall aborts with nothing deleted while the running pid will not stop, and proceeds once it is already gone', async () => {
    {
      for (const over of [{ stubborn: true }, { killError: 'EPERM' }]) {
        const h = harness({ pid: 5, ...over });
        expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(1);
        expect(h.removed).toEqual([]);
        expect(h.emptied).toEqual([]);
        expect(h.lines.join('\n')).toMatch(/did not stop|Not allowed to stop pid 5/);
      }
    }
    {
      const gone = harness({ pid: 9, killError: 'ESRCH' });
      expect(await uninstallRelay(gone.deps, { purge: false, yes: false })).toBe(0);
      expect(gone.removed).toContain(layout.versionsDir);
    }
    {
      const h = harness({ mode: 'homebrew', pid: 12 });
      expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(0);
      expect(h.events).toEqual(['kill 12']);
      expect(h.removed).toEqual([layout.backupsDir, layout.dataHome]);
      const stuck = harness({ mode: 'homebrew', pid: 12, stubborn: true });
      expect(await uninstallRelay(stuck.deps, { purge: true, yes: true })).toBe(1);
      expect(stuck.removed).toEqual([]);
    }
  });

  test('uninstall refuses the root and home folders, and --purge needs confirmation', async () => {
    {
      for (const installDir of ['/', HOME]) {
        const h = harness({ serviceInstalled: true, layout: { ...layout, installDir } });
        expect(await uninstallRelay(h.deps, { purge: false, yes: false })).toBe(1);
        expect([...h.removed, ...h.emptied, ...h.events]).toEqual([]);
      }
    }
    {
      for (const dataHome of ['/', HOME, '/home']) {
        const refused = harness({ layout: { ...layout, dataHome } });
        expect(await uninstallRelay(refused.deps, { purge: true, yes: true })).toBe(1);
        expect(refused.removed).toEqual([]);
      }
      const h = harness({ layout: { ...layout, backupsDir: HOME } });
      expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(1);
      expect(h.removed).toEqual([]);
    }
    {
      const headless = harness();
      expect(await uninstallRelay(headless.deps, { purge: true, yes: false })).toBe(1);
      const declined = harness({ interactive: true, answer: false });
      expect(await uninstallRelay(declined.deps, { purge: true, yes: false })).toBe(1);
      expect([...headless.removed, ...declined.removed, ...headless.events]).toEqual([]);
      const accepted = harness({ interactive: true, answer: true });
      expect(await uninstallRelay(accepted.deps, { purge: true, yes: false })).toBe(0);
      expect(accepted.removed).toContain(layout.dataHome);
    }
  });

  test('--purge --yes deletes backups before the emptied install folder is removed, then the data home', async () => {
    const h = harness();
    expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(0);
    expect(h.ops.indexOf(`rm ${layout.backupsDir}`)).toBeLessThan(h.ops.indexOf(`rmdir ${layout.installDir}`));
    expect(h.ops.at(-1)).toBe(`rm ${layout.dataHome}`);
  });

  test('docker uninstall is refused, and homebrew leaves files to brew', async () => {
    {
      const h = harness({ mode: 'docker' });
      expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(1);
      expect(h.lines.join('\n')).toContain('docker compose down');
      expect(h.removed).toEqual([]);
    }
    {
      const h = harness({ mode: 'homebrew', serviceInstalled: true });
      expect(await uninstallRelay(h.deps, { purge: false, yes: false })).toBe(0);
      expect(h.events).toEqual(['removeService']);
      expect(h.removed).toEqual([]);
      expect(h.lines.join('\n')).toContain('brew uninstall relay');
      const purge = harness({ mode: 'homebrew' });
      expect(await uninstallRelay(purge.deps, { purge: true, yes: false })).toBe(1);
    }
  });
});

describe('service', () => {
  // launchctl's format; not a capture
  const RUNNING = '\tstate = running\n\tpid = 4242\n';

  function context(platform: NodeJS.Platform, fail: (line: string) => boolean = () => false, overrides: Partial<ServiceContext> = {}) {
    const calls: string[] = [];
    const ctx: ServiceContext = {
      platform,
      home: mkdtempSync(join(tmpdir(), 'relay-svc-')),
      user: 'me',
      uid: 501,
      nodePath: '/usr/bin/node',
      envPath: '/custom/bin:/usr/bin',
      toolsBinDir: '/opt/relay/tools/bin',
      entry: '/home/me/.relay/current/dist/relay-cli.mjs',
      sleep: async () => undefined,
      run: async (cmd, args) => {
        const line = [cmd, ...args].join(' ');
        calls.push(line);
        return { code: fail(line) ? 1 : 0, stdout: line.startsWith('launchctl print') ? RUNNING : '' };
      },
      ...overrides,
    };
    return { ctx, calls };
  }

  test('service files cannot be injected into: systemd specifiers and newlines are neutralised and plist paths escaped', () => {
    {
      const unit = renderSystemdUnit('/opt/100%/node', '/home/me/cli.mjs\nExecStartPre=/bin/evil', '/a%h:/b\r\n[Install]');
      expect(unit).toContain('ExecStart="/opt/100%%/node" "/home/me/cli.mjsExecStartPre=/bin/evil" serve');
      expect(unit).toContain('Environment="PATH=/a%%h:/b[Install]"');
      expect(unit.split('\n').filter((line) => line.startsWith('ExecStartPre'))).toEqual([]);
    }
    {
      const plist = renderLaunchdPlist('/usr/bin/node', '/Users/a&b/relay-cli.mjs', '/Users/a&b', '/a:/b&c');
      expect(plist).toContain('<string>dev.relay.server</string>');
      expect(plist).toContain('<string>/Users/a&amp;b/relay-cli.mjs</string>\n    <string>serve</string>');
      expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
      expect(plist).toContain('/Users/a&amp;b/Library/Logs/Relay/relay.err.log');
      expect(plist).toContain('<key>PATH</key>\n    <string>/a:/b&amp;c</string>');
    }
  });

  test('systemd install enables and restarts the unit, uninstall removes it, and a failing restart aborts', async () => {
    {
      const { ctx, calls } = context('linux', (line) => line.startsWith('loginctl'));
      expect(await installService(ctx)).toMatch(/linger/);
      expect(readFileSync(unitPath(ctx.home), 'utf8')).toContain('serve');
      expect(calls).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable relay.service', 'systemctl --user restart relay.service', 'loginctl enable-linger me']);
      expect(await installService(context('linux').ctx)).toBeNull();
    }
    {
      const { ctx, calls } = context('linux', (line) => line.includes('is-active'));
      await installService(ctx);
      expect(await serviceStatus(ctx)).toEqual({ installed: true, enabled: true, active: false });
      await startService(ctx);
      await stopService(ctx);
      await restartService(ctx);
      await uninstallService(ctx);
      expect(existsSync(unitPath(ctx.home))).toBe(false);
      expect(calls.slice(-5)).toEqual(['systemctl --user start relay.service', 'systemctl --user stop relay.service', 'systemctl --user restart relay.service', 'systemctl --user disable --now relay.service', 'systemctl --user daemon-reload']);
      expect(await serviceStatus(ctx)).toMatchObject({ installed: false });
    }
    {
      await expect(installService(context('linux', (line) => line.includes('restart')).ctx)).rejects.toThrow(/restart relay.service failed/);
      await expect(installService(context('win32').ctx)).rejects.toThrow(/no user service for win32/);
    }
  });

  test('launchd waits for the old agent to be gone before bootstrapping, uninstalls orphaned jobs and fails loudly on a stuck one', async () => {
    {
      // `print` fails once the agent is gone, which is what stopService waits for
      const { ctx, calls } = context('darwin', (line) => line.startsWith('launchctl bootout') || (line.startsWith('launchctl print') && calls.some((call) => call.startsWith('launchctl bootout'))));
      expect(await installService(ctx)).toBeNull(); // "not loaded" from bootout is ignored
      expect(existsSync(plistPath(ctx.home))).toBe(true);
      expect(calls).toEqual(['launchctl bootout gui/501/dev.relay.server', 'launchctl print gui/501/dev.relay.server', `launchctl bootstrap gui/501 ${plistPath(ctx.home)}`]);
      expect(await serviceStatus(ctx)).toEqual({ installed: true, enabled: true, active: false }); // booted out above, so `print` fails
      await restartService(ctx);
      expect(calls.at(-1)).toBe('launchctl kickstart -k gui/501/dev.relay.server');
      calls.length = 0;
      await stopService(ctx); // booted out, so KeepAlive cannot revive it mid-restore
      await startService(ctx); // bootstrapped again, then kicked
      expect(calls).toEqual(['launchctl bootout gui/501/dev.relay.server', 'launchctl print gui/501/dev.relay.server', `launchctl bootstrap gui/501 ${plistPath(ctx.home)}`, 'launchctl kickstart gui/501/dev.relay.server']);
      calls.length = 0;
      await uninstallService(ctx);
      expect(calls).toEqual(['launchctl bootout gui/501/dev.relay.server', 'launchctl print gui/501/dev.relay.server']);
      expect(existsSync(plistPath(ctx.home))).toBe(false);
    }
    {
      const { ctx, calls } = context('darwin', (line) => line.startsWith('launchctl print') && calls.some((call) => call.startsWith('launchctl bootout')));
      expect(existsSync(plistPath(ctx.home))).toBe(false);
      expect(await serviceStatus(ctx)).toEqual({ installed: true, enabled: true, active: true });
      await uninstallService(ctx);
      expect(calls).toContain('launchctl bootout gui/501/dev.relay.server');
      expect(await serviceStatus(ctx)).toEqual({ installed: false, enabled: false, active: false });
    }
    {
      const slept: number[] = [];
      const stuck = context('darwin');
      await expect(stopService({ ...stuck.ctx, sleep: async (ms) => void slept.push(ms) })).rejects.toThrow(/still lists dev.relay.server/);
      expect(slept.reduce((total, ms) => total + ms, 0)).toBeGreaterThan(30_000); // outlasts an engine's drain grace
      let polls = 0;
      const draining = context('darwin', (line) => line.startsWith('launchctl print') && ++polls > 2);
      await stopService(draining.ctx);
      expect(draining.calls.filter((line) => line.startsWith('launchctl print'))).toHaveLength(3);
    }
  });

  test('the worker unit runs the daemon itself and takes every child process down with it', async () => {
    const { ctx, calls } = context('linux');
    expect(await workerService(ctx, '/srv/worker').install()).toBeNull();
    const unit = readFileSync(unitPath(ctx.home, 'relay-worker.service'), 'utf8');
    expect(unit).toContain('ExecStart="/usr/bin/node" "/home/me/.relay/current/dist/relay-worker.mjs" run\n');
    expect(unit).toContain('KillMode=control-group\n');
    expect(unit).toContain('Environment="RELAY_WORKER_HOME=/srv/worker"\n');
    expect(calls).toContain('systemctl --user restart relay-worker.service');
    expect(await workerService(ctx).status()).toEqual({ installed: true, enabled: true, active: true });
    await workerService(ctx).uninstall();
    expect(existsSync(unitPath(ctx.home, 'relay-worker.service'))).toBe(false);
  });

  const probe = (over: Partial<Probe> & { files?: readonly string[]; real?: string } = {}): Probe => ({
    env: {},
    platform: 'linux',
    home: '/home/me',
    scriptPath: '/home/me/.relay/versions/3.33.0/dist/relay-cli.mjs',
    exists: (path) => over.files?.includes(path) ?? false,
    realpath: () => over.real ?? '/home/me/.relay/versions/3.33.0/dist/relay-cli.mjs',
    ...over,
  });

  test('each of the five install modes is detected, in precedence order', () => {
    const home = '/home/me';
    const sidecar = { RELAY_UPDATER_URL: 'http://x', RELAY_DOCKER_TOKEN: 't' };
    expect(detectInstallMode(probe({ files: ['/.dockerenv'] }))).toBe('docker');
    expect(detectInstallMode(probe({ env: sidecar }))).toBe('docker');
    expect(detectInstallMode(probe({ env: { RELAY_DOCKER_URL: 'http://x' } }))).toBe('native-direct'); // a URL without its token is not a sidecar
    expect(detectInstallMode(probe({ files: ['/x/relay'], scriptPath: '/x/relay', real: '/opt/homebrew/Cellar/relay/3/dist/relay-cli.mjs' }))).toBe('homebrew');
    expect(detectInstallMode(probe({ env: { INVOCATION_ID: 'abc' } }))).toBe('native-systemd');
    expect(detectInstallMode(probe({ files: [unitPath(home)] }))).toBe('native-systemd');
    expect(detectInstallMode(probe({ platform: 'darwin', env: { XPC_SERVICE_NAME: 'dev.relay.server' } }))).toBe('native-launchd');
    expect(detectInstallMode(probe({ platform: 'darwin', files: [plistPath(home)] }))).toBe('native-launchd');
    expect(detectInstallMode(probe({ platform: 'darwin', env: { INVOCATION_ID: 'abc' } }))).toBe('native-direct');
    expect(detectInstallMode(probe())).toBe('native-direct');
    expect(detectInstallMode(probe({ files: ['/.dockerenv'], env: { RELAY_INSTALL_MODE: 'homebrew' } }))).toBe('homebrew'); // the override wins
    expect(detectInstallMode(probe({ env: { RELAY_INSTALL_MODE: 'nonsense' } }))).toBe('native-direct');
  });

  test('a pid file is removed only by the pid it records, and a missing one is no error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-pid-'));
    const file = join(dir, 'relay.pid');
    await releasePidFile(file, 1);
    writeFileSync(file, '77');
    await releasePidFile(file, 88); // the update already recorded the server that replaces 88: it stays
    expect(readFileSync(file, 'utf8')).toBe('77');
    await releasePidFile(file, 77);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(dir)).toEqual([]); // no claim file is left behind
    rmSync(dir, { recursive: true, force: true });
  });
});
