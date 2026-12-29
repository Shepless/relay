import { expect, test } from 'vitest';
import type { BrowserDriver, BrowserPage } from '../visual-qa/types';
import { freshCapabilities, probeCapabilities, type ProbeRun } from './probe';

/** A machine where everything is on PATH except codex. */
const run: ProbeRun = async (command) => (command === 'codex' ? { code: 127, output: '' } : { code: 0, output: `${command} version 1.2.3
` });

function browser(webgl: boolean, closed: string[] = []): BrowserDriver {
  const page = {
    load: async () => undefined,
    evaluate: async (script: string) => (script.includes('webgl') ? webgl : 'relay-probe'),
    screenshot: async () => Buffer.from('png'),
    close: async () => void closed.push('closed'),
  } as unknown as BrowserPage;
  return { open: async () => page };
}

test('a missing browser or a browser without working 3D is reported as such', async () => {
  const closed: string[] = [];
  const flat = await probeCapabilities({ run, browser: browser(false, closed) });
  expect([flat.browser.ready, flat.webgl]).toEqual([true, { ready: false, problem: 'no working 3D context' }]);
  expect(closed).toEqual(['closed']);
  const none = await probeCapabilities({ run, browser: { open: async () => ({ unavailable: 'No Chromium is installed' }) } });
  expect([none.browser, none.webgl]).toEqual(Array(2).fill({ ready: false, problem: 'No Chromium is installed' }));
  // the server refuses an empty reason, and with it the whole connection
  const silent = await probeCapabilities({ run, browser: { open: async () => { throw new Error(''); } } });
  expect(silent.browser).toEqual({ ready: false, problem: 'couldn’t be checked on this computer' });
});

test('reconnecting reuses a recent probe and redoes an old one, which a sign-in only updates', async () => {
  let clock = 0;
  let probes = 0;
  const found = await probeCapabilities({ run, browser: browser(true) });
  const fresh = freshCapabilities(async () => (probes++, found), () => clock);
  await fresh();
  clock = 60 * 60 * 1_000;
  await fresh();
  expect(probes).toBe(1);
  clock += 1;
  const signedOut = await fresh.setSignedIn('claude', false);
  expect(signedOut.tools.find((tool) => tool.name === 'claude')).toMatchObject({ ready: true, signedIn: false });
  expect(probes).toBe(1);
  await fresh();
  expect(probes).toBe(2);

  // forced, however new the last answer is; two asking at once share one scan
  await Promise.all([fresh.refresh(), fresh.refresh()]);
  expect(probes).toBe(3);
});

test('the capabilities carry the shared tool probe, the browser, and that this worker can provision', async () => {
  const found = await probeCapabilities({ run, browser: browser(true) });
  expect(found.provision).toBe(true);
  expect(found.diagnostics).toBe(true);
  expect(found.tools.find((tool) => tool.name === 'codex')).toEqual({ name: 'codex', ready: false, problem: 'not installed' });
  expect([found.browser, found.webgl]).toEqual([{ ready: true }, { ready: true }]);
});
