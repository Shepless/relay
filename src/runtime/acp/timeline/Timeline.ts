import type { ItemKind } from '../../../shared/contracts/journal';
import type { SessionSink } from '../../runners/RunnerAdapter';
import type { LogFacts, RuntimeLog } from '../../store/StoreCore';
import type { AcpDialect } from '../dialects';

type Update = Record<string, unknown> & { sessionUpdate?: unknown };

const TOOL_STATES: Record<string, string> = { pending: 'pending', in_progress: 'running', completed: 'completed', failed: 'failed' };

/**
 * Turns the runner's stream of session updates into journal items (brief, section 7.1).
 *
 * - Message and thought chunks are gathered into one item per unbroken run of the same kind.
 * - A tool call is one item keyed by its call id: the call and every later update write the same
 *   item, so a re-sent or updated call never makes a second row.
 * - An update Relay does not know is counted in the log by kind and otherwise ignored; a malformed
 *   one never stops the adapter.
 */
export class Timeline {
  /** While true, updates are dropped: a runner replaying an old session must not write it twice. */
  muted = false;
  private turnId = 'none';
  private segments = 0;
  private open: { kind: 'assistant_message' | 'reasoning'; itemId: string; text: string; blocks: unknown[]; messageId: string | undefined } | undefined;

  constructor(
    private readonly sink: SessionSink,
    private readonly dialect: AcpDialect,
    private readonly log: RuntimeLog,
    private readonly facts: LogFacts,
    private readonly onOptionsUpdate: (update: Update) => void,
  ) {}

  beginTurn(turnId: string): void {
    this.turnId = turnId;
    this.segments = 0;
    this.open = undefined;
  }

  /** What streams from now on starts new items: the owner steered the reply, and what follows answers that. */
  cut(): void {
    this.open = undefined;
  }

  handle(update: unknown): void {
    if (this.muted || typeof update !== 'object' || update === null) {
      return;
    }
    const known = update as Update;
    const kind = typeof known.sessionUpdate === 'string' ? known.sessionUpdate : 'unknown';
    try {
      switch (kind) {
        case 'agent_message_chunk':
          return this.chunk('assistant_message', known);
        case 'agent_thought_chunk':
          return this.chunk('reasoning', known);
        case 'tool_call':
        case 'tool_call_update':
          return this.toolCall(known);
        case 'plan':
          this.open = undefined;
          return this.sink.item({ itemId: `${this.turnId}:plan`, kind: 'notice', payload: { noticeKind: 'plan', entries: known.entries ?? [] } });
        case 'config_option_update':
        case 'current_mode_update':
          return this.onOptionsUpdate(known);
        case 'usage_update':
          if (typeof known.used === 'number' && typeof known.size === 'number') {
            this.sink.context(known.used, known.size);
          }
          return;
        case 'user_message_chunk':
          return; // only sent when an old session is replayed; Relay records user messages itself
        default:
          this.log.info('acp.update_ignored', { ...this.facts, turnId: this.turnId, kind });
      }
    } catch {
      this.log.warn('acp.update_failed', { ...this.facts, turnId: this.turnId, kind });
    }
  }

  private chunk(kind: 'assistant_message' | 'reasoning', update: Update): void {
    const content = update.content as { type?: unknown; text?: unknown } | undefined;
    const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
    const messageId = typeof update.messageId === 'string' ? update.messageId : undefined;
    if (!this.open || this.open.kind !== kind || this.open.messageId !== messageId) {
      const itemId = messageId ? `msg:${messageId}:${kind}` : `${this.turnId}:${kind === 'reasoning' ? 'r' : 'm'}${++this.segments}`;
      this.open = { kind, itemId, text: '', blocks: [], messageId };
    }
    this.open.text += text;
    if (content && content.type !== 'text') {
      // Not text (an image, a resource link): kept as sent, beside the text
      this.open.blocks.push(content);
    }
    this.write(this.open.itemId, kind, { text: this.open.text, ...(this.open.blocks.length ? { blocks: this.open.blocks } : {}) }, 'replace');
  }

  private toolCall(update: Update): void {
    this.open = undefined;
    const callId = update.toolCallId;
    if (typeof callId !== 'string' || !callId) {
      this.log.warn('acp.update_failed', { ...this.facts, turnId: this.turnId, kind: 'tool_call_without_id' });
      return;
    }
    // Only what this update carries: a merge keeps what earlier updates said
    const payload: Record<string, unknown> = { callId };
    const copy = (from: string, to: string, map?: (value: unknown) => unknown) => {
      if (update[from] !== undefined && update[from] !== null) {
        payload[to] = map ? map(update[from]) : update[from];
      }
    };
    copy('title', 'title');
    copy('kind', 'toolKind');
    copy('status', 'state', (status) => TOOL_STATES[String(status)] ?? String(status));
    copy('locations', 'locations');
    copy('content', 'content');
    copy('rawInput', 'rawInput');
    copy('rawOutput', 'rawOutput');
    const runnerTool = this.dialect.runnerTool?.(update);
    if (runnerTool) {
      payload.runnerTool = runnerTool;
    }
    const parent = this.dialect.parentCallId?.(update);
    if (parent) {
      payload.parentCallId = parent;
    }
    if (update.sessionUpdate === 'tool_call' && payload.state === undefined) {
      payload.state = 'pending';
    }
    this.write(`tool:${callId}`, 'tool_call', payload, 'merge');
  }

  private write(itemId: string, kind: ItemKind, payload: Record<string, unknown>, mode: 'replace' | 'merge'): void {
    this.sink.item({ itemId, kind, payload, mode });
  }
}
