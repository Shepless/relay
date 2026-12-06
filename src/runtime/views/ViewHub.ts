import type { ChangeEvent, StoreTable } from '../../shared/contracts/runtimeApi';
import { diff, type PatchOp } from '../../shared/patch';

/** What a view follows, and how it is made. */
export interface ViewDef<T = unknown> {
  /**
   * Made from the functions that decide things today (no rule moves here). Undefined: nothing to show yet. A view of
   * one thing (`job:<runId>`) is given what follows its name's colon.
   */
  build(of?: string): Promise<T | undefined> | T | undefined;
  /** The store tables it is read from: made again when one of them changes. */
  tables?: 'all' | readonly StoreTable[];
  /** A change of one of its tables that it does not show (a word more of a reply's text): not made again for it. */
  unless?(event: Pick<ChangeEvent, 'table' | 'op' | 'kind' | 'settled'>): boolean;
  /** What else it is made from (the plan files, the agents, the AI tools…): made again when told one changed. */
  topics?: readonly string[];
  /** Made again at most this often, however fast changes come. 100 ms when not said. */
  everyMs?: number;
  /** Also made again this often while watched: for what changes outside Relay (a stash made in a terminal). */
  refreshMs?: number;
  /** How long to wait before retrying a failed or empty build while watched. 3000 ms when not said. */
  retryMs?: number;
}

/**
 * A view that takes longer than this to make is noted in the log, with how long (docs/plans/performance.md, item 7):
 * past what a person notices. At 20 ms nearly every build of the plan and the dashboard was a line, and the log kept
 * less than a day.
 */
export const SLOW_BUILD_MS = 250;
/**
 * After any view is made, no view is made again on a change sooner than this many times what making it took: the
 * engine does one thing at a time, and a view that takes seconds, made again the moment it ends, leaves it answering
 * nothing else (wan-editor, 2026-11-30: 2,082 of a run's 2,700 s). One budget for all of them: at most a quarter of the
 * engine's time goes to making views, however many are watched and changing (M19/i1).
 */
export const REST = 3;
/** One line per view at most this often, with how many slow builds there were since the last and the worst of them. */
const SLOW_NOTE_MS = 60_000;

/** What a window is sent: the whole view when it starts watching, then only what changed, each with its version. */
export type ViewMessage = { type: 'view'; view: string; version: number; value: unknown } | { type: 'view'; view: string; version: number; patch: PatchOp[] };

interface Live {
  def: ViewDef;
  /** What follows the colon in a view of one thing. */
  of?: string;
  refresh?: ReturnType<typeof setInterval>;
  watchers: Set<(message: ViewMessage) => void>;
  /** Of its watchers, those that are a window's: not kept up to date while no window is shown (`setShown`). */
  windows: Set<(message: ViewMessage) => void>;
  /**
   * Something it is made from changed while only hidden windows watched it: not made then, and made once when a
   * window is shown again. Each window still holds the value as last sent, so it is sent only what changed.
   */
  behind: boolean;
  value: unknown;
  version: number;
  /** The value is as the store is now (else it is made again before it is sent whole). */
  fresh: boolean;
  timer?: ReturnType<typeof setTimeout>;
  building?: Promise<void>;
  again: boolean;
  /** Counts the times it went unwatched or changed while unwatched: a build that began before is not fresh after. */
  gen: number;
  /** A first build that failed, or had nothing yet, is tried again while watched. */
  retry?: ReturnType<typeof setTimeout>;
  last: number;
  /** Slow builds not yet in the log: how many, the worst, and when the last line was written. */
  slow?: { count: number; worstMs: number; notedAt: number };
}

/**
 * Screens that are always current (docs/plans/relay-app.md, A.6). Each view is made once, however many windows show
 * it, and only while one does: when what it is made from changes, it is made again (at most every `everyMs`), and each
 * window is sent only the places that differ. A window that starts watching is sent the whole of it.
 */
export class ViewHub {
  private readonly live = new Map<string, Live>();
  /** Kinds of view of one thing, by the part of the name before its colon. */
  private readonly kinds = new Map<string, ViewDef>();
  private disposed = false;
  /** Whether a window is shown (not hidden, not in the Dock), as the main process says: until it says, one is. */
  private shown = true;
  /** No view is made on a change before this (`REST`): one budget of the engine's time, shared by all of them. */
  private free = 0;

