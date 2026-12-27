import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { bootstrapOverSsh, SSH_STEPS, workerOrigin, type BootstrapOptions, type SshOptions } from './ssh-bootstrap';

function setup(fail?: string, online = true) {
  const calls: { args: readonly string[]; options: SshOptions }[] = [];
  const steps: number[] = [];
  const options: BootstrapOptions = {
    host: 'me@box', origin: 'https://relay.example.com', version: '3.4.5', signal: new AbortController().signal,
    pairing: () => ({ code: 'SECRET-CODE', online: () => online }),
    run: async (args, given) => {
      calls.push({ args, options: given });
      return fail !== undefined && args.at(-1)!.includes(fail) ? { code: 1, output: 'it broke\n' } : { code: 0, output: '' };
    },
    sleep: async () => undefined,
    onStep: (index) => void steps.push(index),
  };
  return { calls, steps, options };
}

test('checks, installs, pairs and starts in order, the code only on standard input', async () => {
  const { calls, steps, options } = setup();
  await bootstrapOverSsh(options);
  expect(steps).toEqual([0, 1, 2, 3, 4]);
  const scripts = calls.map(({ args }) => args.at(-1)!);
  expect(scripts[1]).toContain('RELAY_VERSION=3.4.5 sh "$file" --no-service');
  expect(scripts[2]).toContain('worker pair https://relay.example.com');
  expect(scripts[3]).toContain('worker service install');
  expect(calls.every(({ args }) => args.at(-3) === '--' && args.at(-2) === 'me@box' && args.includes('BatchMode=yes'))).toBe(true);
  expect(JSON.stringify(calls.map(({ args }) => args))).not.toContain('SECRET-CODE');
  expect(calls.map(({ options: given }) => given.input)).toEqual([undefined, undefined, 'SECRET-CODE\n', undefined]);
});

test('stops at the first failure or when the worker never connects, and refuses a target ssh would read as an option', async () => {
  const broken = setup('worker pair');
  await expect(bootstrapOverSsh(broken.options)).rejects.toThrow(`${SSH_STEPS[2]} failed: it broke`);
  expect(broken.calls).toHaveLength(3);
  await expect(bootstrapOverSsh(setup(undefined, false).options)).rejects.toThrow(SSH_STEPS[4]);
  // the session preflight is part of the first step, so a failure there never issues a pairing code
  const headless = setup('launchctl print');
  let issued = 0;
  await expect(bootstrapOverSsh({ ...headless.options, pairing: () => (issued++, { code: 'x', online: () => true }) })).rejects.toThrow(SSH_STEPS[0]);
  expect(issued).toBe(0);

  for (const host of ['-oProxyCommand=x', 'me@-x', 'a b', 'a;rm']) {
    const bad = setup();
    await expect(bootstrapOverSsh({ ...bad.options, host }), host).rejects.toThrow('user@host');
    expect(bad.calls).toEqual([]);
  }
  expect(workerOrigin('http://a;rm')).toBeNull();
});

test('accepts Linux and logged-in macOS only, and on Linux fails when the worker would stop after SSH disconnects', async () => {
  const { calls, options } = setup();
  await bootstrapOverSsh(options);
  const home = mkdtempSync(join(tmpdir(), 'relay-ssh-bootstrap-'));
  const program = (path: string, body: string): void => {
    writeFileSync(join(home, path), `#!/bin/sh\n${body}\n`);
    chmodSync(join(home, path), 0o755);
  };
  try {
    mkdirSync(join(home, '.relay/bin'), { recursive: true });
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    program('.relay/bin/relay', 'exit 0'); // a refused linger is only a warning there
    const remote = (step: number, os: string, linger = 'no') => {
      program('.local/bin/uname', `echo ${os}`);
      program('.local/bin/loginctl', `echo Linger=${linger}`);
      return spawnSync('sh', ['-c', calls[step]!.args.at(-1)!], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
    };
    program('.local/bin/launchctl', '[ "$1 $2" = "print gui/$(id -u)" ]');
    expect([remote(0, 'Linux').status, remote(0, 'Darwin').status]).toEqual([0, 0]);
    program('.local/bin/launchctl', 'exit 113'); // a Mac nobody is logged in to
    expect(remote(0, 'Darwin')).toMatchObject({ status: 1, stderr: expect.stringContaining('logged in') });
    expect(remote(0, 'Linux').status).toBe(0);
    expect(remote(0, 'FreeBSD')).toMatchObject({ status: 1, stderr: expect.stringContaining('Linux or macOS only') });
    expect(remote(3, 'Darwin').status).toBe(0); // no linger on macOS
    expect(remote(3, 'Linux', 'yes').status).toBe(0);
    const refused = remote(3, 'Linux');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('sudo loginctl enable-linger');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
