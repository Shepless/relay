// The `preview_*` tools: the engine runs no previews, so each call is forwarded over IPC to the server's preview
// manager as a `preview.command` and answered when its `preview.answer` (or `preview.error`) comes back.
import { engineToServer, type EngineToServer, type ServerToEngine } from '@relay-v3/contract';
import type { ToolHandler } from './server';

/** Each forwarded tool and the IPC preview command it becomes. */
const FORWARDED = {
  preview_status: 'status',
  preview_logs: 'logs',
  preview_snapshot: 'snapshot',
  preview_exec: 'exec',
} as const;

type PreviewReply = Extract<ServerToEngine, { type: 'preview.answer' | 'preview.error' }>;

/** Pairs forwarded preview calls with the server's answers by `callId`. */
export class PreviewForwarder {
  private nextCallId = 1;
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

  constructor(private readonly send: (message: EngineToServer) => void) {}

  /** One handler per forwarded tool; arguments are checked against the IPC contract before anything is sent. */
  handlers(): Record<string, ToolHandler> {
    return Object.fromEntries(Object.entries(FORWARDED).map(([name, tool]) => [name, (input: unknown) => this.forward(tool, input)]));
  }

  /** Settles the call a server reply answers; a reply for no waiting call is ignored. */
  receive(reply: PreviewReply): void {
    const call = this.waiting.get(reply.callId);
    if (!call) return;
    this.waiting.delete(reply.callId);
    if (reply.type === 'preview.answer') call.resolve(reply.answer.output);
    else call.reject(new Error(reply.error.message));
  }

  /** Refuses every call still waiting, as when the engine drains. */
  close(reason: Error): void {
    for (const call of this.waiting.values()) call.reject(reason);
    this.waiting.clear();
  }

  private forward(tool: string, input: unknown): Promise<unknown> {
    const callId = this.nextCallId++;
    const message = engineToServer.parse({ type: 'preview.command', callId, command: { tool, input } });
    return new Promise((resolve, reject) => {
      this.waiting.set(callId, { resolve, reject });
      this.send(message);
    });
  }
}
