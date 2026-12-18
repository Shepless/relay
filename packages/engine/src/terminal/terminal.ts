import type { RpcInput, StreamDelta } from '@relay-v3/contract';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { bridge } from './bridge';

type Size = RpcInput<'terminal.resize'>;
type Chunk = Extract<StreamDelta['stream'], { name: 'terminal' }>['chunk'];
const capacity = 1024 * 1024;

class Scrollback {
  private readonly bytes = Buffer.alloc(capacity);
  private cursor = 0;
  private length = 0;

  append(data: Buffer): void {
    const tail = data.subarray(-capacity);
    const first = tail.copy(this.bytes, this.cursor);
    tail.copy(this.bytes, 0, first);
    this.cursor = (this.cursor + tail.length) % capacity;
    this.length = Math.min(capacity, this.length + tail.length);
  }

  snapshot(): string {
    const start = this.length === capacity ? this.cursor : 0;
    return Buffer.concat([this.bytes.subarray(start, this.length), this.bytes.subarray(0, start)]).toString('base64');
  }
}

interface Live {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<void>;
  ready: Promise<void>;
}

export class ProjectTerminal {
  private live: Live | undefined;
  private history: Scrollback | undefined;
  private size: Size = { cols: 80, rows: 24 };
  private readonly subscribers = new Map<string, number>();
  private stopping: Promise<void> | undefined;

  constructor(private readonly cwd: string | undefined, private readonly send: (delta: StreamDelta) => void) {}

  subscribe(id: string): void {
    this.emit(id, 1, { snapshot: true, running: !!this.live, base64: this.history?.snapshot() ?? '' });
  }

  unsubscribe(id: string): void {
    this.subscribers.delete(id);
  }

  private emit(id: string, seq: number, chunk: Chunk): void {
    this.subscribers.set(id, seq);
    this.send({ type: 'stream.delta', subId: id, seq, stream: { name: 'terminal', chunk } });
  }

  private broadcast(base64 = '', snapshot = false): void {
    for (const [id, seq] of this.subscribers) this.emit(id, seq + 1, { base64, snapshot, running: !!this.live });
  }

  async open(size: RpcInput<'terminal.open'>): Promise<void> {
    if (!this.cwd) throw new Error('Project directory unavailable');
    if (this.stopping) throw new Error('Terminal is closing');
    if (this.live) return this.live.ready;
    this.size = { rows: size.rows ?? this.size.rows, cols: size.cols ?? this.size.cols };
    const { SHELL, HOME, PATH, USER, LANG, LOGNAME, TMPDIR } = process.env;
    const child = spawn('python3', ['-I', '-c', bridge, String(this.size.rows), String(this.size.cols), SHELL || 'sh'], {
      cwd: this.cwd, env: { SHELL, HOME, PATH, USER, LANG, LOGNAME, TMPDIR, TERM: 'xterm-256color' },
    });
    this.history = new Scrollback();
    const closed = new Promise<void>(resolve => child.once('close', () => {
      this.live = undefined;
      this.broadcast();
      resolve();
    }));
    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        void this.close();
        reject(new Error('Terminal startup timed out'));
      }, 5000);
      child.on('error', reject);
      for (const pipe of [child.stdin, child.stdout, child.stderr]) {
        pipe.on('error', () => { void this.close(); });
      }
      // A single byte cannot be split across stream reads.
      child.stderr.once('data', (data: Buffer) => {
        if (data[0] !== 1) return;
        clearTimeout(timeout);
        resolve();
      });
      void closed.then(() => {
        clearTimeout(timeout);
        reject(new Error('Could not start the project shell'));
      });
    });
    this.live = { child, closed, ready };
    this.broadcast('', true);
    child.stdout.on('data', (data: Buffer) => {
      this.history?.append(data);
      if (this.subscribers.size) this.broadcast(data.toString('base64'));
    });
    return ready;
  }

  write(message: Size | RpcInput<'terminal.input'>): void {
    const input = this.live?.child.stdin;
    if (!input?.writable || this.stopping) throw new Error('Terminal is closed');
    if (input.writableLength >= capacity) throw new Error('Terminal input buffer is full');
    input.write(JSON.stringify(message) + '\n');
    if ('cols' in message) this.size = message;
  }

  async close(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.history = undefined;
    if (!this.live) return;
    const { child, closed } = this.live;
    this.stopping = closed;
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 300);
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
    await closed;
    clearTimeout(stop);
    clearTimeout(kill);
    this.stopping = undefined;
  }
}
