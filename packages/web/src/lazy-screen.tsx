import { createElement, lazy, useState, type ComponentType, type FunctionComponent } from 'react';

/** A screen in its own chunk, which can be fetched ahead of its first mount. */
export type LazyScreen<P extends object> = FunctionComponent<P> & { readonly preload: () => Promise<void> };

/** The loaders of the chunks being fetched that no mounted screen is waiting for. */
const preloading = new Set<() => unknown>();
/** The errors of chunk fetches that failed while no mounted screen was waiting for them. */
const preloadFailures = new WeakSet<object>();

/** Whether a chunk that no mounted screen is waiting for is being fetched, so a failed import may be its. */
export const isPreloading = (): boolean => preloading.size > 0;

/** Whether `error` failed only a preload. Answers yes once: a module that throws gives every import the same error. */
export const takePreloadFailure = (error: unknown): boolean => preloadFailures.delete(error as object);

/**
 * Like `React.lazy`, but a screen whose chunk has already arrived renders directly. `lazy` suspends on its first mount
 * even then, and React holds a shown fallback for up to 300 ms.
 */
export function lazyScreen<P extends object>(load: () => Promise<ComponentType<P>>): LazyScreen<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  // A failed fetch is forgotten, so a failed preload does not decide what a later mount gets.
  const fetchScreen = () =>
    (pending ??= load().then(
      (component) => {
        preloading.delete(load);
        return (loaded = component);
      },
      (error: unknown) => {
        pending = null;
        if (preloading.delete(load) && error instanceof Error) preloadFailures.add(error);
        throw error;
      },
    ));
  const Suspending = lazy(() => {
    preloading.delete(load); // A mounted screen now waits for this chunk, even if a preload began the fetch.
    return fetchScreen().then((component) => ({ default: component }));
  }) as unknown as ComponentType<P>;
  function Screen(props: P) {
    // Pinned per mount: swapping the element type when the chunk arrives would remount the whole screen.
    const [Component] = useState(() => loaded ?? Suspending);
    return createElement(Component, props);
  }
  const preload = () => {
    if (pending === null) preloading.add(load);
    return fetchScreen().then(() => undefined);
  };
  return Object.assign(Screen, { preload });
}

/** Where `requestIdleCallback` is missing (Safari), long enough after mount for the first paint to be done. */
const IDLE_FALLBACK_MS = 200;

function whenIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const idle = window.requestIdleCallback(run);
    return () => window.cancelIdleCallback(idle);
  }
  const timer = window.setTimeout(run, IDLE_FALLBACK_MS);
  return () => window.clearTimeout(timer);
}

/** Preloads `screens` in order, one per idle period so they never crowd out the page's own work. Returns the cancel. */
export function preloadWhenIdle(screens: readonly { readonly preload: () => Promise<void> }[]): () => void {
  let cancelled = false;
  let cancelIdle: (() => void) | undefined;
  const schedule = (index: number) => {
    const screen = screens[index];
    if (screen === undefined || cancelled) return;
    cancelIdle = whenIdle(() => {
      screen
        .preload()
        .catch((error: unknown) => console.error('relay: could not preload a screen', error))
        .finally(() => schedule(index + 1));
    });
  };
  schedule(0);
  return () => {
    cancelled = true;
    cancelIdle?.();
  };
}
