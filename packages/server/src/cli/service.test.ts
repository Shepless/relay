import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { plistPath, unitPath } from './runtime';
import { installService, renderLaunchdPlist, renderSystemdUnit, restartService, serviceStatus, startService, stopService, uninstallService, workerService, type ServiceContext } from './service';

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
      return { code: fail(line) ? 1 : 0, stdout: '' };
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
  expect(macPath?.slice(0, 4)).toEqual(['/opt/homebrew/bin', '/custom/bin', '/usr/bin', '/Users/me/.nvm/bin']);
  expect(macPath).toEqual(expect.arrayContaining(['/opt/homebrew/sbin', '/usr/local/bin', `${mac.ctx.home}/.local/bin`, `${mac.ctx.home}/.npm-global/bin`, `${mac.ctx.home}/.relay/bin`, '/opt/relay/tools/bin', '/Applications/Docker.app/Contents/Resources/bin']));
  expect(new Set(macPath).size).toBe(macPath?.length);

  const linux = context('linux');
  await installService(linux.ctx);
  const unit = readFileSync(unitPath(linux.ctx.home), 'utf8');
  expect(unit).toContain('Environment="PATH=/custom/bin:/usr/bin:/usr/local/bin:'); // node's /usr/bin is already listed
  expect(unit).toContain(':/opt/relay/tools/bin:');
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
  expect(plist).toContain('<key>PATH</key>\n    <string>/custom/bin:');
  expect(plist).toContain('<key>RELAY_WORKER_HOME</key>\n    <string>/srv/a&amp;b</string>');
  expect(plist).toContain('/Library/Logs/Relay/relay-worker.out.log');
  expect(plist).toContain('/Library/Logs/Relay/relay-worker.err.log');
  expect(calls).toEqual(['launchctl bootout gui/501/dev.relay.worker', 'launchctl print gui/501/dev.relay.worker', `launchctl bootstrap gui/501 ${file}`]);
  expect(await workerService(ctx).status()).toEqual({ installed: true, enabled: true, active: false });
  await workerService(ctx).uninstall();
  expect(existsSync(file)).toBe(false);
  await expect(workerService(context('win32').ctx).install()).rejects.toThrow('no user service for win32');
});
