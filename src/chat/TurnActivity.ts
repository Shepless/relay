import type { ToolState } from './proposed';

/** How often running rows are redrawn. */
export const TICK_MS = 1000;
/**
 * Silence from the agent, with no tool running, before a "Waiting for …" row appears.
 * A minute: reasoning models are often quiet for tens of seconds, and VS Code keeps
 * every finished row, so a short threshold litters the chat.
 */
export const QUIET_MS = 60_000;

/** "8s", "1m 05s", "1h 02m". */
export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) { return `${s}s`; }
  const pad = (n: number) => String(n).padStart(2, '0');
  if (s < 3600) { return `${Math.floor(s / 60)}m ${pad(s % 60)}s`; }
  return `${Math.floor(s / 3600)}h ${pad(Math.floor(s / 60) % 60)}m`;
}

export type RenderTool = (tool: ToolState, isUpdate: boolean) => void;

/**
 * Keeps a turn visibly alive, so a slow step can be told apart from a hung one.
 * Running tool calls show how long they have been running, redrawn every
 * second; when the agent goes quiet with nothing running, a temporary
 * "Waiting for <agent>" row counts the silence until the next update.
 */
export class TurnActivity {
  /** Every tool call of the turn; `start` is set while it runs. */
  private readonly tools = new Map<string, { title: string; status: string; start?: number; hidden: boolean; shown: boolean; subagentId?: string }>();
  private lastUpdate: number;
  private waiting: { id: string; since: number } | undefined;
  private waitN = 0;
  private readonly timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly agentName: string,
    private readonly render: RenderTool,
    private readonly now: () => number = Date.now,
    autoTick = true,
    /** Redraw running calls with their elapsed time (off inside subagent blocks, where redraws can add rows). */
    private readonly liveElapsed = true,
  ) {
    this.lastUpdate = now();
    this.timer = autoTick ? setInterval(() => this.tick(), TICK_MS) : undefined;
  }

  /** Any session update from the agent ends a silence. */
  /** Whether the turn has seen this tool call. */
  has(toolCallId: string): boolean {
    return this.tools.has(toolCallId);
  }

  touch(): void {
    this.lastUpdate = this.now();
    this.endWaiting();
  }

  /**
   * Track a tool call or its update; updates that omit the title keep the
   * earlier one. Agents announce a call with a generic title ("Terminal") and
   * send the real one ("npm test") a moment later, and VS Code can show a
   * changed title as a second row. So a new call is first drawn on the next
   * tick, with the title it has by then, or at once when it ends sooner.
   * `hidden` calls count as running but are never drawn.
   */
  tool(toolCallId: string, title: string | null | undefined, status: string, _isUpdate: boolean, hidden = false, subagentId?: string): void {
    const prev = this.tools.get(toolCallId);
    const done = status === 'completed' || status === 'failed';
    const entry = {
      title: title ?? prev?.title ?? 'Tool call',
      status,
      start: done ? undefined : prev?.start ?? this.now(),
      hidden: hidden || !!prev?.hidden,
      shown: !!prev?.shown,
      subagentId: subagentId ?? prev?.subagentId,
    };
    this.tools.set(toolCallId, entry);
    if (entry.hidden) { return; }
    if (entry.shown || done) { this.draw(toolCallId); }
  }

  tick(): void {
    // Hidden calls (a hand-off) count as running: no "Waiting for …" row meanwhile
    const running = [...this.tools].filter(([, t]) => t.start !== undefined).map(([id]) => id);
    for (const id of running) {
      const t = this.tools.get(id)!;
      // Rows inside a subagent block are drawn once: a changed title can add a row there
      if (!t.hidden && (!t.shown || (this.liveElapsed && !t.subagentId))) { this.draw(id); }
    }
    const quiet = this.now() - this.lastUpdate;
    if (this.waiting) {
      this.renderWaiting('in_progress', true);
    } else if (!running.length && quiet >= QUIET_MS) {
      this.waiting = { id: `relay-waiting-${++this.waitN}`, since: this.lastUpdate };
      this.renderWaiting('in_progress', false);
    }
  }

  /**
   * Draw now every call still waiting for its first tick. Called before the agent's text is
   * streamed: VS Code folds every markdown part before a turn's last tool row into
   * "Completed N steps", so a fast call (under a second) drawn on the next tick or at
   * `dispose()` would land below the reply and fold it away.
   */
  flushUnshown(): void {
    for (const [id, t] of this.tools) { if (!t.shown && !t.hidden) { this.draw(id); } }
  }

  dispose(): void {
    if (this.timer) { clearInterval(this.timer); }
    this.endWaiting();
    // Calls the turn ended before their first tick
    this.flushUnshown();
  }

  /** Draw a call: its first draw adds the row, later ones update it. */
  private draw(id: string): void {
    const t = this.tools.get(id)!;
    const elapsed = t.start === undefined || !this.liveElapsed || t.subagentId ? 0 : this.now() - t.start;
    this.render({ toolCallId: id, title: elapsed >= 1000 ? `${t.title} · ${formatElapsed(elapsed)}` : t.title, status: t.status,
      ...(t.subagentId ? { subagentId: t.subagentId } : {}) }, t.shown);
    t.shown = true;
  }

  private renderWaiting(status: string, isUpdate: boolean): void {
    const w = this.waiting!;
    // A clock time, not a running count: VS Code 1.146 keeps a row's first title, so a
    // counter would freeze at its first value (the team panel shows a live timer)
    const since = new Date(w.since).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    const title = `Waiting for ${this.agentName} (quiet since ${since})`;
    this.render({ toolCallId: w.id, title, status, presentation: 'hiddenAfterComplete' }, isUpdate);
  }

  private endWaiting(): void {
    if (!this.waiting) { return; }
    this.renderWaiting('completed', true);
    this.waiting = undefined;
  }
}
