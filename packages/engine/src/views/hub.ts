// The engine's Typed Views: each subscribed view's value is kept once, updated from `project.db`'s post-commit change
// bus by the entities a commit touched, and pushed as a `view.patch` only when it changed. An update rebuilds only
// what changed and shares every untouched part with the value before it: nothing is deep-copied.
import type { ViewPatch, ViewSub } from '@relay-v3/contract';

type ViewValue = ViewPatch['view'];
type ViewName = ViewValue['name'];
type ValueOf<N extends ViewName> = Extract<ViewValue, { name: N }>['value'];
type ViewRef = ViewSub['view'];
/** Which view of this engine's project: its name and every parameter (a `slice` view's `sliceId`). */
type Target<N extends ViewName> = Omit<Extract<ViewRef, { name: N }>, 'projectId'>;

/**
 * One key per view target: its name and parameters in a fixed order. An engine serves one project, so `projectId`
 * is not part of it.
 */
const keyOf = (ref: Target<ViewName>): string => JSON.stringify(
  Object.entries(ref).filter(([key]) => key !== 'projectId').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);

/** The entity ids a batch of commits touched, by table. */
export type Changes = ReadonlyMap<string, ReadonlySet<string | number>>;

/** How one view is read and kept up to date. */
export interface ViewSource<V> {
  /** The tables whose committed changes can alter the view; changes to any other table are never looked at. */
  readonly tables: ReadonlySet<string>;
  /** The whole value, read when the view gains its first subscriber. */
  load(): V;
  /** The value after `changes`, sharing every part they did not touch; `current` itself when nothing it shows changed. */
  update(current: V, changes: Changes): V;
}

/** The views this engine serves: each makes the source of one view target, given that target. */
type ViewFollower = { onSubscribe(): void; close(): void };
type PushSource<V> = { follow(publish: (value: V) => void): ViewFollower };
export type ViewSources = { readonly [N in ViewName]?: (target: Target<N>) =>
  N extends 'source' ? PushSource<ValueOf<N>> : ViewSource<ValueOf<N>> };

/** Where the hub hears of committed changes: `SqlConnection`'s post-commit bus. */
interface ChangeBus {
  onChange(listener: (change: { readonly table: string; readonly entityId: string | number }) => void): () => void;
}

/** One view target in use: its source, its value at `rev`, the changes not yet applied, and who is subscribed. */
interface LiveView {
  readonly key: string;
  readonly name: ViewName;
  readonly source: ViewSource<unknown> | PushSource<unknown>;
  follower?: ViewFollower;
  value: unknown;
  rev: number;
  readonly dirty: Map<string, Set<string | number>>;
  readonly subs: Set<string>;
}

export class ViewHub {
  /** Each view target in use, by `keyOf`. */
  private readonly live = new Map<string, LiveView>();
  /** Each subscription's view target key. */
  private readonly subs = new Map<string, string>();
  private readonly stop: () => void;
  private scheduled = false;

  constructor(
    bus: ChangeBus,
    private readonly sources: ViewSources,
    private readonly send: (patch: ViewPatch) => void,
  ) {
    this.stop = bus.onChange(({ table, entityId }) => this.noteChange(table, entityId));
  }

  /** Whether this engine serves the view `ref` names. */
  serves(ref: ViewRef): boolean {
    return this.sources[ref.name] !== undefined;
  }

  /** Subscribes `subId` to the view `ref` names and sends it the view's value now. Throws for a view not served here. */
  subscribe(subId: string, ref: ViewRef): void {
    this.unsubscribe(subId);
    this.flush(); // subscribers already watching see pending changes first, at their own rev
    const view = this.view(ref);
    view.subs.add(subId);
    this.subs.set(subId, view.key);
    if (view.rev) this.sendTo(subId, view);
    view.follower?.onSubscribe();
  }

  unsubscribe(subId: string): void {
    const key = this.subs.get(subId);
    if (key === undefined) return;
    this.subs.delete(subId);
    const view = this.live.get(key);
    view?.subs.delete(subId);
    if (view?.subs.size === 0) {
      view.follower?.close();
      this.live.delete(key);
    }
  }

  /** The view target's current value, kept current while it has subscribers, else read once. */
  value<N extends Exclude<ViewName, 'source'>>(ref: Target<N> & { readonly name: N }): ValueOf<N> {
    const view = this.live.get(keyOf(ref));
    if (view) {
      this.flush();
      return view.value as ValueOf<N>;
    }
    const source = this.source(ref);
    if (!('load' in source)) throw new Error('This view requires a subscription');
    return source.load() as ValueOf<N>;
  }

  /** Applies every pending change now and pushes each view that changed. */
  flush(): void {
    for (const view of this.live.values()) {
      const before = view.rev;
      this.apply(view);
      if (view.rev !== before) for (const subId of view.subs) this.sendTo(subId, view);
    }
  }

  /** Marks `entityId` of `table` changed for a change that is not a `project.db` commit (the host's workflows arriving). */
  notify(table: string, entityId: string | number): void {
    this.noteChange(table, entityId);
  }

  close(): void {
    this.stop();
    for (const view of this.live.values()) view.follower?.close();
    this.live.clear();
    this.subs.clear();
  }

  private noteChange(table: string, entityId: string | number): void {
    let any = false;
    for (const view of this.live.values()) {
      if (!('tables' in view.source) || !view.source.tables.has(table)) continue;
      const ids = view.dirty.get(table) ?? new Set();
      view.dirty.set(table, ids.add(entityId));
      any = true;
    }
    if (any) this.schedule();
  }

  /** One flush per turn of the event loop, however many commits arrived in it. */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  private apply(view: LiveView): void {
    if (view.dirty.size === 0 || !('update' in view.source)) return;
    const next = view.source.update(view.value, view.dirty);
    view.dirty.clear();
    if (next === view.value) return;
    view.value = next;
    view.rev += 1;
  }

  private view(ref: ViewRef): LiveView {
    const key = keyOf(ref);
    const existing = this.live.get(key);
    if (existing) return existing;
    const source = this.source(ref);
    const view: LiveView = { key, name: ref.name, source, value: undefined, rev: 0, dirty: new Map(), subs: new Set() };
    if ('follow' in source) {
      view.follower = source.follow(value => {
        view.value = value;
        view.rev++;
        for (const id of view.subs) this.sendTo(id, view);
      });
    } else {
      view.value = source.load();
      view.rev = 1;
    }
    this.live.set(key, view);
    return view;
  }

  private source(ref: Target<ViewName>): LiveView['source'] {
    const make = this.sources[ref.name] as ((target: Target<ViewName>) => LiveView['source']) | undefined;
    if (!make) throw new Error(`This engine does not serve the ${ref.name} view`);
    return make(ref);
  }

  private sendTo(subId: string, view: LiveView): void {
    this.send({ type: 'view.patch', subId, rev: view.rev, view: { name: view.name, value: view.value } as ViewValue });
  }
}
