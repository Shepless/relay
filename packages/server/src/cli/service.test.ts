import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { plistPath, unitPath } from './runtime';
import { installService, renderLaunchdPlist, renderSystemdUnit, restartService, serviceStatus, startService, stopService, uninstallService, type ServiceContext } from './service';

function context(platform: NodeJS.Platform, fail: (line: string) => boolean = () => false) {
  const calls: string[] = [];
  const ctx: ServiceContext = {
    platform,
    home: mkdtempSync(join(tmpdir(), 'relay-svc-')),
    user: 'me',
    uid: 501,
    nodePath: '/usr/bin/node',
    entry: '/home/me/.relay/current/dist/relay-cli.mjs',
    sleep: async () => undefined,
    run: async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      calls.push(line);
      return { code: fail(line) ? 1 : 0, stdout: '' };
    },
  };
  return { ctx, calls };
}

test('the systemd unit runs `serve` under the user manager and restarts on failure', () => {
  const unit = renderSystemdUnit('/usr/bin/node', '/home/me/.relay/current/dist/relay-cli.mjs');
  expect(unit).toContain('ExecStart="/usr/bin/node" "/home/me/.relay/current/dist/relay-cli.mjs" serve');
  expect(unit).toContain('Restart=on-failure\nRestartSec=3\nEnvironment=NODE_ENV=production');
  expect(unit).toContain('WantedBy=default.target');
});

test('the launchd plist escapes its paths and keeps Relay alive unless it exits cleanly', () => {
  const plist = renderLaunchdPlist('/usr/bin/node', '/Users/a&b/relay-cli.mjs', '/Users/a&b');
  expect(plist).toContain('<string>dev.relay.server</string>');
  expect(plist).toContain('<string>/Users/a&amp;b/relay-cli.mjs</string>\n    <string>serve</string>');
  expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  expect(plist).toContain('/Users/a&amp;b/Library/Logs/Relay/relay.err.log');
});

test('systemd install writes the unit, enables it, and only warns when linger is refused', async () => {
  const { ctx, calls } = context('linux', (line) => line.startsWith('loginctl'));
  expect(await installService(ctx)).toMatch(/linger/);
  expect(readFileSync(unitPath(ctx.home), 'utf8')).toContain('serve');
  expect(calls).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable --now relay.service', 'loginctl enable-linger me']);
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

test('launchd install boots out any old agent, bootstraps the new one, and uninstall removes the plist', async () => {
  // `print` fails once the agent is gone, which is what stopService waits for
  const { ctx, calls } = context('darwin', (line) => line.startsWith('launchctl bootout') || (line.startsWith('launchctl print') && calls.some((call) => call.startsWith('launchctl bootout'))));
  expect(await installService(ctx)).toBeNull(); // "not loaded" from bootout is ignored
  expect(existsSync(plistPath(ctx.home))).toBe(true);
  expect(calls).toEqual(['launchctl bootout gui/501/dev.relay.server', `launchctl bootstrap gui/501 ${plistPath(ctx.home)}`]);
  expect(await serviceStatus(ctx)).toEqual({ installed: true, enabled: true, active: false }); // booted out above, so `print` fails
  await restartService(ctx);
  expect(calls.at(-1)).toBe('launchctl kickstart -k gui/501/dev.relay.server');
  calls.length = 0;
  await stopService(ctx); // booted out, so KeepAlive cannot revive it mid-restore
  await startService(ctx); // bootstrapped again, then kicked
  expect(calls).toEqual(['launchctl bootout gui/501/dev.relay.server', 'launchctl print gui/501/dev.relay.server', `launchctl bootstrap gui/501 ${plistPath(ctx.home)}`, 'launchctl kickstart gui/501/dev.relay.server']);
  await uninstallService(ctx);
  expect(existsSync(plistPath(ctx.home))).toBe(false);
});

test('launchd stop waits for the agent to be gone and fails loudly when it never is', async () => {
  const slept: number[] = [];
  const stuck = context('darwin');
  await expect(stopService({ ...stuck.ctx, sleep: async (ms) => void slept.push(ms) })).rejects.toThrow(/still lists dev.relay.server/);
  expect(slept).toHaveLength(20);
  let polls = 0;
  const draining = context('darwin', (line) => line.startsWith('launchctl print') && ++polls > 2);
  await stopService(draining.ctx);
  expect(draining.calls.filter((line) => line.startsWith('launchctl print'))).toHaveLength(3);
});

test('a failing enable aborts the install and other platforms are refused', async () => {
  await expect(installService(context('linux', (line) => line.includes('enable --now')).ctx)).rejects.toThrow(/enable --now relay.service failed/);
  await expect(installService(context('win32').ctx)).rejects.toThrow(/no user service for win32/);
});