  constructor(
    defs: Record<string, ViewDef>,
    private readonly log: { warn(event: string, facts?: unknown): void; info?(event: string, facts?: unknown): void } = { warn: () => undefined },
    private readonly now: () => number = Date.now,
  ) {
    for (const [name, def] of Object.entries(defs)) {
      if (name.endsWith(':')) {
        this.kinds.set(name.slice(0, -1), def);
      } else {
        this.live.set(name, { def, watchers: new Set(), windows: new Set(), behind: false, value: undefined, version: 0, fresh: false, again: false, last: 0, gen: 0 });
      }
    }
  }

  /** A view of one thing (`job:<runId>`), made from the kind's definition (`job`) when first watched. */
  private ofOne(name: string): Live | undefined {
    const colon = name.indexOf(':');
    const kind = colon > 0 ? this.kinds.get(name.slice(0, colon)) : undefined;
    if (!kind) {
      return undefined;
    }
    const view: Live = { def: kind, of: name.slice(colon + 1), watchers: new Set(), windows: new Set(), behind: false, value: undefined, version: 0, fresh: false, again: false, last: 0, gen: 0 };
    this.live.set(name, view);
    return view;
  }

  /** A view's value as last made (undefined until made, or when nobody watches it). */
  current(name: string): unknown {
    const view = this.live.get(name);
    return view?.fresh && !view.behind ? view.value : undefined;
  }

  /** The views there are. */
  names(): string[] {
    return [...this.live.keys()];
  }

  /**
   * Starts sending a view: the whole of it first, then its changes. Gives back what stops it. A window's watch
   * (`window`) is kept up to date only while a window is shown; the engine's own (the Dock's count) always is.
   */
  watch(name: string, send: (message: ViewMessage) => void, options?: { window?: boolean }): () => void {
    const view = this.live.get(name) ?? this.ofOne(name);
    if (!view) {
      return () => undefined;
    }
    view.watchers.add(send);
    if (options?.window) {
      view.windows.add(send);
    }
    if (view.def.refreshMs && !view.refresh) {
      view.refresh = setInterval(() => this.soon(name, view), view.def.refreshMs);
    }
    if (view.fresh && !view.behind && view.value !== undefined) {
      send({ type: 'view', view: name, version: view.version, value: view.value });
    } else {
      void this.build(name, view, send);
    }
    return () => {
      view.watchers.delete(send);
      view.windows.delete(send);
      if (!view.watchers.size) {
        // (nobody shows it: not kept up to date, and made again when next watched; a view of one thing is let go)
        clearTimeout(view.timer);
        clearInterval(view.refresh);
        clearTimeout(view.retry);
        view.timer = undefined;
        view.refresh = undefined;
        view.retry = undefined;
        view.fresh = false;
        view.behind = false;
        view.gen += 1;
        if (view.of !== undefined) {
          this.live.delete(name);
        }
      }
    };
  }

  /**
   * Whether a window is shown, as the main process says (closing the window only hides it). While none is, a view
   * watched only by windows is not made again: what changes is noted (`behind`), and it is made once, and sent as
   * what changed, when a window is shown again. A hidden window shows nothing, and tells nobody anything: the Dock's
   * count and the notices come from the engine's own watches (src/app/engine/needsWatch.ts), which go on.
   */
  setShown(shown: boolean): void {
    if (shown === this.shown) {
      return;
    }
    this.shown = shown;
    if (shown) {
      for (const [name, view] of this.live) {
        if (view.behind) {
          this.soon(name, view);
        }
      }
    }
  }

  /** Whether a view is kept up to date now: watched by the engine itself, or by a window while one is shown. */
  private kept(view: Live): boolean {
    return this.shown || view.watchers.size > view.windows.size;
  }

  /** A store change: each view read from that table is made again soon. */
  changed(event: Pick<ChangeEvent, 'table'> & Partial<Pick<ChangeEvent, 'op' | 'kind' | 'settled'>>): void {
    for (const [name, view] of this.live) {
      const tables = view.def.tables;
      if ((tables === 'all' || tables?.includes(event.table)) && !view.def.unless?.({ op: 'update', ...event })) {
        this.soon(name, view);
      }
    }
  }

