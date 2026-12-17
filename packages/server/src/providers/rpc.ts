// One JSON-RPC request over a tool's stdio, for what ACP cannot ask (Codex's `account/rateLimits/read`): start the tool
// (no shell, own process group, private temp folder), `initialize`, `initialized`, the request, read its answer, and
// stop the whole process group whether it answered, failed or hung.
import { killDetached, spawnDetached, type DetachedProcess } from './detached';

/** The longest unfinished stdout line kept; a tool that streams more than this without a newline is not answering. */
const MAX_LINE_BYTES = 1024 * 1024;
const CLIENT_INFO = { name: 'relay', version: '1' };

type RpcMessage = { id?: unknown; method?: unknown; result?: unknown; error?: { message?: unknown } };

/** A stdout line as a JSON-RPC message, or null when it is a stray log line. */
function parseMessage(line: string): RpcMessage | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as RpcMessage) : null;
  } catch {
    return null;
  }
}

function converse(proc: DetachedProcess, command: string, method: string, timeoutMs: number): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  return new Promise<unknown>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${command}: no ${method} answer within ${timeoutMs} ms`)), timeoutMs);
    const write = (message: object): void => void proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    // a settled promise ignores whatever comes after, so every path below may reject or resolve without checking
    void proc.exited.then(({ code }) => reject(new Error(`${command} exited (${code}) before it answered ${method}`)));
    const answer = (message: RpcMessage): void => {
      if (message.error) return reject(new Error(String(message.error.message ?? `${method} failed`)));
      if (message.id === 1) {
        write({ method: 'initialized' });
        write({ id: 2, method });
      } else if (message.id === 2) {
        resolve(message.result);
      }
    };
    let buffered = '';
    proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      buffered += chunk;
      for (let end = buffered.indexOf('\n'); end !== -1; end = buffered.indexOf('\n')) {
        const message = parseMessage(buffered.slice(0, end).trim());
        buffered = buffered.slice(end + 1);
        // a request from the tool is refused, a notification or a stray log line ignored: only the two answers matter
        if (message?.method !== undefined) {
          if (message.id !== undefined) write({ id: message.id, error: { code: -32601, message: 'Not available' } });
        } else if (message) {
          answer(message);
        }
      }
      if (buffered.length > MAX_LINE_BYTES) reject(new Error(`${command}: ${method} answer exceeds ${MAX_LINE_BYTES} bytes`));
    });
    write({ id: 1, method: 'initialize', params: { clientInfo: CLIENT_INFO } });
  }).finally(() => clearTimeout(timer));
}

/** `method`'s `result` from `command args` (see `ProviderTools.rpc`); the tool's process group is gone before this settles. */
export async function rpcRequest(
  command: string,
  args: readonly string[],
  method: string,
  timeoutMs: number,
  env: Readonly<Record<string, string>> = {},
): Promise<unknown> {
  const proc = spawnDetached(command, args, env, 'relay-rpc-');
  try {
    return await converse(proc, command, method, timeoutMs);
  } finally {
    await killDetached(proc);
  }
}
