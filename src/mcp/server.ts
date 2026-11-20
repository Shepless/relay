/**
 * Relay's agent-facing MCP server (brief, sections 6 and 9.2). A runner starts one per session, over
 * stdio. It holds no logic: every call is passed to the Relay runtime, which knows which session is
 * calling from the environment this process was started with.
 *
 *   RELAY_URL     the runtime's loopback address
 *   RELAY_TOKEN   the secret for it
 *   RELAY_CALLER  the id of the session this instance serves
 */
import * as http from 'node:http';
import * as readline from 'node:readline';

const url = new URL(process.env.RELAY_URL ?? 'http://127.0.0.1:0/');
const token = process.env.RELAY_TOKEN ?? '';
const caller = process.env.RELAY_CALLER ?? '';

function post(body: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ token, caller, ...body });
    const request = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (response.statusCode === 200) {
              resolve(parsed);
            } else {
              reject(new Error(`Relay answered ${response.statusCode}`));
            }
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
    request.end(payload);
  });
}

const write = (message: unknown): void => void process.stdout.write(`${JSON.stringify(message)}\n`);
const unreachable = 'Relay could not be reached. It may have been closed; tell the user.';

async function handle(message: { id?: unknown; method?: unknown; params?: any }): Promise<void> {
  const { id, method, params } = message;
  if (id === undefined || id === null) {
    return; // a notification: nothing to answer
  }
  const result = (value: unknown) => write({ jsonrpc: '2.0', id, result: value });
  switch (method) {
    case 'initialize':
      return result({
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'relay', version: '1' },
      });
    case 'ping':
      return result({});
    case 'tools/list':
      try {
        return result({ tools: (await post({ method: 'list' })).tools });
      } catch {
        return result({ tools: [] });
      }
    case 'tools/call':
      try {
        const answer = await post({ method: 'call', name: params?.name, args: params?.arguments ?? {} });
        return result({ content: [{ type: 'text', text: String(answer.text) }], isError: answer.isError === true });
      } catch {
        return result({ content: [{ type: 'text', text: unreachable }], isError: true });
      }
    default:
      return write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
  }
}

// Announced so the runtime records this process for its session and can close it with the session
void post({ method: 'hello', pid: process.pid }).catch(() => undefined);

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  try {
    void handle(JSON.parse(line));
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
});
process.stdin.on('end', () => process.exit(0));
