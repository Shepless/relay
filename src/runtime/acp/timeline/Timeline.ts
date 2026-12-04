import type { ItemKind } from '../../../shared/contracts/journal';
import type { SessionSink } from '../../runners/RunnerAdapter';
import type { LogFacts, RuntimeLog } from '../../store/StoreCore';
import type { AcpDialect } from '../dialects';

type Update = Record<string, unknown> & { sessionUpdate?: unknown };

/**
 * A message's text is written to the store at most this often while it streams: the chunks that arrive in between go
 * in one write. The screen does not wait for it: each chunk goes to the open chat at once (`SessionSink.delta`).
 */
export const STREAM_WRITE_MS = 150;

const TOOL_STATES: Record<string, string> = { pending: 'pending', in_progress: 'running', completed: 'completed', failed: 'failed' };

/**
 * Turns the runner's stream of session updates into journal items (brief, section 7.1).
 *
 * - Message and thought chunks are gathered into one item per unbroken run of the same kind. Its first chunk is
 *   written at once (the item takes its place in the transcript, and the first words show); the chunks after it are
 *   written together, at most every `STREAM_WRITE_MS`, and whatever is still held is written before anything else is
 *   (a tool call, a question, a steer, the turn's end: see `flush`). Each chunk's words also go to the open chat the
 *   moment they arrive (`SessionSink.delta`): the screen never waits for a write.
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
  private open: { kind: 'assistant_message' | 'reasoning'; itemId: string; text: string; blocks: unknown[]; messageId: string | undefined; /** Chunks have arrived that are not written yet. */ held: boolean } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** How many chunks arrived, how many writes they made, and how many went to the open chat as they came (for tests and timing). */
  readonly counts = { chunks: 0, writes: 0, deltas: 0 };

  constructor(
    private readonly sink: SessionSink,
    private readonly dialect: AcpDialect,
    private readonly log: RuntimeLog,
    private readonly facts: LogFacts,
    private readonly onOptionsUpdate: (update: Update) => void,
    private readonly writeEveryMs = STREAM_WRITE_MS,
  ) {}

  beginTurn(turnId: string): void {
    this.close();
    this.turnId = turnId;
    this.segments = 0;
  }

  /** What streams from now on starts new items: the owner steered the reply, and what follows answers that. */
  cut(): void {
    this.close();
  }

  /**
   * Writes the text that is still held. Called before anything that must come after it or reads it: a tool call, a
   * question, a steer, and the end of the turn (the summary is lifted from the text as stored).
   */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const open = this.open;
    if (!open?.held) {
      return;
    }
    open.held = false;
    this.counts.writes += 1;
    this.sink.item({ itemId: open.itemId, kind: open.kind, payload: this.payloadOf(open), mode: 'replace', streamed: true });
  }

  /** The run of chunks is over: what is held is written, and the next chunk starts a new item. */
  private close(): void {
    this.flush();
    this.open = undefined;
  }

  private payloadOf(open: NonNullable<Timeline['open']>): Record<string, unknown> {
    return { text: open.text, ...(open.blocks.length ? { blocks: open.blocks } : {}) };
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
          this.close();
          return this.sink.item({ itemId: `${this.turnId}:plan`, kind: 'notice', payload: { noticeKind: 'plan', entries: known.entries ?? [] } });
        case 'config_option_update':
        case 'current_mode_update':
          return this.onOptionsUpdate(known);
        case 'usage_update':
          if (typeof known.used === 'number' && typeof known.size === 'number') {
            this.sink.context(known.used, known.size);
          }
          this.sink.tokens?.(known);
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
    this.counts.chunks += 1;
    const first = !this.open || this.open.kind !== kind || this.open.messageId !== messageId;
    if (!this.open || first) {
      this.close();
      const itemId = messageId ? `msg:${messageId}:${kind}` : `${this.turnId}:${kind === 'reasoning' ? 'r' : 'm'}${++this.segments}`;
      this.open = { kind, itemId, text: '', blocks: [], messageId, held: false };
    }
    const offset = this.open.text.length;
    this.open.text += text;
    if (content && content.type !== 'text') {
      // Not text (an image, a resource link): kept as sent, beside the text
      this.open.blocks.push(content);
    }
    if (first) {
      // The first of a run is written at once: the item is in its place before anything that follows it
      this.counts.writes += 1;
      this.write(this.open.itemId, kind, this.payloadOf(this.open), 'replace');
      this.delta(kind, offset, text);
      return;
    }
    this.delta(kind, offset, text);
    // The rest are gathered: a write per chunk rewrote the whole text each time, some forty times a message
    this.open.held = true;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      try {
        this.flush();
      } catch {
        // (Relay closing as it fired: the store is shut, and what was held goes with the reply that was cut off)
        this.log.warn('acp.update_failed', { ...this.facts, turnId: this.turnId, kind: 'held_text' });
      }
    }, this.writeEveryMs);
    this.timer.unref?.();
  }

  /** The words just added to the item being written, to the open chat at once (the store has them with the next write). */
  private delta(kind: 'assistant_message' | 'reasoning', offset: number, text: string): void {
    if (!text || !this.open) {
      return;
    }
    this.counts.deltas += 1;
    try {
      this.sink.delta?.({ itemId: this.open.itemId, kind, offset, text });
    } catch {
      this.log.warn('acp.update_failed', { ...this.facts, turnId: this.turnId, kind: 'delta' });
    }
  }

  private toolCall(update: Update): void {
    this.close();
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
