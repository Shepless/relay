import { join } from 'node:path';
import { expect, test } from 'vitest';
import { layoutOf, type InstallMode } from './runtime';
import { uninstallRelay, type UninstallDeps } from './uninstall';

const HOME = '/home/ann';
const layout = layoutOf({}, HOME);

function harness(over: { mode?: InstallMode; platform?: NodeJS.Platform; serviceInstalled?: boolean; pid?: number | null; stubborn?: boolean; interactive?: boolean; answer?: boolean; layout?: UninstallDeps['layout'] } = {}) {
  const lines: string[] = [];
  const removed: string[] = [];
  const emptied: string[] = [];
  const events: string[] = [];
  let alive = over.pid != null;
  const deps: UninstallDeps = {
    layout: over.layout ?? layout,
    mode: over.mode ?? 'native-direct',
    home: HOME,
    platform: over.platform ?? 'linux',
    out: (line) => void lines.push(line),
    serviceInstalled: async () => over.serviceInstalled ?? false,
    removeService: async () => void events.push('removeService'),
    readPid: async () => over.pid ?? null,
    kill: (pid) => {
      events.push(`kill ${pid}`);
      alive = over.stubborn === true;
    },
    alive: () => alive,
    sleep: async () => undefined,
    remove: async (path) => void removed.push(path),
    removeIfEmpty: async (path) => void emptied.push(path),
    interactive: over.interactive ?? false,
    confirm: async () => over.answer ?? false,
  };
  return { deps, lines, removed, emptied, events };
}

test('uninstall removes the service, stops a running pid and app files, and keeps data and backups', async () => {
  const h = harness({ serviceInstalled: true, pid: 77 });
  expect(await uninstallRelay(h.deps, { purge: false, yes: false })).toBe(0);
  expect(h.events).toEqual(['removeService', 'kill 77']);
  expect(h.removed).toEqual([layout.versionsDir, layout.currentLink, `${layout.currentLink}.next`, join(layout.installDir, 'bin', 'relay'), layout.pidFile, layout.stateFile, layout.lockFile]);
  expect(h.emptied).toEqual([join(layout.installDir, 'bin'), layout.installDir]);
  expect(h.lines.join('\n')).toContain(`Kept your data in ${layout.dataHome}`);
});

test('macOS uninstall also clears the launchd logs; Linux does not', async () => {
  const mac = harness({ platform: 'darwin' });
  await uninstallRelay(mac.deps, { purge: false, yes: false });
  expect(mac.removed).toContain(join(HOME, 'Library', 'Logs', 'Relay'));
  const linux = harness();
  await uninstallRelay(linux.deps, { purge: false, yes: false });
  expect(linux.removed).not.toContain(join(HOME, 'Library', 'Logs', 'Relay'));
});

test('a pid that ignores the signal is reported, not hidden', async () => {
  const h = harness({ pid: 5, stubborn: true });
  expect(await uninstallRelay(h.deps, { purge: false, yes: false })).toBe(0);
  expect(h.lines.join('\n')).toContain('did not stop');
});

test('--purge --yes deletes backups and the data home', async () => {
  const h = harness();
  expect(await uninstallRelay(h.deps, { purge: true, yes: true })).toBe(0);
  expect(h.removed.slice(-2)).toEqual([layout.backupsDir, layout.dataHome]);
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
  const h = harness({ layout: { ...layout, dataHome: HOME } });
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
