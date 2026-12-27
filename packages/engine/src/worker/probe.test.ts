import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { BrowserDriver, BrowserPage } from '../visual-qa/types';
import { freshCapabilities, probeCapabilities, probeSignedIn, type ProbeRun } from './probe';

/** A machine where everything is on PATH: cargo cannot link, openscad "succeeds" with no output, codex is missing. */
const run: ProbeRun = async (command, args, cwd) => {
  if (command === 'codex') return { code: 127, output: '' };
  if (command === 'cargo' && args[0] === 'build') return { code: 101, output: 'error: linker `cc` not found\n' };
  if (command === 'python3') await writeFile(join(cwd, 'unused'), '');
  return { code: 0, output: `${command} version 1.2.3\n` };
};

function browser(webgl: boolean, closed: string[] = []): BrowserDriver {
  const page = {
    load: async () => undefined,
    evaluate: async (script: string) => (script.includes('webgl') ? webgl : 'relay-probe'),
    screenshot: async () => Buffer.from('png'),
    close: async () => void closed.push('closed'),
  } as unknown as BrowserPage;
  return { open: async () => page };
}

test('a program on PATH passes only when its real work succeeds and produces something', async () => {
  const found = await probeCapabilities({ run, browser: browser(true) });
  const tools = Object.fromEntries(found.tools.map((tool) => [tool.name, tool]));
  expect(tools['git']).toEqual({ name: 'git', version: '1.2.3', ready: true });
  expect(tools['cargo']).toMatchObject({ ready: false, problem: 'failed (exit 101) error: linker `cc` not found' });
  expect(tools['openscad']).toMatchObject({ ready: false, problem: 'ran but produced nothing' });
  expect(tools['codex']).toEqual({ name: 'codex', ready: false, problem: 'not installed' });
  expect(tools['claude']).toMatchObject({ ready: true, signedIn: true }); // only the AI tools are asked
  expect([found.browser, found.webgl]).toEqual([{ ready: true }, { ready: true }]);
});

test('a missing browser or a browser without working 3D is reported as such', async () => {
  const closed: string[] = [];
  const flat = await probeCapabilities({ run, browser: browser(false, closed) });
  expect([flat.browser.ready, flat.webgl]).toEqual([true, { ready: false, problem: 'no working 3D context' }]);
  expect(closed).toEqual(['closed']);
  const none = await probeCapabilities({ run, browser: { open: async () => ({ unavailable: 'No Chromium is installed' }) } });
  expect([none.browser, none.webgl]).toEqual(Array(2).fill({ ready: false, problem: 'No Chromium is installed' }));
  // the server refuses an empty reason, and with it the whole connection
  const silent = await probeCapabilities({ run, browser: { open: async () => { throw new Error(''); } } });
  expect(silent.browser).toEqual({ ready: false, problem: 'failed' });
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

test('a signed-out agy is answered as soon as it says so, not once it stops waiting for a sign-in', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'relay-fake-agy-'));
  try {
    // what agy 1.x prints on stderr when signed out, after which it waits
    await writeFile(join(bin, 'agy'), '#!/bin/sh\necho "Authentication required. Please visit the URL to log in:" >&2\nexec sleep 60\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);
    expect(await probeSignedIn('agy')).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(bin, { recursive: true, force: true });
  }
});

test('reports that it can provision, and on macOS finds OpenSCAD in its app when it is not on PATH', async () => {
  const ran: string[] = [];
  const mac: ProbeRun = async (command, args, cwd) => {
    ran.push(command);
    if (command === 'openscad') return { code: 127, output: '' };
    if (command.endsWith('/OpenSCAD') && args[0] === '-o') await writeFile(join(cwd, 'cube.stl'), 'solid');
    return { code: 0, output: `${command} version 1.2.3\n` };
  };
  const found = await probeCapabilities({ run: mac, browser: browser(true), platform: 'darwin' });
  expect(found.provision).toBe(true);
  expect(found.tools.find((tool) => tool.name === 'openscad')).toMatchObject({ ready: true });
  expect(ran).toContain('/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD');
  const linux = await probeCapabilities({ run: mac, browser: browser(true), platform: 'linux' });
  expect(linux.tools.find((tool) => tool.name === 'openscad')).toMatchObject({ ready: false, problem: 'not installed' });
});
