import { createContext, useCallback, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { useStore } from './store';
import type { RelaySocket, ViewEntry, ViewName, ViewRef, ViewState, ViewValue } from './ws';

const TransportContext = createContext<RelaySocket | null>(null);

export function TransportProvider({ socket, children }: { readonly socket: RelaySocket; readonly children: ReactNode }) {
  return <TransportContext.Provider value={socket}>{children}</TransportContext.Provider>;
}

/** The app's one socket, for a screen that calls RPCs or follows a stream. */
export function useTransport(): RelaySocket {
  const socket = useContext(TransportContext);
  if (socket === null) throw new Error('useTransport needs a TransportProvider above it');
  return socket;
}

/** A view's entry typed by its name, as `ViewEntry` but with the view's own value. */
export type TypedViewEntry<N extends ViewName> = Exclude<ViewEntry, { status: 'ready' }> | { readonly status: 'ready'; readonly rev: number; readonly value: ViewValue<N> };

const LOADING: ViewEntry = { status: 'loading' };

/**
 * Reads one view while the component is mounted and re-renders only when that view changes. `ref` is compared by its
 * JSON, so an inline object literal does not resubscribe on every render; readers of one ref share its subscription,
 * and it is joined before paint, so a view another component already shows is never painted as loading.
 */
export function useView<R extends ViewRef>(ref: R): TypedViewEntry<R['name']> {
  const socket = useTransport();
  const key = JSON.stringify(ref);
  // The subscription is kept with the ref it was made for, so a changed ref reads as loading, never as the old view.
  const [sub, setSub] = useState<{ readonly key: string; readonly id: string } | null>(null);
  useLayoutEffect(() => {
    const id = socket.subscribeView(JSON.parse(key) as ViewRef);
    setSub({ key, id });
    return () => socket.unsubscribeView(id);
  }, [socket, key]);
  const subId = sub !== null && sub.key === key ? sub.id : null;
  const select = useCallback((views: ViewState) => (subId === null ? LOADING : (views[subId] ?? LOADING)), [subId]);
  return useStore(socket.views, select) as TypedViewEntry<R['name']>;
}

/** Remounting a reader cannot restart a failed view when another reader shares its subscription. */
export function useRetryView(ref: ViewRef): () => void {
  const socket = useTransport();
  return useCallback(() => {
    if (socket.connection.get() === 'waiting') {
      socket.wake();
      return;
    }
    const id = socket.subscribeView(ref);
    try {
      socket.retryView(id);
    } finally {
      socket.unsubscribeView(id);
    }
  }, [socket, ref]);
}

/**
 * A view's last value read: a dropped connection leaves a read view as it is, but one the server ended is `error`, then
 * `loading` once retried or resubscribed, and what the screen shows must not blank out meanwhile. Null until the view
 * has been read once.
 */
export function useLastReady<V>(entry: { readonly status: string; readonly value?: V }): V | null {
  const [last, setLast] = useState<V | null>(null);
  const now = entry.status === 'ready' ? (entry.value ?? null) : null;
  if (now !== null && now !== last) setLast(now);
  return now ?? last;
}
