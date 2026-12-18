import type { RpcInput, StreamDelta } from '@relay-v3/contract';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Writable } from 'node:stream';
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
  control: Writable;
  closed: Promise<void>;
  ready: Promise<void>;
}

export class ProjectTerminal {
  private live: Live | undefined;
  private history: Scrollback | undefined;
  private size: Size = { cols: 80, rows: 24 };
  private readonly subscribers = new Map<string, number>();
  private readonly pending = new Map<string, Chunk | null>();
  private sending = false;
  private stopping: Promise<void> | undefined;

  constructor(private readonly cwd: string | undefined, private readonly send: (delta: StreamDelta) => void | Promise<void>) {}

  subscribe(id: string): void {
    this.subscribers.set(id, 0);
    this.pending.set(id, null);
    void this.flush();
  }

  unsubscribe(id: string): void {
    this.subscribers.delete(id);
    this.pending.delete(id);
  }

  // One IPC write in flight across all tabs, including reattaches. Materialize snapshots only at send time.
  private async flush(): Promise<void> {
    this.live?.child.stdout.pause();
    if (this.sending) return;
    this.sending = true;
    try {
      for (const [subId, update] of this.pending) {
        this.pending.delete(subId);
        const seq = (this.subscribers.get(subId) ?? 0) + 1;
        this.subscribers.set(subId, seq);
        const chunk = update ?? { snapshot: true, running: !!this.live, base64: this.history?.snapshot() ?? '' };
        await this.send({ type: 'stream.delta', subId, seq, stream: { name: 'terminal', chunk } });
      }
    } finally {
      this.sending = false;
      this.live?.child.stdout.resume();
    }
  }

  private broadcast(base64 = '', snapshot = false): void {
    const chunk = { base64, snapshot, running: !!this.live };
    // A restart or close can overtake a queued update. Replace it with the latest snapshot.
    for (const id of this.subscribers.keys()) this.pending.set(id, this.pending.has(id) ? null : chunk);
    void this.flush();
  }

  async open(size: RpcInput<'terminal.open'>): Promise<void> {
    if (!this.cwd) throw new Error('Project directory unavailable');
    if (this.stopping) throw new Error('Terminal is closing');
    if (this.live) return this.live.ready;
    this.size = { rows: size.rows ?? this.size.rows, cols: size.cols ?? this.size.cols };
    const { SHELL, HOME, PATH, USER, LANG, LOGNAME, TMPDIR } = process.env;
    const child = spawn('python3', ['-I', '-c', bridge, String(this.size.rows), String(this.size.cols), SHELL || 'sh'], {
      cwd: this.cwd, env: { SHELL, HOME, PATH, USER, LANG, LOGNAME, TMPDIR, TERM: 'xterm-256color' },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    const control = child.stdio[3] as Writable;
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
      for (const pipe of [child.stdin, child.stdout, child.stderr, control]) {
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
    this.live = { child, control, closed, ready };
    this.broadcast('', true);
    child.stdout.on('data', (data: Buffer) => {
      this.history?.append(data);
      if (this.subscribers.size) this.broadcast(data.toString('base64'));
    });
    return ready;
  }

  write(message: Size | RpcInput<'terminal.input'>): void {
    const input = 'cols' in message ? this.live?.control : this.live?.child.stdin;
    if (!input?.writable || this.stopping) throw new Error('Terminal is closed');
    const data = 'cols' in message ? Buffer.alloc(4) : Buffer.from(message.data);
    if (input.writableLength + data.length > capacity) throw new Error('Terminal input buffer is full');
    if ('cols' in message) {
      data.writeUInt16BE(message.rows);
      data.writeUInt16BE(message.cols, 2);
      this.size = message;
    }
    input.write(data);
  }

  async close(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.history = undefined;
    if (!this.live) return;
    const { child, control, closed } = this.live;
    this.stopping = closed;
    control.end();
    child.stdin.destroy();
    child.stdout.destroy();
    const stop = setTimeout(() => child.kill(), 300);
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
    await closed;
    clearTimeout(stop);
    clearTimeout(kill);
    this.stopping = undefined;
  }
}
