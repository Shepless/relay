/** Schedules one callback for the next frame; the browser's is `requestAnimationFrame`. */
export interface FrameScheduler {
  request(callback: () => void): number;
  cancel(handle: number): void;
}

const FRAME_FALLBACK_MS = 100;

interface PendingFrame {
  raf: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

let nextHandle = 1;
const pendingFrames = new Map<number, PendingFrame>();

function settleFrame(handle: number): boolean {
  const entry = pendingFrames.get(handle);
  if (!entry) return false;
  pendingFrames.delete(handle);
  if (entry.raf !== null) cancelAnimationFrame(entry.raf);
  if (entry.timer !== null) clearTimeout(entry.timer);
  return true;
}

/** Pairs `requestAnimationFrame` with a 100ms timer so occluded or throttled tabs still drain streamed deltas. */
export const animationFrames: FrameScheduler = {
  request: (callback) => {
    const handle = nextHandle++;
    const entry: PendingFrame = { raf: null, timer: null };
    pendingFrames.set(handle, entry);
    const fire = (): void => {
      if (!settleFrame(handle)) return;
      callback();
    };
    entry.timer = setTimeout(fire, FRAME_FALLBACK_MS);
    entry.raf = requestAnimationFrame(fire);
    return handle;
  },
  cancel: (handle) => {
    settleFrame(handle);
  },
};

/**
 * Coalesces items pushed between frames into one `flush` per frame, in the order pushed: a fast stream renders at
 * most once a frame however many deltas arrive, and none is dropped.
 */
export class FrameBatcher<T> {
  private pending: T[] = [];
  private handle: number | null = null;

  constructor(
    private readonly flush: (items: readonly T[]) => void,
    private readonly frames: FrameScheduler = animationFrames,
  ) {}

  push(item: T): void {
    this.pending.push(item);
    this.handle ??= this.frames.request(this.drain);
  }

  /** Delivers what is waiting now, without waiting for the frame: the feed has ended and nothing more will come. */
  flushNow(): void {
    if (this.handle === null) return;
    this.frames.cancel(this.handle);
    this.drain();
  }

  /** Drops what is waiting and the frame booked for it: its subscriber has stopped listening. */
  cancel(): void {
    if (this.handle !== null) this.frames.cancel(this.handle);
    this.handle = null;
    this.pending = [];
  }

  private readonly drain = (): void => {
    const items = this.pending;
    this.pending = [];
    this.handle = null;
    this.flush(items);
  };
}
