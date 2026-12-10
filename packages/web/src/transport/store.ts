import { useCallback, useSyncExternalStore } from 'react';

/**
 * A small immutable store: `update` replaces the state, and each reader selects only the part it shows, so a
 * component re-renders when its selection changes and never for the rest.
 */
export class Store<T> {
  private readonly listeners = new Set<() => void>();

  constructor(private state: T) {}

  get = (): T => this.state;

  update(change: (state: T) => T): void {
    const next = change(this.state);
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
}

/** The selected part of a store; `select` must return the same reference while that part is unchanged. */
export function useStore<T, S>(store: Store<T>, select: (state: T) => S): S {
  const snapshot = useCallback(() => select(store.get()), [store, select]);
  return useSyncExternalStore(store.subscribe, snapshot, snapshot);
}
