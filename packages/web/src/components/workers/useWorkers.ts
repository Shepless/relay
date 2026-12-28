import { useCallback, useEffect, useState } from 'react';
import { messageOf } from '../../transport/error';
import { useTransport } from '../../transport/react';
import type { Change, State } from './model';

/** How long after one reading the next is asked for, while the panel is shown: load and status change on their own. */
const POLL_MS = 5000;
/** The same while an SSH setup runs, so its steps keep up. */
const SETUP_POLL_MS = 1000;

/** The workers as the server has them, re-read while shown; a change's answer replaces them at once. */
export function useWorkers() {
  const socket = useTransport();
  const [state, setState] = useState<State | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const refresh = useCallback(
    () => socket.call('global.workers', { op: 'list' }).then(
      (next) => { setState(next); setLoadError(null); },
      (error: unknown) => setLoadError(messageOf(error)),
    ),
    [socket],
  );
  const settingUp = state?.setups.some((setup) => setup.status === 'running') === true;
  useEffect(() => void refresh(), [refresh]);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = (): void => {
      timer = setTimeout(() => void refresh().finally(() => { if (live) wait(); }), settingUp ? SETUP_POLL_MS : POLL_MS);
    };
    wait();
    return () => { live = false; clearTimeout(timer); };
  }, [refresh, settingUp]);
  const change = useCallback(
    (input: Change) => {
      setFailure(null);
      void socket.call('global.workers', input).then(setState, (error: unknown) => setFailure(`Not saved: ${messageOf(error)}`));
    },
    [socket],
  );
  return { state, loadError, failure, change, refresh, show: setState };
}
