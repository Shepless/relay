import { expect, test, vi } from 'vitest';
import { createCliVersions } from './cli-versions';

// The leading fields of npm's real `/latest` bodies for the CLI packages (versions pinned for the test).
const LATEST: Record<string, unknown> = {
  'https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest': { bin: { claude: 'bin/claude.exe' }, name: '@anthropic-ai/claude-code', version: '2.1.353' },
  'https://registry.npmjs.org/@openai%2Fcodex/latest': { bin: { codex: 'bin/codex.js' }, name: '@openai/codex', version: '0.179.0' },
};

const setup = (answers: Record<string, unknown>) => {
  let clock = 0;
  const fetchJson = vi.fn(async (url: string) => {
    if (!(url in answers)) throw new Error('fetch failed');
    return answers[url];
  });
  const changed = vi.fn();
  const read = createCliVersions({ fetchJson }, () => clock, changed);
  return { read, fetchJson, changed, advance: (ms: number) => { clock += ms; } };
};

test('reads the CLI packages themselves, drops unreadable ones, and asks npm at most once an hour', async () => {
  const { read, fetchJson, changed, advance } = setup(LATEST);
  expect(read()).toEqual([]);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  // copilot's lookup failed, so it is left out rather than stored as null; no ACP adapter is ever asked
  expect(fetchJson.mock.calls.map(([url]) => url).sort()).toEqual([...Object.keys(LATEST), 'https://registry.npmjs.org/@github%2Fcopilot/latest'].sort());
  expect(read()).toEqual([{ tool: 'claude', version: '2.1.353' }, { tool: 'codex', version: '0.179.0' }]);

  advance(59 * 60_000);
  read();
  expect(fetchJson).toHaveBeenCalledTimes(3);
  advance(2 * 60_000);
  // reading again until the earlier lookup has settled and the stale answer is refreshed
  await vi.waitFor(() => { read(); expect(fetchJson).toHaveBeenCalledTimes(6); });
  // the same answers again announce nothing
  await Promise.resolve();
  expect(changed).toHaveBeenCalledTimes(1);
});

test('a lookup that found nothing is retried within minutes, not after the hour', async () => {
  const { read, fetchJson, advance } = setup({});
  read();
  await vi.waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(3));
  advance(4 * 60_000);
  read();
  expect(fetchJson).toHaveBeenCalledTimes(3);
  advance(60_000);
  await vi.waitFor(() => { read(); expect(fetchJson).toHaveBeenCalledTimes(6); });
});
