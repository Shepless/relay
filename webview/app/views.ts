import { useEffect, useState } from 'react';
import type { Bridge } from './bridge';

/**
 * A view the host keeps current (docs/plans/relay-app.md, A.6): made once in the engine for every window, and sent
 * only where it changed. Undefined until it first arrives. Parts that did not change stay the same objects, so a
 * screen built from it redraws only what changed. `useQuery` stays for one-off reads.
 */
export function useView<T>(bridge: Bridge, view: string): T | undefined {
  const [value, setValue] = useState<T | undefined>();
  useEffect(() => {
    setValue(undefined);
    return bridge.watchView(view, (next) => setValue(next as T));
  }, [bridge, view]);
  return value;
}
