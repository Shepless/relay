import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { probeMachine, probeSignedIn, type BrowserProbe, type ProbeRun } from './machine-probe';

const browser = async (): Promise<BrowserProbe> => ({ browser: { ready: true }, webgl: { ready: true } });

/** A machine where everything is on PATH: cargo cannot link, openscad "succeeds" with no output, codex is missing. */
const run: ProbeRun = async (command, args) => {
  if (command === 'codex') return { code: 127, output: '' };
  if (command === 'cargo' && args[0] === 'build') return { code: 101, output: 'error: linker `cc` not found\n' };
  return { code: 0, output: `${command} version 1.2.3\n` };
};

test('a program on PATH passes only when its real work succeeds and produces something', async () => {
  const { tools: list, browser: seen } = await probeMachine(browser, { run, env: {} });
  const tools = Object.fromEntries(list.map((tool) => [tool.name, tool]));
  expect(tools['git']).toEqual({ name: 'git', version: '1.2.3', ready: true });
  expect(tools['cargo']).toMatchObject({ ready: false, problem: 'installed, but it didn’t work: error: linker `cc` not found' });
  expect(tools['openscad']).toMatchObject({ ready: false, problem: 'ran, but made nothing' });
  expect(tools['codex']).toEqual({ name: 'codex', ready: false, problem: 'not installed' });
  expect(tools['claude']).toMatchObject({ ready: true, signedIn: true }); // only the AI tools are asked
  expect(tools['copilot']).toMatchObject({ ready: true, signedIn: true });
  expect(seen).toEqual({ ready: true });
});

test('on macOS the OpenSCAD app counts where no openscad is on PATH, and on Linux it does not', async () => {
  const ran: string[] = [];
  const mac: ProbeRun = async (command, args, cwd) => {
    ran.push(command);
    if (command === 'openscad') return { code: 127, output: '' };
    if (command.endsWith('/OpenSCAD') && args[0] === '-o') await writeFile(join(cwd, 'cube.stl'), 'solid');
    return { code: 0, output: `${command} version 1.2.3\n` };
  };
  const openscad = async (platform: NodeJS.Platform) => (await probeMachine(browser, { run: mac, platform, env: {} })).tools.find((tool) => tool.name === 'openscad');
  expect(await openscad('darwin')).toMatchObject({ ready: true });
  expect(ran).toContain('/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD');
  expect(await openscad('linux')).toMatchObject({ ready: false, problem: 'not installed' });
});

test('copilot is signed in by a token in the environment, else by the GitHub CLI, else by its own status', async () => {
  const calls: string[] = [];
  const answers = (ok: readonly string[]): ProbeRun => async (command, args) => (calls.push(`${command} ${args.join(' ')}`), { code: ok.includes(command) ? 0 : 1, output: '' });
  expect(await probeSignedIn('copilot', { run: answers([]), env: { GH_TOKEN: 'x' } })).toBe(true);
  expect(calls).toEqual([]);
  expect(await probeSignedIn('copilot', { run: answers(['gh']), env: { GITHUB_TOKEN: ' ' } })).toBe(true);
  expect(calls).toEqual(['gh auth token']);
  expect(await probeSignedIn('copilot', { run: answers(['copilot']), env: {} })).toBe(true);
  expect(await probeSignedIn('copilot', { run: answers([]), env: {} })).toBe(false);
  expect(calls.at(-1)).toBe('copilot auth status');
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
