import type { CheckTrial } from '@relay-v3/contract';
import { useRef, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import type { RepositoryInspection } from './FolderInspectionCallout';

/** The one try of a repository's suggested checks: not asked for, still running, answered, or not answered at all. */
export type CheckTrialState =
  | { readonly status: 'idle' | 'running' }
  | { readonly status: 'unavailable'; readonly message: string }
  | { readonly status: 'done'; readonly trials: readonly CheckTrial[] };

export interface CheckTrialRun {
  readonly state: CheckTrialState;
  /** Has the host run the listed checks, and no others, in the repository's own folder; only ever called because the owner asked. */
  readonly run: () => void;
  /** Stops waiting for a running try; its answer is dropped. */
  readonly skip: () => void;
}

/**
 * The try of the checks `found` suggests. It lasts as long as the wizard, so leaving the review and coming back neither
 * loses nor repeats it, and it counts only for the repository and check list it was asked for.
 */
export function useCheckTrial(found: RepositoryInspection | null): CheckTrialRun {
  const socket = useTransport();
  const [held, setHeld] = useState<{ readonly key: string; readonly state: CheckTrialState } | null>(null);
  const latest = useRef(0);
  const key = found === null ? null : JSON.stringify([found.path, found.detectedChecks]);
  const run = () => {
    if (found === null || key === null) return;
    const mine = (latest.current += 1);
    const answer = (state: CheckTrialState) => latest.current === mine && setHeld({ key, state });
    setHeld({ key, state: { status: 'running' } });
    socket.call('global.projects.browse', { op: 'trial', path: found.path, checks: found.detectedChecks }).then(
      ({ trials }) => answer(trials === undefined ? { status: 'unavailable', message: 'Relay could not try these checks' } : { status: 'done', trials }),
      (error: unknown) => answer({ status: 'unavailable', message: messageOf(error) }),
    );
  };
  const skip = () => {
    latest.current += 1;
    setHeld(null);
  };
  return { state: held !== null && held.key === key ? held.state : { status: 'idle' }, run, skip };
}
