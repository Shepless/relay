import { mkdirSync, mkdtempSync, existsSync, readFileSync, symlinkSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, afterEach, describe } from 'vitest';
import { plistPath, unitPath, detectInstallMode, fetchHealth, layoutOf, nodeVersionOk, openBrowser, portOf, prependToolsPath, type Probe } from '../../src/cli/runtime';
import { installService, renderLaunchdPlist, renderSystemdUnit, restartService, serviceStatus, startService, stopService, uninstallService, workerService, type ServiceContext } from '../../src/cli/service';
import { commandOf, installRelayService, launchArgsOf, startRelay } from '../../src/cli/launch';
import { releasePidFile } from '../../src/cli/pid-file';

describe('service', () => {
  // `state = not running` block as posted from a real Mac (NousResearch/hermes-agent#94540); indentation and the running
  // lines follow launchctl's format but are not a capture
  const NOT_RUNNING = '\tstate = not running\n\tminimum runtime = 30\n\truns = 7\n\tlast exit code = 75: EX_TEMPFAIL\n';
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

  test('the systemd unit runs `serve` under the user manager and restarts on failure', () => {
    const unit = renderSystemdUnit('/usr/bin/node', '/home/me/.relay/current/dist/relay-cli.mjs', '/a:/b');
    expect(unit).toContain('ExecStart="/usr/bin/node" "/home/me/.relay/current/dist/relay-cli.mjs" serve');
    expect(unit).toContain('Restart=on-failure\nRestartSec=3\nEnvironment=NODE_ENV=production\nEnvironment="PATH=/a:/b"');
    expect(unit).toContain('WantedBy=default.target');
  });

  test('the systemd unit escapes % specifiers and drops newlines so a path cannot inject directives', () => {
    const unit = renderSystemdUnit('/opt/100%/node', '/home/me/cli.mjs\nExecStartPre=/bin/evil', '/a%h:/b\r\n[Install]');
    expect(unit).toContain('ExecStart="/opt/100%%/node" "/home/me/cli.mjsExecStartPre=/bin/evil" serve');
    expect(unit).toContain('Environment="PATH=/a%%h:/b[Install]"');
    expect(unit.split('\n').filter((line) => line.startsWith('ExecStartPre'))).toEqual([]);
  });

  test('the launchd plist escapes its paths and keeps Relay alive unless it exits cleanly', () => {
    const plist = renderLaunchdPlist('/usr/bin/node', '/Users/a&b/relay-cli.mjs', '/Users/a&b', '/a:/b&c');
    expect(plist).toContain('<string>dev.relay.server</string>');
    expect(plist).toContain('<string>/Users/a&amp;b/relay-cli.mjs</string>\n    <string>serve</string>');
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toContain('/Users/a&amp;b/Library/Logs/Relay/relay.err.log');
    expect(plist).toContain('<key>PATH</key>\n    <string>/a:/b&amp;c</string>');
  });

  test('installed units bake a deduplicated PATH so Homebrew, Docker Desktop and user-installed CLIs resolve', async () => {
    const mac = context('darwin', (line) => line.startsWith('launchctl print'), { nodePath: '/Users/me/.nvm/bin/node', envPath: '/opt/homebrew/bin:/custom/bin::/usr/bin' });
    await installService(mac.ctx);
    const macPath = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(readFileSync(plistPath(mac.ctx.home), 'utf8'))?.[1]?.split(':');
    expect(macPath?.slice(0, 6)).toEqual(['/opt/relay/tools/bin', '/opt/relay/tools/cargo/bin', '/opt/homebrew/bin', '/custom/bin', '/usr/bin', '/Users/me/.nvm/bin']);
    expect(macPath).toEqual(expect.arrayContaining([`${mac.ctx.home}/.docker/bin`, '/opt/homebrew/sbin', '/usr/local/bin', `${mac.ctx.home}/.local/bin`, `${mac.ctx.home}/.npm-global/bin`, `${mac.ctx.home}/.relay/bin`, `${mac.ctx.home}/.cargo/bin`, '/Applications/Docker.app/Contents/Resources/bin']));
    expect(new Set(macPath).size).toBe(macPath?.length);

    const linux = context('linux');
    await installService(linux.ctx);
    const unit = readFileSync(unitPath(linux.ctx.home), 'utf8');
    expect(unit).toContain('Environment="PATH=/opt/relay/tools/bin:/opt/relay/tools/cargo/bin:/custom/bin:/usr/bin:/usr/local/bin:'); // node's /usr/bin is already listed
    expect(unit).not.toContain('.relay/tools/bin');
    expect(unit).not.toContain('/opt/homebrew');
    expect(unit).not.toContain('Docker.app');
  });

  test('systemd install writes the unit, enables and restarts it, and only warns when linger is refused', async () => {
    const { ctx, calls } = context('linux', (line) => line.startsWith('loginctl'));
    expect(await installService(ctx)).toMatch(/linger/);
    expect(readFileSync(unitPath(ctx.home), 'utf8')).toContain('serve');
    expect(calls).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable relay.service', 'systemctl --user restart relay.service', 'loginctl enable-linger me']);
    expect(await installService(context('linux').ctx)).toBeNull();
  });

  test('systemd status, start, stop, restart and uninstall drive systemctl and remove the unit', async () => {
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
  });

  test('launchd install boots out and waits for any old agent before bootstrapping, and uninstall removes the plist', async () => {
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
  });

  test('a launchd job whose plist was deleted by hand is still reported, and uninstall still boots it out', async () => {
    const { ctx, calls } = context('darwin', (line) => line.startsWith('launchctl print') && calls.some((call) => call.startsWith('launchctl bootout')));
    expect(existsSync(plistPath(ctx.home))).toBe(false);
    expect(await serviceStatus(ctx)).toEqual({ installed: true, enabled: true, active: true });
    await uninstallService(ctx);
    expect(calls).toContain('launchctl bootout gui/501/dev.relay.server');
    expect(await serviceStatus(ctx)).toEqual({ installed: false, enabled: false, active: false });
  });

  test('a loaded launchd job that is not running is installed but not active', async () => {
    const { ctx } = context('darwin', () => false, { run: async () => ({ code: 0, stdout: NOT_RUNNING }) });
    expect(await serviceStatus(ctx)).toEqual({ installed: true, enabled: true, active: false });
    expect(await workerService(ctx).status()).toEqual({ installed: true, enabled: true, active: false });
  });

  test('both LaunchAgents swap a Homebrew Cellar Node for the link that survives an upgrade', async () => {
    const agentsFor = async (formula: string, linked: string | null) => {
      const prefix = mkdtempSync(join(tmpdir(), 'relay-brew-'));
      const nodeAt = (version: string): string => {
        const bin = join(prefix, 'Cellar', formula, version, 'bin');
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, 'node'), '');
        return join(bin, 'node');
      };
      const running = nodeAt('22.20.0');
      if (linked) {
        mkdirSync(join(prefix, linked), { recursive: true });
        symlinkSync(running, join(prefix, linked, 'node'));
      }
      // a `bin/node` of another version is not this binary, so it is never used
      if (linked !== 'bin') {
        mkdirSync(join(prefix, 'bin'));
        symlinkSync(nodeAt('25.0.0'), join(prefix, 'bin', 'node'));
      }
      const { ctx } = context('darwin', (line) => line.startsWith('launchctl print'), { nodePath: running, envPath: '' });
      await installService(ctx);
      await workerService(ctx).install();
      const plists = [plistPath(ctx.home), plistPath(ctx.home, 'dev.relay.worker')].map((file) => readFileSync(file, 'utf8'));
      return { prefix, running, plists };
    };
    for (const [formula, linked] of [['node', 'bin'], ['node@22', 'opt/node@22/bin']] as const) {
      const { prefix, plists } = await agentsFor(formula, linked);
      for (const plist of plists) {
        expect(plist).toContain(`<array>\n    <string>${join(prefix, linked, 'node')}</string>`);
        expect(plist).not.toContain('22.20.0');
      }
    }
    const unlinked = await agentsFor('node', null);
    for (const plist of unlinked.plists) expect(plist).toContain(`<string>${unlinked.running}</string>`);
  });

  test('launchd stop waits for the agent to be gone and fails loudly when it never is', async () => {
    const slept: number[] = [];
    const stuck = context('darwin');
    await expect(stopService({ ...stuck.ctx, sleep: async (ms) => void slept.push(ms) })).rejects.toThrow(/still lists dev.relay.server/);
    expect(slept.reduce((total, ms) => total + ms, 0)).toBeGreaterThan(30_000); // outlasts an engine's drain grace
    let polls = 0;
    const draining = context('darwin', (line) => line.startsWith('launchctl print') && ++polls > 2);
    await stopService(draining.ctx);
    expect(draining.calls.filter((line) => line.startsWith('launchctl print'))).toHaveLength(3);
  });

  test('a failing restart aborts the install and other platforms are refused', async () => {
    await expect(installService(context('linux', (line) => line.includes('restart')).ctx)).rejects.toThrow(/restart relay.service failed/);
    await expect(installService(context('win32').ctx)).rejects.toThrow(/no user service for win32/);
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

  test('the worker LaunchAgent installs, reports and uninstalls under its own label on macOS; other platforms are refused', async () => {
    const { ctx, calls } = context('darwin', (line) => line.startsWith('launchctl print') && calls.some((call) => call.startsWith('launchctl bootout')));
    const file = plistPath(ctx.home, 'dev.relay.worker');
    expect(await workerService(ctx, '/srv/a&b').install()).toBeNull();
    const plist = readFileSync(file, 'utf8');
    expect(plist).toContain('<string>dev.relay.worker</string>');
    expect(plist).toContain('<string>/home/me/.relay/current/dist/relay-worker.mjs</string>\n    <string>run</string>');
    expect(plist).toContain('<key>PATH</key>\n    <string>/opt/relay/tools/bin:/opt/relay/tools/cargo/bin:/custom/bin:');
    expect(plist).toContain('<key>RELAY_WORKER_HOME</key>\n    <string>/srv/a&amp;b</string>');
    expect(plist).toContain('/Library/Logs/Relay/relay-worker.out.log');
    expect(plist).toContain('/Library/Logs/Relay/relay-worker.err.log');
    expect(calls).toEqual(['launchctl bootout gui/501/dev.relay.worker', 'launchctl print gui/501/dev.relay.worker', `launchctl bootstrap gui/501 ${file}`]);
    expect(await workerService(ctx).status()).toEqual({ installed: true, enabled: true, active: false });
    await workerService(ctx).uninstall();
    expect(existsSync(file)).toBe(false);
    await expect(workerService(context('win32').ctx).install()).rejects.toThrow('no user service for win32');
  });
});

