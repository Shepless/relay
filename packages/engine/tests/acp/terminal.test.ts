import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { expect, test, vi } from 'vitest';
import { EngineSession } from '../../src/views/session';
import * as source from '../../src/terminal/bridge';
import { ProjectTerminal, resolveShell } from '../../src/terminal/terminal';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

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
  const jobs = async () => {
    await run(`echo shell=$$; sh -c 'trap "" HUP; echo background=$$; sleep 600; echo done' &`, /background=\d+\r\n/);
    const leader = Number(/shell=(\d+)/.exec(output)?.[1]);
    const background = Number(/background=(\d+)/.exec(output)?.[1]);
    expect(() => process.kill(-background, 0)).not.toThrow(); // A distinct job-control group.
    return () => {
      for (const pid of [leader, background]) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    };
  };
  try {
    await subscribe();
    // Exercise the Linux fallback on restart with a HUP-resistant group. Later launches use real ps.
    if (process.platform === 'linux') {
      const withoutPs = `import os\nos.defpath = os.devnull\n${source.bridge}`;
      vi.spyOn(source, 'bridge', 'get').mockReturnValueOnce(withoutPs);
    }
    await session.answer('terminal.open', { rows: 33, cols: 94 });
    const checkRestart = await jobs();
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
    checkRestart();
    const checkClose = await jobs();
    await session.answer('terminal.close', {});
    checkClose();
    await session.answer('terminal.open', {});
    const checkDrain = await jobs();
    await session.drain();
    checkDrain();
  } finally {
    vi.restoreAllMocks();
    await session.drain();
    vi.unstubAllEnvs();
    rmSync(repoDir, { recursive: true, force: true });
  }
  // Three shell launches and 1 MiB of output outlast the default deadline on a loaded Mac.
}, 20_000);

test.skipIf(process.platform === 'win32')('a missing Python 3 or lost process discovery is named, rejects restart and prevents another shell launch', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'relay-pty-'));
  vi.stubEnv('SHELL', 'sh');
  const session = new EngineSession({
    repoDir, conn: openProjectDatabase(':memory:', Date.now), blobs: new BlobStore(join(repoDir, 'blobs')),
    version: '3.0.0', onClosed: () => undefined, send: () => undefined,
  });
  const restricted = `import os, sys
def restrict(event, args):
    if event in ("subprocess.Popen", "os.scandir") and args[0] in ("ps", "/proc") and os.path.exists("restricted"):
        raise PermissionError("Process listing denied")
sys.addaudithook(restrict)
${source.bridge}`;
  vi.spyOn(source, 'bridge', 'get').mockReturnValue(restricted);
  try {
    const path = process.env['PATH'];
    vi.stubEnv('PATH', repoDir);
    await expect(session.answer('terminal.open', {})).rejects.toThrow(/Python 3 \(python3\) was not found/);
    vi.stubEnv('PATH', path);
    await session.answer('terminal.open', {});
    writeFileSync(join(repoDir, 'restricted'), '');
    await expect(session.answer('terminal.restart', {})).rejects.toThrow(/terminal session cleanup/);
    await expect(session.answer('terminal.open', {})).rejects.toThrow(/Could not start the project shell: cannot list running processes/);
  } finally {
    vi.restoreAllMocks();
    await session.drain();
    vi.unstubAllEnvs();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')('resize reaches a raw foreground program while its unread paste blocks input', async () => {
  vi.stubEnv('SHELL', 'sh');
  const ready = gate();
  const pasted = gate();
  const resized = gate();
  let output = '';
  const terminal = new ProjectTerminal(tmpdir(), ({ stream }) => {
    if (stream.name !== 'terminal') return;
    output += Buffer.from(stream.chunk.base64, 'base64').toString();
    if (output.includes('raw-ready\n')) ready.resolve();
    if (output.includes('paste-ready\n')) pasted.resolve();
    if (output.includes('columns=123, lines=42')) resized.resolve();
  });
  try {
    terminal.subscribe('t');
    await terminal.open({});
    terminal.write({ data: `python3 -uc 'import os, select, signal, tty
tty.setraw(0)
signal.signal(signal.SIGWINCH, lambda *_: print(os.get_terminal_size()))
print("raw-ready")
select.select([0], [], [])
print("paste-ready")
signal.pause()'\n` });
    await ready.promise;
    terminal.write({ data: 'a'.repeat(65_536) });
    await pasted.promise;
    terminal.write({ cols: 123, rows: 42 });
    await resized.promise;
    expect(output).not.toContain('aaaa');
  } finally {
    await terminal.close();
    vi.unstubAllEnvs();
  }
});

