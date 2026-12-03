import { useEffect, useState } from 'react';
import type { Bridge } from './bridge';

/**
 * A view the host keeps current (docs/plans/relay-app.md, A.6): made once in the engine for every window, and sent
 * only where it changed. Undefined until it first arrives. Parts that did not change stay the same objects, so a
 * screen built from it redraws only what changed. `useQuery` stays for one-off reads.
 */
export function useView<T>(bridge: Bridge, view: string): T | undefined {
  const [value, setValue] = useState<T | undefined>(() => bridge.peekView?.(view) as T | undefined);
  useEffect(() => {
    setValue(bridge.peekView?.(view) as T | undefined);
    return bridge.watchView(view, (next) => setValue(next as T));
  }, [bridge, view]);
  return value;
}

/**
 * Says to the engine that a place that shows the AI tools' models is open (`when`): Subscriptions, the Agents page, a
 * chat's picker. It reads them then if its last reading is over fifteen minutes old (src/app/engine/readings.ts).
 * Never from what the project page always shows: each reading starts every AI tool.
 */
export function useWantModels(bridge: Bridge, when = true): void {
  useEffect(() => {
    if (when) {
      bridge.wantModels?.();
    }
  }, [bridge, when]);
}
