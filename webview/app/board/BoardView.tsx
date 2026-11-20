import type { Bridge } from '../bridge';
import { useQuery } from '../query';

/** Loads a query and loads it again whenever anything in the store changes (at most once per frame, or per `everyMs`). See useQuery. */
export function useLive<T>(bridge: Bridge, load: () => Promise<T | undefined>, everyMs = 0): T | undefined {
  return useQuery(bridge, load, { tables: 'all', everyMs }).value;
}