test.skipIf(process.platform === 'win32')('a stalled IPC write holds back the next tab and resumes without losing PTY bytes', async () => {
  vi.stubEnv('SHELL', 'sh');
  const stalled = gate();
  const release = gate();
  const done = gate();
  let first = '';
  let second = '';
  let blocked = false;
  const terminal = new ProjectTerminal(tmpdir(), ({ subId, stream }) => {
    if (stream.name !== 'terminal') return;
    const text = Buffer.from(stream.chunk.base64, 'base64').toString();
    if (subId === 'first') first += text;
    else second += text;
    if (!blocked && first.includes('xxxx')) {
      blocked = true;
      stalled.resolve();
      return release.promise;
    }
    if (second.includes('xxxxend')) done.resolve();
  });
  try {
    terminal.subscribe('first');
    await terminal.open({});
    terminal.write({ data: `python3 -c 'print("x" * 1500000 + "end")'\n` });
    await stalled.promise;
    terminal.subscribe('second');
    expect(second).toBe('');
    release.resolve();
    await done.promise;
    expect(second).toBe(first);
    expect(first).toContain('x'.repeat(1_500_000) + 'end');
  } finally {
    release.resolve();
    await terminal.close();
    vi.unstubAllEnvs();
  }
});

test('the shell resolves from SHELL, then the login shell, then bash, and only last bare sh', () => {
  const resolve = (SHELL: string | undefined, loginShell: string | undefined, bash: boolean) =>
    resolveShell({ env: { SHELL }, loginShell: () => loginShell, exists: path => bash && path === '/bin/bash' });
  expect(resolve('/bin/zsh', '/bin/fish', true)).toBe('/bin/zsh');
  expect(resolve(undefined, '/bin/fish', true)).toBe('/bin/fish');
  expect(resolve(undefined, '', true)).toBe('/bin/bash');
  expect(resolve(undefined, undefined, false)).toBe('sh');
});

test.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))('an unset SHELL resolves to a real login shell or bash, never bare sh', () => {
  vi.stubEnv('SHELL', undefined);
  try {
    expect(resolveShell()).not.toBe('sh');
  } finally {
    vi.unstubAllEnvs();
  }
});

test.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))('an interactive bash PTY reports its shell and completes file names on Tab', async () => {
  vi.stubEnv('SHELL', '/bin/bash');
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-pty-')));
  writeFileSync(join(repoDir, 'tab-completion-target.txt'), '');
  let output = '';
  let check: (() => void) | undefined;
  const terminal = new ProjectTerminal(repoDir, ({ stream }) => {
    if (stream.name !== 'terminal') return;
    output += Buffer.from(stream.chunk.base64, 'base64').toString();
    check?.();
  });
  const type = (data: string, marker: RegExp) => {
    const seen = new Promise<void>(resolve => {
      check = () => {
        if (marker.test(output)) resolve();
      };
    });
    terminal.write({ data });
    return seen;
  };
  try {
    terminal.subscribe('t');
    await terminal.open({});
    // The typed command echoes `$0 $SHELL` literally, so only the expanded output matches.
    await type('echo "shell=$0 $SHELL"\n', /shell=\S*bash \/bin\/bash\r\n/);
    await type('ls tab-comp\t', /pletion-target\.txt/);
    // Only a completed name lists the file at a line start; the echoed command line has it after a space.
    // `[\r\n]` covers Bash 5.1+ (bracketed-paste reset ends in `\r`) and older Bash such as macOS 3.2 (`\n`).
    await type('\n', /[\r\n]tab-completion-target\.txt\r\n/);
  } finally {
    check = undefined;
    await terminal.close();
    vi.unstubAllEnvs();
    rmSync(repoDir, { recursive: true, force: true });
  }
});
