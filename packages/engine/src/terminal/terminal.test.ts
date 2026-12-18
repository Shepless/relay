import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { expect, test, vi } from 'vitest';
import { EngineSession } from '../views/session';

test.skipIf(process.platform === 'win32')('a project PTY replays its byte tail and reaps shells on restart, close and drain', async () => {
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-pty-')));
  vi.stubEnv('SHELL', 'sh');
  let output = '';
  let waiting: (() => void) | undefined;
  const session = new EngineSession({
    repoDir, conn: openProjectDatabase(':memory:', Date.now), blobs: new BlobStore(join(repoDir, 'blobs')),
    version: '3.0.0', onClosed: () => undefined,
    send(message) {
      if (message.type !== 'stream.delta' || message.stream.name !== 'terminal') return;
      const { snapshot, base64 } = message.stream.chunk;
      if (snapshot) output = '';
      output += Buffer.from(base64, 'base64').toString();
      waiting?.();
    },
  });
  const subscribe = () => session.receive({ type: 'stream.sub', subId: 't', stream: { name: 'terminal', projectId: 'p' } });
  const run = async (command: string, marker: RegExp) => {
    const received = new Promise<void>(resolve => {
      waiting = () => {
        if (marker.test(output)) resolve();
      };
    });
    await session.answer('terminal.input', { data: command + '\n' });
    await received;
    waiting = undefined;
  };
  const pid = async () => {
    await run('echo shell=$$', /shell=\d+\r\n/);
    return Number(/shell=(\d+)/.exec(output)?.[1]);
  };
  try {
    await subscribe();
    await session.answer('terminal.open', { rows: 33, cols: 94 });
    const first = await pid();
    await run('pwd; echo "$TERM"; stty size', /33 94\r\n/);
    expect(output).toContain(repoDir + '\r\nxterm-256color\r\n');
    await session.answer('terminal.resize', { rows: 45, cols: 112 });
    await run('stty size', /45 112\r\n/);
    await run("PS1=''; python3 -c 'print(\"a\" * 1050000 + \"end\")'", /aaaend\r\n/);
    await session.receive({ type: 'stream.unsub', subId: 't' });
    await session.answer('terminal.open', {});
    const tail = output.slice(-1048576);
    output = '';
    await subscribe();
    expect(output).toBe(tail);
    await session.answer('terminal.restart', {});
    expect(() => process.kill(first, 0)).toThrow(/ESRCH/);
    const second = await pid();
    await session.answer('terminal.close', {});
    expect(() => process.kill(second, 0)).toThrow(/ESRCH/);
    await session.answer('terminal.open', {});
    const third = await pid();
    await session.drain();
    expect(() => process.kill(third, 0)).toThrow(/ESRCH/);
  } finally {
    await session.drain();
    vi.unstubAllEnvs();
    rmSync(repoDir, { recursive: true, force: true });
  }
});
