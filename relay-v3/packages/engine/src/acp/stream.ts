// One turn's ACP `session/update` stream turned into rows: streamed text chunks are joined into one item per run of
// like chunks (written when the run ends, not per chunk), tool calls are one item each revised as they progress, and
// each file a tool call's diff touches is counted once as a file change of the turn, when the call completes: a call
// announced but then refused, failed or never finished changed nothing.
import type { SessionRecords } from './records';

type Update = Readonly<Record<string, unknown>>;

interface Diff {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
}

function lines(text: string | null): string[] {
  return text === null || text === '' ? [] : text.split('\n');
}

/** Lines added and removed between two texts, counting lines kept in common (as a multiset) as unchanged. */
function lineDelta(oldText: string | null, newText: string): { added: number; removed: number } {
  const before = lines(oldText);
  const after = lines(newText);
  const remaining = new Map<string, number>();
  for (const line of before) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let common = 0;
  for (const line of after) {
    const left = remaining.get(line) ?? 0;
    if (left > 0) {
      common += 1;
      remaining.set(line, left - 1);
    }
  }
  return { added: after.length - common, removed: before.length - common };
}

function diffsOf(update: Update): Diff[] {
  if (!Array.isArray(update.content)) return [];
  return (update.content as unknown[]).flatMap((part) => {
    const diff = part as Record<string, unknown>;
    if (diff?.type !== 'diff' || typeof diff.path !== 'string' || diff.path === '' || typeof diff.newText !== 'string') return [];
    return [{ path: diff.path, oldText: typeof diff.oldText === 'string' ? diff.oldText : null, newText: diff.newText }];
  });
}

export class TurnStream {
  private buffered: { kind: string; text: string } | null = null;
  private segments = 0;
  /** The latest diff per path of each tool call not yet ended, written as file changes only if it completes. */
  private readonly pending = new Map<string, Map<string, Diff>>();
  /** Tool calls that have ended, so a diff repeated in a later update is neither held nor counted again. */
  private readonly ended = new Set<string>();

  constructor(private readonly records: SessionRecords, private readonly turnId: number) {}

  update(update: Update): void {
    const kind = String(update.sessionUpdate);
    if (kind.endsWith('_chunk')) return this.chunk(kind, update);
    this.flush();
    if (kind === 'tool_call' || kind === 'tool_call_update') return this.toolCall(update);
    const key = kind === 'plan' ? `plan:${this.turnId}` : `${kind}:${this.turnId}:${++this.segments}`;
    this.records.item(this.turnId, key, kind, update);
  }

  /** Writes the text run still being joined; called when the turn ends. */
  flush(): void {
    if (!this.buffered) return;
    const { kind, text } = this.buffered;
    this.buffered = null;
    this.records.item(this.turnId, `${kind}:${this.turnId}:${++this.segments}`, kind, { sessionUpdate: kind, text });
  }

  private chunk(kind: string, update: Update): void {
    const content = update.content as { text?: unknown } | undefined;
    const text = typeof content?.text === 'string' ? content.text : '';
    if (this.buffered?.kind === kind) this.buffered.text += text;
    else {
      this.flush();
      this.buffered = { kind, text };
    }
  }

  private toolCall(update: Update): void {
    const callId = String(update.toolCallId);
    this.records.item(this.turnId, `tool:${this.turnId}:${callId}`, 'tool_call', update);
    if (this.ended.has(callId)) return;
    const diffs = this.pending.get(callId) ?? new Map<string, Diff>();
    for (const diff of diffsOf(update)) diffs.set(diff.path, diff);
    this.pending.set(callId, diffs);
    if (update.status !== 'completed' && update.status !== 'failed') return;
    this.pending.delete(callId);
    this.ended.add(callId);
    if (update.status === 'failed') return;
    for (const diff of diffs.values()) {
      const { added, removed } = lineDelta(diff.oldText, diff.newText);
      this.records.fileChanged(this.turnId, diff.path, added, removed);
    }
  }
}
