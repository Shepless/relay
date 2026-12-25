// One turn's ACP `session/update` stream turned into rows: streamed text chunks are joined into one item per run of
// like chunks, written as the run starts and revised with the text so far at most every LIVE_EVERY_MS, so the chat
// shows it as it streams without a write per chunk. Those revisions stay inline in `project.db`; the run's last write,
// when it ends, is the one that goes to `blobs/` if it is large, so a long reply is one blob, not one per revision.
// Tool calls are one item each, revised as they progress, and each file a tool call's diff touches is counted once as a file change of the turn,
// when the call completes: a call announced but then refused, failed or never finished changed nothing.
// A provider's own retry warning (Antigravity prints one as reply text while it retries) is kept as a reasoning note, out of the reply.
// The roadmap changes Lead's tools post (`roadmap_change`) are netted per entity into the turn's one `roadmap_changes` item.
import type { SessionRecords } from './records';

type Update = Readonly<Record<string, unknown>>;

/** The most often a text run still streaming is rewritten: each rewrite stores the whole run so far. */
const LIVE_EVERY_MS = 150;

/**
 * A whole chunk that is one `⚠ STATUS (code N): detail` line with a retryable code. Anything more (prose around it, a
 * second line) is the model's own reply and is kept.
 */
const RETRY_WARNING = /^\s*⚠\s*([A-Z][A-Z_]+ \(code (?:404|409|429|500|502|503|504)\)[^\n]*?)\s*$/;

/** A run of like text chunks: its item key, the text so far, when it was last written, and how much was written. */
interface TextRun {
  readonly kind: string;
  readonly key: string;
  text: string;
  writtenAt: number;
  writtenLength: number;
}

type FlushSchedule = (callback: () => void, ms: number) => () => void;

const defaultSchedule: FlushSchedule = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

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

type RoadmapOp = 'created' | 'edited' | 'removed';

/** One milestone or slice a Lead roadmap tool changed, as `lead-tools` posts it into the turn in flight. */
export type RoadmapChange = { readonly sessionUpdate: 'roadmap_change'; readonly op: RoadmapOp; readonly title: string } & (
  | { readonly entity: 'milestone'; readonly milestoneId: string; readonly code: string | null }
  | { readonly entity: 'slice'; readonly sliceId: string; readonly milestoneId: string; readonly workflowSlug?: string });

/** What an entity changed `prior` and then `next` in one turn nets to; null when the two cancel out (created, then removed). */
function netOp(prior: RoadmapOp | undefined, next: RoadmapOp): RoadmapOp | null {
  if (prior === 'created') return next === 'removed' ? null : 'created';
  return prior === 'removed' && next === 'created' ? 'edited' : next;
}

export class TurnStream {
  private buffered: TextRun | null = null;
  private cancelTrailing: (() => void) | null = null;
  private segments = 0;
  /** The latest diff per path of each tool call not yet ended, written as file changes only if it completes. */
  private readonly pending = new Map<string, Map<string, Diff>>();
  /** Tool calls that have ended, so a diff repeated in a later update is neither held nor counted again. */
  private readonly ended = new Set<string>();
  /** The turn's roadmap changes so far, netted per milestone and slice id. */
  private readonly roadmap = { milestone: new Map<string, RoadmapChange>(), slice: new Map<string, RoadmapChange>() };

  constructor(
    private readonly records: SessionRecords,
    private readonly turnId: number,
    private readonly now: () => number,
    private readonly schedule: FlushSchedule = defaultSchedule,
  ) {}

  update(update: Update): void {
    const kind = String(update.sessionUpdate);
    if (kind.endsWith('_chunk')) return this.chunk(kind, update);
    this.flush();
    if (kind === 'tool_call' || kind === 'tool_call_update') return this.toolCall(update);
    if (kind === 'roadmap_change') return this.roadmapChange(update as RoadmapChange);
    const key = kind === 'plan' ? `plan:${this.turnId}` : `${kind}:${this.turnId}:${++this.segments}`;
    this.records.item(this.turnId, key, kind, update);
  }

  /** Ends the text run being joined with its last write, which holds it all; called when the turn ends. */
  flush(): void {
    this.clearTrailing();
    const run = this.buffered;
    this.buffered = null;
    if (run) this.write(run, false);
  }

  private chunk(kind: string, update: Update): void {
    const content = update.content as { text?: unknown } | undefined;
    const text = typeof content?.text === 'string' ? content.text : '';
    const warning = kind === 'agent_message_chunk' ? RETRY_WARNING.exec(text) : null;
    if (warning) return this.retryNote(warning[1]!);
    if (this.buffered?.kind !== kind) {
      this.flush();
      this.buffered = { kind, key: `${kind}:${this.turnId}:${++this.segments}`, text: '', writtenAt: -Infinity, writtenLength: 0 };
    }
    const run = this.buffered;
    run.text += text;
    if (this.now() - run.writtenAt >= LIVE_EVERY_MS) this.write(run, true);
    else if (this.cancelTrailing === null && run.text.length > run.writtenLength) this.scheduleTrailing(run);
  }

  /** A reasoning item of its own, so neither the reply nor the model's thinking runs into it. */
  private retryNote(detail: string): void {
    this.flush();
    const kind = 'agent_thought_chunk';
    const note = `Brief provider hiccup — retrying automatically… (${detail})`;
    this.records.textRun(this.turnId, `${kind}:${this.turnId}:${++this.segments}`, kind, note, false);
  }

  private scheduleTrailing(run: TextRun): void {
    // Runs while the turn is still open so the tail of a reply is not trapped in memory.
    this.cancelTrailing = this.schedule(() => {
      this.cancelTrailing = null;
      if (this.buffered !== run || run.text.length === run.writtenLength) return;
      this.write(run, true);
    }, LIVE_EVERY_MS);
  }

  private clearTrailing(): void {
    const cancel = this.cancelTrailing;
    if (cancel === null) return;
    this.cancelTrailing = null;
    cancel();
  }

  private write(run: TextRun, streaming: boolean): void {
    this.clearTrailing();
    run.writtenAt = this.now();
    run.writtenLength = run.text.length;
    this.records.textRun(this.turnId, run.key, run.kind, run.text, streaming);
  }

  /** Nets `change` into the turn's changes, and writes them all as the turn's one `roadmap_changes` item. */
  private roadmapChange(change: RoadmapChange): void {
    // A runner's notification is outside our control: anything but a milestone or slice with an id is ignored.
    const changes = change.entity === 'milestone' ? this.roadmap.milestone : change.entity === 'slice' ? this.roadmap.slice : null;
    const id = change.entity === 'milestone' ? change.milestoneId : change.entity === 'slice' ? change.sliceId : null;
    if (changes === null || typeof id !== 'string' || id === '') return;
    const prior = changes.get(id);
    const op = netOp(prior?.op, change.op);
    if (op === null) changes.delete(id);
    else changes.set(id, { ...prior, ...change, op } as RoadmapChange); // the latest fields, a removal keeping what it does not name
    const { milestone, slice } = this.roadmap;
    const payload = { sessionUpdate: 'roadmap_changes', milestones: [...milestone.values()], slices: [...slice.values()] };
    this.records.item(this.turnId, `roadmap_changes:${this.turnId}`, 'roadmap_changes', payload);
  }

  private toolKey(callId: string): string {
    return `tool:${this.turnId}:${callId}`;
  }

  private toolCall(update: Update): void {
    const callId = String(update.toolCallId);
    this.records.item(this.turnId, this.toolKey(callId), 'tool_call', update);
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