describe('launch', () => {
  const URL = 'http://127.0.0.1:4242';

  function harness(over: { healthy?: boolean; installed?: boolean; becomesHealthy?: boolean } = {}) {
    const lines: string[] = [];
    const opened: string[] = [];
    const waits: number[] = [];
    const served: Record<string, string>[] = [];
    const deps = {
      port: 4242,
      out: (line: string) => void lines.push(line),
      openBrowser: (url: string) => (opened.push(url), true),
      waitHealthy: async (ms: number) => (waits.push(ms), over.becomesHealthy ?? true),
      healthy: async () => over.healthy ?? false,
      serviceInstalled: async () => over.installed ?? false,
      startService: async () => undefined,
      install: async () => null,
      serve: async (extra: Readonly<Record<string, string>>, onListening: () => void) => (served.push({ ...extra }), onListening(), 0),
    };
    return { deps, lines, opened, waits, served };
  }

  test('`relay --no-open` runs start, and start reads its path and --no-open in any order', () => {
    expect(commandOf(['--no-open'])).toEqual({ command: 'start', rest: ['--no-open'] });
    expect(commandOf(['--no-open', '/p'])).toEqual({ command: 'start', rest: ['--no-open', '/p'] });
    expect(commandOf(['service', 'install', '--no-open'])).toEqual({ command: 'service', rest: ['install', '--no-open'] });
    expect(commandOf([])).toEqual({ command: undefined, rest: [] });
    expect(launchArgsOf(['--no-open', '/p'])).toEqual({ path: '/p', open: false });
    expect(launchArgsOf([])).toEqual({ path: undefined, open: true });
  });

  test('start prints the URL of a running Relay and opens it unless --no-open', async () => {
    const opening = harness({ healthy: true });
    expect(await startRelay(opening.deps, launchArgsOf([]))).toBe(0);
    expect(opening.lines).toEqual([`Relay is running at ${URL}`]);
    expect(opening.opened).toEqual([URL]);

    const quiet = harness({ healthy: true });
    expect(await startRelay(quiet.deps, launchArgsOf(['--no-open']))).toBe(0);
    expect(quiet.lines).toEqual([`Relay is running at ${URL}`]);
    expect(quiet.opened).toEqual([]);
  });

  test('start brings up the installed service, failing if it never turns healthy', async () => {
    const up = harness({ installed: true });
    expect(await startRelay(up.deps, launchArgsOf([]))).toBe(0);
    expect(up.waits).toEqual([15_000]);
    expect(up.opened).toEqual([URL]);

    const down = harness({ installed: true, becomesHealthy: false });
    expect(await startRelay(down.deps, launchArgsOf([]))).toBe(1);
    expect(down.lines).toEqual(['Relay did not become healthy within 15 s; see `relay service status`.']);
    expect(down.opened).toEqual([]);
  });

  test('without a service, start serves in the foreground and reveals the URL once healthy', async () => {
    const fg = harness();
    expect(await startRelay(fg.deps, launchArgsOf(['--no-open']))).toBe(0);
    await Promise.resolve();
    expect(fg.served).toEqual([{}]);
    expect(fg.waits).toEqual([30_000]);
    expect(fg.lines).toEqual([`Relay is running at ${URL}`]);
    expect(fg.opened).toEqual([]);
  });

  test('service install waits for health, prints the URL and opens it unless --no-open', async () => {
    const opening = harness();
    expect(await installRelayService(opening.deps, true)).toBe(0);
    expect(opening.waits).toEqual([15_000]);
    expect(opening.lines).toEqual(['Relay is installed as a user service and started.', `Relay is running at ${URL}`]);
    expect(opening.opened).toEqual([URL]);

    const quiet = harness();
    await installRelayService(quiet.deps, launchArgsOf(['--no-open']).open);
    expect(quiet.lines).toContain(`Relay is running at ${URL}`);
    expect(quiet.opened).toEqual([]);
  });

  test('service install that never turns healthy warns instead of printing or opening the URL', async () => {
    const slow = harness({ becomesHealthy: false });
    expect(await installRelayService(slow.deps, true)).toBe(0);
    expect(slow.lines).toEqual(['Relay is installed as a user service and started.', 'Relay did not become healthy within 15 s; see `relay service status`.']);
    expect(slow.opened).toEqual([]);
  });
});

