// The host's polled system views: `server` (live telemetry, `global.server.status`, every 5 s) and `host` (its version,
// update and local registry, every 5 min), each pushed to every tab that follows it. Each is read only while at least
// one tab follows, on its timer and on `changed()`, so an idle host asks nothing of the sidecar or the OS.
import type { ViewPatch } from '@relay-v3/contract';

/** The system views a timer re-reads while followed. */
export type PolledViewName = 'server' | 'host';
export type PolledView<N extends PolledViewName> = Extract<ViewPatch['view'], { name: N }>;

/** One subscriber: sent each new value, or ended when nothing true can be shown. */
interface Follower<N extends PolledViewName> {
  send(rev: number, value: PolledView<N>): void;
  fail(error: unknown): void;
}

/** Runs `run` every `ms` until the returned stop is called. */
type Repeat = (ms: number, run: () => void) => () => void;

export interface PolledViewOptions<N extends PolledViewName> {
  readonly name: N;
  readonly read: () => Promise<PolledView<N>['value']>;
  /** How often a followed view is re-read, for what moves on its own (CPU and uptime; a newly published release). */
  readonly intervalMs: number;
  /** The timer; defaults to an `unref`'d `setInterval`, so it never keeps the process alive. */
  readonly repeat?: Repeat;
  /** Where a read that failed while a value is already shown is reported; defaults to `console.error`. */
  readonly report?: (error: unknown) => void;
  /**
   * Keeps the last value (and its revision) when the last follower leaves, so the next follower is sent it at once
   * while a fresh read runs. An idle `changed()` drops it: what it showed is known to be stale.
   */
  readonly retainWhenIdle?: boolean;
}

const unrefRepeat: Repeat = (ms, run) => {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/**
 * Follower-gated: the first follower starts the timer and a read, the last one to leave stops it and drops the value
 * (unless `retainWhenIdle`).
 * One read runs at a time however many follow or ask (a change meanwhile queues one more), and followers are sent a
 * value only when its JSON changed.
 */
export class PolledViewService<N extends PolledViewName> {
  private readonly followers = new Set<Follower<N>>();
  private stopTimer: (() => void) | null = null;
  private rev = 0;
  private json: string | null = null;
  private value: PolledView<N> | null = null;
  private reading = false;
  private again = false;
  /** Bumped when the last follower leaves, so a read begun for an earlier following never lands in a later one. */
  private epoch = 0;

  constructor(private readonly options: PolledViewOptions<N>) {}

  /** Follows the view: the current value is sent at once when known, else once read. Returns what unfollows. */
  follow(follower: Follower<N>): () => void {
    this.followers.add(follower);
    if (this.followers.size === 1) {
      this.stopTimer = (this.options.repeat ?? unrefRepeat)(this.options.intervalMs, () => this.changed());
      if (this.value !== null) follower.send(this.rev, this.value);
      this.changed();
    } else if (this.value !== null) follower.send(this.rev, this.value);
    return () => {
      if (this.followers.delete(follower) && this.followers.size === 0) this.idle();
    };
  }

  /** What the view shows may have changed: it is re-read if followed, after any read under way. */
  changed(): void {
    if (this.followers.size === 0) {
      if (this.options.retainWhenIdle) this.forget();
      return;
    }
    if (this.reading) this.again = true;
    else void this.refresh();
  }

  private idle(): void {
    this.stopTimer?.();
    this.stopTimer = null;
    this.epoch++;
    if (!this.options.retainWhenIdle) this.forget();
    this.reading = false;
    this.again = false;
  }

  private forget(): void {
    this.rev = 0;
    this.json = null;
    this.value = null;
  }

  private async refresh(): Promise<void> {
    const epoch = this.epoch;
    this.reading = true;
    this.again = false;
    let read: PolledView<N>['value'];
    try {
      read = await this.options.read();
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.reading = false;
      // a value already shown stays: a passing sidecar or disk hiccup is retried on the next tick
      if (this.value !== null) {
        (this.options.report ?? console.error)(error);
        if (this.again) void this.refresh();
        return;
      }
      // nothing true has been shown yet: the followers are ended (and may subscribe again)
      const failed = [...this.followers];
      this.followers.clear();
      this.idle();
      for (const follower of failed) follower.fail(error);
      return;
    }
    if (epoch !== this.epoch) return;
    this.reading = false;
    const value = { name: this.options.name, value: read } as PolledView<N>;
    const json = JSON.stringify(value);
    if (json !== this.json) {
      if (this.json !== null) this.rev++;
      this.json = json;
      this.value = value;
      for (const follower of this.followers) follower.send(this.rev, value);
    }
    if (this.again) void this.refresh();
  }
}
