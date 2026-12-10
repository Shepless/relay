// The `server` system view: the host's status (`global.server.status`), pushed to every tab that follows it. It is
// read only while at least one tab follows, on a timer and on `changed()`, so an idle host asks nothing of the sidecar.
import type { RpcOutput, ViewPatch } from '@relay-v3/contract';

export type ServerView = Extract<ViewPatch['view'], { name: 'server' }>;

/** One subscriber: sent each new value, or ended when nothing true can be shown. */
interface Follower {
  send(rev: number, value: ServerView): void;
  fail(error: unknown): void;
}

/** Runs `run` every `ms` until the returned stop is called. */
type Repeat = (ms: number, run: () => void) => () => void;

export interface ServerViewOptions {
  readonly read: () => Promise<RpcOutput<'global.server.status'>>;
  /** How often a followed view is re-read (CPU, memory, uptime move on their own); defaults to 5 s. */
  readonly intervalMs?: number;
  /** The timer; defaults to an `unref`'d `setInterval`, so it never keeps the process alive. */
  readonly repeat?: Repeat;
  /** Where a read that failed while a value is already shown is reported; defaults to `console.error`. */
  readonly report?: (error: unknown) => void;
}

const INTERVAL_MS = 5_000;

const unrefRepeat: Repeat = (ms, run) => {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/**
 * Follower-gated: the first follower starts the timer and a read, the last one to leave stops it and drops the value.
 * One read runs at a time however many follow or ask (a change meanwhile queues one more), and followers are sent a
 * value only when its JSON changed.
 */
export class ServerViewService {
  private readonly followers = new Set<Follower>();
  private stopTimer: (() => void) | null = null;
  private rev = 0;
  private json: string | null = null;
  private value: ServerView | null = null;
  private reading = false;
  private again = false;
  /** Bumped when the last follower leaves, so a read begun for an earlier following never lands in a later one. */
  private epoch = 0;

  constructor(private readonly options: ServerViewOptions) {}

  /** Follows the view: the current value is sent at once when known, else once read. Returns what unfollows. */
  follow(follower: Follower): () => void {
    this.followers.add(follower);
    if (this.followers.size === 1) {
      this.stopTimer = (this.options.repeat ?? unrefRepeat)(this.options.intervalMs ?? INTERVAL_MS, () => this.changed());
      this.changed();
    } else if (this.value !== null) follower.send(this.rev, this.value);
    return () => {
      if (this.followers.delete(follower) && this.followers.size === 0) this.idle();
    };
  }

  /** What the view shows may have changed: it is re-read if followed, after any read under way. */
  changed(): void {
    if (this.followers.size === 0) return;
    if (this.reading) this.again = true;
    else void this.refresh();
  }

  private idle(): void {
    this.stopTimer?.();
    this.stopTimer = null;
    this.epoch++;
    this.rev = 0;
    this.json = null;
    this.value = null;
    this.reading = false;
    this.again = false;
  }

  private async refresh(): Promise<void> {
    const epoch = this.epoch;
    this.reading = true;
    this.again = false;
    let status: RpcOutput<'global.server.status'>;
    try {
      status = await this.options.read();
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
    const value: ServerView = { name: 'server', value: status };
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
