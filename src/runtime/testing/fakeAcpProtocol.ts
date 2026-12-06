/** The wire shapes and small helpers the scripted fake runner (fakeAcpAgent.ts) speaks with. */
import * as http from 'node:http';

/** ACP protocol version (matches `@agentclientprotocol/sdk` `PROTOCOL_VERSION` without loading the SDK/zod per spawn). */
export const PROTOCOL_VERSION = 1;

export class RequestError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
  static internalError(data?: unknown, message?: string): RequestError {
    return new RequestError(-32603, message ? `Internal error: ${message}` : 'Internal error', data);
  }
  static methodNotFound(method: string): RequestError {
    return new RequestError(-32601, `"Method not found": ${method}`, { method });
  }
}

export interface PromptRequest {
  sessionId: string;
  prompt: { type: string; text?: string; uri?: string; data?: string }[];
}
export interface PromptResponse {
  stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
  usage?: Record<string, unknown>;
}
export interface AgentConnection {
  sessionUpdate(params: { sessionId: string; update: Record<string, unknown> }): Promise<void>;
  requestPermission(params: Record<string, unknown>): Promise<{ outcome: { outcome: string; optionId?: string } }>;
  extNotification(method: string, params: Record<string, unknown>): Promise<void>;
}

/** Minimal HTTP POST using `node:http` (avoids lazy-loading `undici` via global `fetch` in every test process). */
export function postJson(url: string, payload: unknown): Promise<{ text: string; isError: boolean }> {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text: string; isError: boolean });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

export type Step = Record<string, any>;

export interface FakeAgentOptions {
  argv: string[];
  cwd: string;
  pid: number;
  exit: (code: number) => void;
}
