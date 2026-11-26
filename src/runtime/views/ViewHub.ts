import type { ChangeEvent, StoreTable } from '../../shared/contracts/runtimeApi';
import { diff, type PatchOp } from '../../shared/patch';

/** What a view follows, and how it is made. */
export interface ViewDef<T = unknown> {
  /** Made from the functions that decide things today (no rule moves here). Undefined: nothing to show yet. */
  build(): Promise<T | undefined> | T | undefined;
  /** The store tables it is read from: made again when one of them changes. */
  tables?: 'all' | readonly StoreTable[];
  /** What else it is made from (the plan files, the agents, the AI tools…): made again when told one changed. */
  topics?: readonly string[];
  /** Made again at most this often, however fast changes come. 100 ms when not said. */
  everyMs?: number;
}

/** What a window is sent: the whole view when it starts watching, then only what changed, each with its version. */
export type ViewMessage = { type: 'view'; view: string; version: number; value: unknown } | { type: 'view'; view: string; version: number; patch: PatchOp[] };

interface Live {
  def: ViewDef;
  watchers: Set<(message: ViewMessage) => void>;
  value: unknown;
  version: number;
  /** The value is as the store is now (else it is made again before it is sent whole). */
  fresh: boolean;
  timer?: ReturnType<typeof setTimeout>;
  building?: Promise<void>;
  again: boolean;
  last: number;
}

/**
 * Screens that are always current (docs/plans/relay-app.md, A.6). Each view is made once, however many windows show
 * it, and only while one does: when what it is made from changes, it is made again (at most every `everyMs`), and each
 * window is sent only the places that differ. A window that starts watching is sent the whole of it.
 */
export class ViewHub {
  private readonly live = new Map<string, Live>();
  private disposed = false;

  constructor(
    defs: Record<string, ViewDef>,
    private readonly log: { warn(event: string, facts?: unknown): void } = { warn: () => undefined },
    private readonly now: () => number = Date.now,
  ) {
    for (const [name, def] of Object.entries(defs)) {
      this.live.set(name, { def, watchers: new Set(), value: undefined, version: 0, fresh: false, again: false, last: 0 });
    }
  }

  /** The views there are. */
  names(): string[] {
    return [...this.live.keys()];
  }

  /** Starts sending a view: the whole of it first, then its changes. Gives back what stops it. */
  watch(name: string, send: (message: ViewMessage) => void): () => void {
    const view = this.live.get(name);
    if (!view) {
      return () => undefined;
    }
    view.watchers.add(send);
    if (view.fresh && view.value !== undefined) {
      send({ type: 'view', view: name, version: view.version, value: view.value });
    } else {
      void this.build(name, view, send);
    }
    return () => {
      view.watchers.delete(send);
      if (!view.watchers.size) {
        // (nobody shows it: not kept up to date, and made again when next watched)
        clearTimeout(view.timer);
        view.timer = undefined;
        view.fresh = false;
      }
    };
  }

  /** A store change: each view read from that table is made again soon. */
  changed(event: Pick<ChangeEvent, 'table'>): void {
    for (const [name, view] of this.live) {
      const tables = view.def.tables;
      if (tables === 'all' || tables?.includes(event.table)) {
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
      view.watchers.clear();
    }
  }

  private soon(name: string, view: Live): void {
    if (!view.watchers.size) {
      view.fresh = false;
      return;
    }
    if (view.timer) {
      return;
    }
    const every = view.def.everyMs ?? 100;
    const wait = Math.max(0, view.last + every - this.now());
    view.timer = setTimeout(() => {
      view.timer = undefined;
      void this.build(name, view);
    }, wait);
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
      let next: unknown;
      try {
        next = await view.def.build();
      } catch (error) {
        this.log.warn('views.build_failed', { view: name, message: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (this.disposed || next === undefined) {
        return;
      }
      // (through JSON, as it crosses: what is compared is what the window has)
      next = JSON.parse(JSON.stringify(next));
      const before = view.value;
      const was = view.fresh;
      view.value = next;
      view.fresh = true;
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
