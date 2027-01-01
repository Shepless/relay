import type { RenderedSurface } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import type { RepositoryInspection } from './FolderInspectionCallout';

export type CloneState =
  | { readonly status: 'idle' }
  | { readonly status: 'cloning' }
  | { readonly status: 'failed'; readonly surface: RenderedSurface }
  | { readonly status: 'cloned'; readonly inspection: RepositoryInspection };

interface CloneRequest {
  readonly url: string;
  readonly folder: string;
  readonly branch?: string;
}

/**
 * A clone made for review before it is a project. It is deleted again when the owner backs out, closes the dialog or
 * leaves while it is still running.
 */
export function useStagedClone() {
  const socket = useTransport();
  const [state, setState] = useState<CloneState>({ status: 'idle' });
  const run = useRef(0);
  const staged = useRef<string | null>(null);
  const remove = useCallback((path: string) => {
    socket.call('global.projects.browse', { op: 'discardClone', path }).catch((error: unknown) => console.warn('Could not discard the clone', error));
  }, [socket]);
  /** Forgets the running clone, if any, and deletes the finished one. */
  const abandon = useCallback(() => {
    run.current += 1;
    if (staged.current !== null) remove(staged.current);
    staged.current = null;
  }, [remove]);
  useEffect(() => abandon, [abandon]);
  const discard = () => {
    abandon();
    setState({ status: 'idle' });
  };
  const clone = (request: CloneRequest, onCloned: () => void) => {
    abandon();
    const mine = run.current;
    setState({ status: 'cloning' });
    socket.call('global.projects.browse', { op: 'clone', ...request }).then(
      ({ inspection }) => {
        if (run.current !== mine) return void (inspection !== undefined && remove(inspection.path));
        if (inspection === undefined) return setState({ status: 'failed', surface: describeSurface('Relay could not inspect the cloned repository') });
        staged.current = inspection.path;
        setState({ status: 'cloned', inspection });
        onCloned();
      },
      (error: unknown) => run.current === mine && setState({ status: 'failed', surface: describeSurface(error) }),
    );
  };
  /** Stops tracking the clone while it is being added; the returned function takes it back if that fails. */
  const release = () => {
    const path = staged.current;
    staged.current = null;
    return () => void (staged.current = path);
  };
  return { state, clone, discard, release };
}
