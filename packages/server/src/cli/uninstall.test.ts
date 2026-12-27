import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { layoutOf, type InstallMode } from './runtime';
import { uninstallFlagsOf, uninstallRelay, type UninstallDeps } from './uninstall';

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
  await import('./main');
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
