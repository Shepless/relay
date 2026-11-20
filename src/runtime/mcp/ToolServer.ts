import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { RuntimeLog } from '../store/StoreCore';

export interface ToolServerHandlers {
  list(caller: string): unknown[];
  call(caller: string, name: string, args: unknown): Promise<{ text: string; isError: boolean }>;
  /** An MCP server instance announces itself, so its process is recorded for its session. */
  hello(caller: string, pid: number): void;
}

/**
 * The runtime's end of the agent tools: a server on the loopback interface only, behind a secret
 * made fresh for each start. The per-session MCP server processes that runners launch post here,
 * naming the session they serve.
 */
export class ToolServer {
  readonly token = randomBytes(24).toString('hex');
  private server: http.Server | undefined;
  private port = 0;

  constructor(
    private readonly handlers: ToolServerHandlers,
    private readonly log: RuntimeLog,
  ) {}

  get listening(): boolean {
    return this.port !== 0;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/`;
  }

  async start(): Promise<void> {
    const server = http.createServer((request, response) => void this.handle(request, response));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (server.address() as { port: number }).port;
    server.unref();
  }

  stop(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.method !== 'POST') {
        return answer(405, { error: 'method' });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += (chunk as Buffer).length;
        if (size > 8 * 1024 * 1024) {
          return answer(413, { error: 'too large' });
        }
        chunks.push(chunk as Buffer);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { token?: unknown; caller?: unknown; method?: unknown; name?: unknown; args?: unknown; pid?: unknown };
      const given = Buffer.from(typeof body.token === 'string' ? body.token : '');
      const wanted = Buffer.from(this.token);
      if (given.length !== wanted.length || !timingSafeEqual(given, wanted) || typeof body.caller !== 'string') {
        this.log.warn('tools.unauthorised', {});
        return answer(401, { error: 'unauthorised' });
      }
      if (body.method === 'list') {
        return answer(200, { tools: this.handlers.list(body.caller) });
      }
      if (body.method === 'hello' && typeof body.pid === 'number') {
        this.handlers.hello(body.caller, body.pid);
        return answer(200, {});
      }
      if (body.method === 'call' && typeof body.name === 'string') {
        const result = await this.handlers.call(body.caller, body.name, body.args);
        this.log.info('tools.called', { sessionId: body.caller, tool: body.name, refused: result.isError });
        return answer(200, result);
      }
      return answer(400, { error: 'request' });
    } catch {
      return answer(400, { error: 'request' });
    }
  }
}
