import { useEffect, useRef, useState } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';

const UNKNOWN = 'Remote worker';

/**
 * The names of the remote workers in `workerIds`, by id. The host's worker list is read only when an id is present that
 * the last read did not name; an id it still cannot name reads as a remote worker.
 */
export function useWorkerNames(workerIds: readonly (string | null | undefined)[]): ReadonlyMap<string, string> {
  const socket = useTransport();
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const known = useRef(names);
  const wanted = [...new Set(workerIds.filter((id): id is string => Boolean(id)))].sort();
  const key = wanted.join('\n');
  useEffect(() => {
    if (!key || key.split('\n').every((id) => known.current.has(id))) return;
    let live = true;
    socket.call('global.workers', { op: 'list' }).then(
      ({ workers }) => {
        if (!live) return;
        known.current = new Map(workers.map((worker) => [worker.id, worker.name]));
        setNames(known.current);
      },
      (error: unknown) => console.warn('Could not read the worker names', error),
    );
    return () => { live = false; };
  }, [socket, key]);
  return new Map(wanted.map((id) => [id, names.get(id) ?? UNKNOWN]));
}

/** The main Relay machine's name, from the `host` view; undefined until it arrives. */
export function useMachineName(): string | undefined {
  return useLastReady(useView({ name: 'host' }))?.machineName;
}