describe('runtime', () => {
  const probe = (over: Partial<Probe> & { files?: readonly string[]; real?: string } = {}): Probe => ({
    env: {},
    platform: 'linux',
    home: '/home/me',
    scriptPath: '/home/me/.relay/versions/3.33.0/dist/relay-cli.mjs',
    exists: (path) => over.files?.includes(path) ?? false,
    realpath: () => over.real ?? '/home/me/.relay/versions/3.33.0/dist/relay-cli.mjs',
    ...over,
  });

  test('Node 22.20 is the floor', () => {
    expect(['22.20.0', '22.21.1', '23.0.0', '24.1.0'].map(nodeVersionOk)).toEqual([true, true, true, true]);
    expect(['22.19.0', '22.13.0', '20.18.0'].map(nodeVersionOk)).toEqual([false, false, false]);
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

  test('managed tools lead PATH once, preserving inherited order before fallbacks', () => {
    const path = prependToolsPath('/tools', '/usr/bin;;/tools/cargo/bin;/opt/bin;/tools/bin;/usr/bin', ['/opt/bin', '/bin'], ';');
    expect(path).toBe('/tools/bin;/tools/cargo/bin;/usr/bin;/opt/bin;/bin');
  });

  test('layout and port follow the server\'s own variables', () => {
    expect(layoutOf({}, '/h')).toMatchObject({ installDir: '/h/.relay', currentLink: '/h/.relay/current', toolsDir: '/h/.relay/tools', toolsBinDir: '/h/.relay/tools/bin', lockFile: '/h/.relay/update.lock', dataHome: '/h/.relay-v3' });
    expect(layoutOf({ RELAY_INSTALL_DIR: '/opt/r', RELAY_GLOBAL_DB: '/data/custom.db' }, '/h')).toMatchObject({ installDir: '/opt/r', dataHome: '/data', globalDbName: 'custom.db' });
    const none = () => null;
    expect([portOf({}, none), portOf({ PORT: '8080' }, none), portOf({ RELAY_SERVER_PORT: '9000' }, none), portOf({ PORT: 'abc' }, none), portOf({ PORT: '70000' }, none)]).toEqual([4170, 8080, 9000, 4170, 4170]);
    expect(portOf({ RELAY_PORT: '5000', PORT: '8080', RELAY_SERVER_PORT: '9000' }, none)).toBe(5000); // RELAY_PORT > PORT > RELAY_SERVER_PORT
    expect(portOf({ PORT: '8080', RELAY_SERVER_PORT: '9000' }, none)).toBe(8080);
    let read = 0;
    expect(portOf({}, () => (read++, 4321))).toBe(4321); // the port the UI saved, when no variable manages it
    expect(portOf({ PORT: '8080' }, () => (read++, 4321))).toBe(8080);
    expect(read).toBe(1);
  });

  test('health is read from the loopback answer, and nothing answering is null', async () => {
    const answer = (status: number, body: unknown) => (async (url: string | URL | Request) => {
      expect(String(url)).toBe('http://127.0.0.1:4170/api/health');
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    expect(await fetchHealth(4170, answer(200, { ok: true, version: '3.33.0', bootId: 'b1' }))).toEqual({ ok: true, version: '3.33.0', bootId: 'b1' });
    expect(await fetchHealth(4170, answer(503, { ok: false }))).toEqual({ ok: false, version: null, bootId: null });
    expect(await fetchHealth(4170, (async () => Promise.reject(new Error('refused'))) as typeof fetch)).toBeNull();
  });

  test('the browser opener picks the platform command and never throws', () => {
    const calls: string[][] = [];
    const launch = ((cmd: string, args: string[]) => (calls.push([cmd, ...args]), { on: () => undefined, unref: () => undefined })) as never;
    const display = { DISPLAY: ':0' };
    expect(openBrowser('http://x', 'darwin', launch, {})).toBe(true);
    expect(openBrowser('http://x', 'linux', launch, display)).toBe(true);
    expect(openBrowser('http://x', 'linux', launch, { WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    expect(openBrowser('http://x', 'win32', launch, display)).toBe(false);
    expect(calls).toEqual([['open', 'http://x'], ['xdg-open', 'http://x'], ['xdg-open', 'http://x']]);
    expect(openBrowser('http://x', 'linux', (() => { throw new Error('ENOENT'); }) as never, display)).toBe(false);
  });

  test('the browser opener stays closed on headless Linux, SSH sessions and CI', () => {
    const launch = (() => { throw new Error('must not spawn'); }) as never;
    expect(openBrowser('http://x', 'linux', launch, {})).toBe(false);
    expect(openBrowser('http://x', 'linux', launch, { DISPLAY: ':0', SSH_CONNECTION: '1 2 3 4' })).toBe(false);
    expect(openBrowser('http://x', 'darwin', launch, { SSH_TTY: '/dev/pts/0' })).toBe(false);
    expect(openBrowser('http://x', 'darwin', launch, { CI: 'true' })).toBe(false);
  });

  describe('pid-file', () => {
    let dir = '';
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    test('a pid file is removed only by the pid it records, and a missing one is no error', async () => {
      dir = mkdtempSync(join(tmpdir(), 'relay-pid-'));
      const file = join(dir, 'relay.pid');
      await releasePidFile(file, 1);
      writeFileSync(file, '77');
      await releasePidFile(file, 88); // the update already recorded the server that replaces 88: it stays
      expect(readFileSync(file, 'utf8')).toBe('77');
      await releasePidFile(file, 77);
      expect(existsSync(file)).toBe(false);
      expect(readdirSync(dir)).toEqual([]); // no claim file is left behind
    });
  });
});