  /** Something else changed (the plan files, the agents…): each view made from it is made again soon. */
  told(topic: string): void {
    for (const [name, view] of this.live) {
      if (view.def.topics?.includes(topic)) {
        this.soon(name, view);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const view of this.live.values()) {
      clearTimeout(view.timer);
      clearTimeout(view.retry);
      clearInterval(view.refresh);
      view.watchers.clear();
    }
  }

  private soon(name: string, view: Live): void {
    if (!view.watchers.size) {
      view.fresh = false;
      view.gen += 1;
      return;
    }
    if (!this.kept(view)) {
      view.behind = true;
      return;
    }
    if (view.timer) {
      return;
    }
    const every = view.def.everyMs ?? 100;
    const wait = Math.max(0, view.last + every - this.now(), this.free - this.now());
    view.timer = setTimeout(() => {
      view.timer = undefined;
      // (hidden while it waited: made when a window is shown again)
      if (!this.kept(view)) {
        view.behind = view.watchers.size > 0;
        return;
      }
      // (another view was made while it waited and spent the budget: it waits on, its change still to be made)
      if (this.now() < this.free) {
        this.soon(name, view);
        return;
      }
      void this.build(name, view);
    }, wait);
  }

  /** Notes a build that was slow: the first at once, then a line a minute while they keep being slow. */
  private timed(name: string, view: Live, ms: number): void {
    if (ms <= SLOW_BUILD_MS) {
      return;
    }
    const slow = (view.slow ??= { count: 0, worstMs: 0, notedAt: -Infinity });
    slow.count += 1;
    slow.worstMs = Math.max(slow.worstMs, ms);
    if (this.now() - slow.notedAt >= SLOW_NOTE_MS) {
      this.log.info?.('views.slow_build', { view: name, ms, builds: slow.count, worstMs: slow.worstMs });
      view.slow = { count: 0, worstMs: 0, notedAt: this.now() };
    }
  }

  /**
   * A view that could not be made (or had nothing yet) and is still to be shown: what it last was is no longer current
   * (`current` gives nothing for it), and it is tried again in a few seconds, for as long as it is watched.
   */
  private tryAgain(name: string, view: Live): void {
    view.fresh = false;
    if (!view.watchers.size || view.retry) {
      return;
    }
    view.retry = setTimeout(() => {
      view.retry = undefined;
      this.soon(name, view);
    }, view.def.retryMs ?? 3000);
  }

  /** Makes the view again and sends what changed; `first` (a new watcher) is sent the whole. One build at a time. */
  private async build(name: string, view: Live, first?: (message: ViewMessage) => void): Promise<void> {
    if (view.building) {
      view.again = true;
      await view.building;
      if (first && view.watchers.has(first)) {
        if (view.value !== undefined) {
          first({ type: 'view', view: name, version: view.version, value: view.value });
        } else {
          await this.build(name, view, first);
        }
      }
      return;
    }
    view.building = (async () => {
      view.last = this.now();
      const gen = view.gen;
      // (made from the store as it is now: anything that changes from here while hidden marks it behind again)
      view.behind = false;
      let next: unknown;
      try {
        next = await view.def.build(view.of);
        const ended = this.now();
        this.free = Math.max(this.free, ended + REST * (ended - view.last));
        this.timed(name, view, ended - view.last);
      } catch (error) {
        this.log.warn('views.build_failed', { view: name, message: error instanceof Error ? error.message : String(error) });
        this.tryAgain(name, view);
        return;
      }
      if (this.disposed) {
        return;
      }
      if (next === undefined) {
        this.tryAgain(name, view);
        return;
      }
      // (compared as made, not copied: `diff` takes an absent field and an undefined one alike, as JSON does when it
      // crosses; no view's value holds a date or another value JSON would change)
      const before = view.value;
      // (behind while hidden is still fresh: each window holds what it was last sent, so it is sent only what changed)
      const was = view.fresh;
      view.value = next;
      // (fresh only if nobody stopped watching, and nothing changed unwatched, while it was being made: else what it
      // was made from may be older than now, and it is made again when next watched)
      view.fresh = view.watchers.size > 0 && view.gen === gen;
      if (before === undefined || !was) {
        view.version += 1;
        for (const send of view.watchers) {
          if (send !== first) {
            send({ type: 'view', view: name, version: view.version, value: next });
          }
        }
        return;
      }
      const patch = diff(before, next);
      if (patch.length) {
        view.version += 1;
        for (const send of view.watchers) {
          if (send !== first) {
            send({ type: 'view', view: name, version: view.version, patch });
          }
        }
      }
    })();
    try {
      await view.building;
    } finally {
      view.building = undefined;
    }
    if (first && view.watchers.has(first) && view.value !== undefined) {
      first({ type: 'view', view: name, version: view.version, value: view.value });
    }
    if (view.again) {
      view.again = false;
      this.soon(name, view);
    }
  }
}
