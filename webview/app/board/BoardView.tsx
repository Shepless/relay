import { useCallback, useEffect, useState } from 'react';
import type { Bridge } from '../bridge';

/** Loads a query and loads it again whenever anything in the store changes (at most once per frame). */
export function useLive<T>(bridge: Bridge, load: () => Promise<T | undefined>, everyMs = 0): T | undefined {
  const [value, setValue] = useState<T | undefined>();
  const reload = useCallback(async () => {
    const next = await load();
    if (next !== undefined) {
      setValue(next);
    }
  }, [bridge]);
  useEffect(() => {
    void reload();
    let frame = 0;
    let waiting = 0;
    const ask = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        void reload();
      });
    };
    const off = bridge.onChanges(() => {
      // A wide query (the whole Dashboard) is asked a few times a second at most, however fast replies stream
      if (!everyMs) {
        ask();
      } else {
        waiting ||= window.setTimeout(() => {
          waiting = 0;
          ask();
        }, everyMs);
      }
    });
    // (nothing asked after the screen is gone)
    return () => {
      off();
      cancelAnimationFrame(frame);
      window.clearTimeout(waiting);
    };
  }, [bridge, reload, everyMs]);
  return value;
}
