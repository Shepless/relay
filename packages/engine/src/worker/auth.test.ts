import type { ServerFrame, WorkerCapabilities, WorkerFrame } from '@relay-v3/contract';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { createSignInHost } from './auth';

const capabilities: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1, tools: [], browser: { ready: false }, webgl: { ready: false } };

function setup() {
  const started: { command: string; args: readonly string[]; cwd: string; child: ChildProcess; killed: unknown[] }[] = [];
  const sent: WorkerFrame[] = [];
  const connection = new AbortController();
  const session = { signal: connection.signal, send: (frame: WorkerFrame) => void sent.push(frame) };
  const supervised: string[] = [];
  const host = createSignInHost({
    supervise: (_pid, dir) => {
      supervised.push(dir);
      return () => void supervised.splice(supervised.indexOf(dir), 1);
    },
    capabilities: { setSignedIn: async (tool, signedIn) => ({ ...capabilities, tools: [{ name: tool as never, ready: true, signedIn }] }) },
    signedIn: async () => true,
    start: (command, args, cwd) => {
      const killed: unknown[] = [];
      // no pid, so ending it signals this fake and no real process group
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
        kill: (signal: unknown) => (killed.push(signal), true),
      }) as unknown as ChildProcess;
      started.push({ command, args, cwd, child, killed });
      return child;
    },
  });
  const handle = (frame: ServerFrame) => host.handle(frame, session);
  return { started, sent, connection, handle, supervised };
}
const login = (signInId: string): ServerFrame => ({ type: 'signin.run', signInId, tool: 'codex', args: ['login', '--device-auth'] });

test('only a listed sign-in command runs; its output goes back, the code goes in and its folder is removed', async () => {
  const { started, sent, handle, supervised } = setup();
  handle({ type: 'signin.run', signInId: 'no', tool: 'codex', args: ['exec', 'rm'] });
  expect(started).toEqual([]);
  expect(sent).toEqual([{ type: 'signin.exit', signInId: 'no', code: null }]);
  sent.length = 0;

  handle(login('a'));
  const [run] = started;
  expect(run).toMatchObject({ command: 'codex', args: ['login', '--device-auth'] });
  expect(supervised).toEqual([run!.cwd]);
  const typed: string[] = [];
  run!.child.stdin!.on('data', (data) => typed.push(String(data)));
  run!.child.stdout!.emit('data', 'visit the page\n');
  handle({ type: 'signin.input', signInId: 'a', chunk: 'code\n' });
  run!.child.emit('close', 0);
  expect(sent).toEqual([{ type: 'signin.output', signInId: 'a', stream: 'stdout', chunk: 'visit the page\n' }, { type: 'signin.exit', signInId: 'a', code: 0 }]);
  expect(typed).toEqual(['code\n']);
  expect(existsSync(run!.cwd)).toBe(false);
  expect(supervised).toEqual([]);

  handle({ type: 'signin.check', signInId: 'c', tool: 'codex' });
  await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'signin.checked', signInId: 'c', capabilities: { tools: [{ name: 'codex', signedIn: true }] } }));
});

test('cancelling ends that program, and losing the connection ends every one', () => {
  const { started, connection, handle } = setup();
  for (const id of ['a', 'b', 'c']) handle(login(id));
  handle({ type: 'signin.cancel', signInId: 'a' });
  expect(started.map((each) => each.killed)).toEqual([['SIGKILL'], [], []]);
  started[0]!.child.emit('close', null);
  connection.abort();
  expect(started.map((each) => each.killed)).toEqual([['SIGKILL'], ['SIGKILL'], ['SIGKILL']]);
  for (const each of started.slice(1)) each.child.emit('close', null);
  expect(started.filter((each) => existsSync(each.cwd))).toEqual([]);
});
