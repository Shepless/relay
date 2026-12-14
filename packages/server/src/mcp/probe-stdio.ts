import { killDetached, spawnDetached, type DetachedProcess } from '../providers/detached.js';
import { redactSecrets } from './bounded-fetch.js';

const PROBE_TIMEOUT_MS = 10_000;
const PROTOCOL = '2025-06-18';
const MAX_PAGES = 10;
const MAX_TOOLS = 500;
const MAX_STDOUT_BYTES = 1_000_000;
const STDERR_TAIL_BYTES = 2_048;
const TEMP_PREFIX = 'relay-mcp-probe-';

interface StdioProbeResult {
  ok: boolean;
  message: string;
  toolCount: number | null;
  toolNames: string[];
}

interface StdioProbeConfig {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

interface StdioProbeDeps {
  version: string;
  /** Overall deadline for the whole probe; defaults to 10 s. */
  signal?: AbortSignal | undefined;
}

interface RpcMessage {
  id?: number;
  result?: { tools?: { name?: unknown }[]; nextCursor?: unknown };
  error?: { message?: string };
}

interface Waiter {
  resolve(message: RpcMessage): void;
  reject(error: Error): void;
}

/** Newline-delimited JSON-RPC over a child's stdio; every wait fails once the child exits, floods stdout or the deadline passes. */
class StdioSession {
  private readonly waiters = new Map<number, Waiter>();
  private failure: Error | null = null;
  private buffer = '';
  private received = 0;
  private stderrTail = '';
  private nextId = 1;

  constructor(
    private readonly proc: DetachedProcess,
    signal: AbortSignal,
  ) {
    proc.stdout?.on('data', (chunk: Buffer | string) => this.onStdout(chunk.toString()));
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-STDERR_TAIL_BYTES);
    });
    void proc.exited.then(({ code }) => {
      const tail = this.stderrTail.trim();
      this.fail(new Error(`command exited with code ${code ?? 'unknown'}${tail ? `: ${tail}` : ''}`));
    });
    if (signal.aborted) this.fail(new Error('Timed out waiting for the server'));
    else signal.addEventListener('abort', () => this.fail(new Error('Timed out waiting for the server')), { once: true });
  }

  async request(method: string, params: Record<string, unknown>): Promise<RpcMessage> {
    const id = this.nextId++;
    const reply = new Promise<RpcMessage>((resolve, reject) => {
      if (this.failure) reject(this.failure);
      else this.waiters.set(id, { resolve, reject });
    });
    this.send({ jsonrpc: '2.0', id, method, params });
    const message = await reply;
    if (message.error) throw new Error(message.error.message ?? `${method} failed`);
    return message;
  }

  notify(method: string): void {
    this.send({ jsonrpc: '2.0', method });
  }

  private send(message: Record<string, unknown>): void {
    this.proc.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const waiter of this.waiters.values()) waiter.reject(this.failure);
    this.waiters.clear();
  }

  private onStdout(text: string): void {
    this.received += text.length;
    if (this.received > MAX_STDOUT_BYTES) return this.fail(new Error('Server output exceeded the size limit'));
    this.buffer += text;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    for (const line of lines) this.onLine(line);
  }

  private onLine(line: string): void {
    let message: RpcMessage;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value !== 'object' || value === null) return;
      message = value as RpcMessage;
    } catch {
      return; // servers log banners to stdout
    }
    if (typeof message.id !== 'number') return;
    this.waiters.get(message.id)?.resolve(message);
    this.waiters.delete(message.id);
  }
}

async function listTools(session: StdioSession, version: string): Promise<string[]> {
  await session.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'relay', version } });
  session.notify('notifications/initialized');
  const names: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES && names.length < MAX_TOOLS; page++) {
    const { result } = await session.request('tools/list', cursor ? { cursor } : {});
    for (const tool of result?.tools ?? []) if (typeof tool.name === 'string') names.push(tool.name);
    if (typeof result?.nextCursor !== 'string' || result.nextCursor === '') break;
    cursor = result.nextCursor;
  }
  return names.slice(0, MAX_TOOLS);
}

/** Starts the local command, lists its tools over stdio and always tears the whole process group (and its temp folder) down. */
export async function probeStdio(config: StdioProbeConfig, deps: StdioProbeDeps): Promise<StdioProbeResult> {
  const signal = deps.signal ?? AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const secrets = Object.values(config.env);
  let proc: DetachedProcess | null = null;
  try {
    proc = spawnDetached(config.command, config.args, config.env, TEMP_PREFIX);
    const names = await listTools(new StdioSession(proc, signal), deps.version);
    return { ok: true, message: `Connected, ${names.length} tools`, toolCount: names.length, toolNames: names };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Connection failed';
    return { ok: false, message: redactSecrets(reason, secrets), toolCount: null, toolNames: [] };
  } finally {
    if (proc) await killDetached(proc);
  }
}
