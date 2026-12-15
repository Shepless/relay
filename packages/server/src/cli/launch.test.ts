import { expect, test } from 'vitest';
import { commandOf, installRelayService, launchArgsOf, startRelay } from './launch';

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
