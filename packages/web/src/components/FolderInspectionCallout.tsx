import type { RpcOutput } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { RpcFailure } from '../transport/rpc';
import { Callout } from './relay/Extras';
import { Text } from './relay/Layout';

const INSPECT_DELAY_MS = 300;

/** What `global.projects.browse` says of a repository. */
export type RepositoryInspection = NonNullable<RpcOutput<'global.projects.browse'>['inspection']>;

// `path` is the server's resolved absolute path (`~` expanded): `global.projects.add` accepts only absolute paths.
export type FolderInspection =
  | { readonly status: 'idle' }
  | { readonly status: 'checking' }
  | ({ readonly status: 'found' } & RepositoryInspection)
  | FolderProblem;

/** Why the folder cannot be added; `notRepository` when it simply holds no git repository. */
export interface FolderProblem {
  readonly status: 'error';
  readonly message: string;
  readonly notRepository: boolean;
}

function inspectionOf({ inspection, alreadyAdded }: RpcOutput<'global.projects.browse'>, asked: string): FolderInspection {
  if (inspection === undefined) return { status: 'error', message: `No git repository at ${asked}.`, notRepository: true };
  if (alreadyAdded === true) return { status: 'error', message: `${inspection.path} is already a project.`, notRepository: false };
  return { status: 'found', ...inspection };
}

const problemOf = (error: unknown): FolderProblem => ({ status: 'error', message: messageOf(error), notRepository: error instanceof RpcFailure && error.code === 'notFound' });

/** What `global.projects.browse` finds at `path`, asked 300 ms after the owner stops typing; idle while `active` is false. */
export function useFolderInspection(path: string, active: boolean): FolderInspection {
  const socket = useTransport();
  const [result, setResult] = useState<FolderInspection>({ status: 'idle' });
  const trimmed = path.trim();
  useEffect(() => {
    if (!active || trimmed === '') return setResult({ status: 'idle' });
    let current = true;
    setResult({ status: 'checking' });
    const timer = setTimeout(() => {
      socket.call('global.projects.browse', { op: 'inspect', path: trimmed }).then(
        (answer) => current && setResult(inspectionOf(answer, trimmed)),
        (error: unknown) => current && setResult(problemOf(error)),
      );
    }, INSPECT_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [socket, trimmed, active]);
  return result;
}

/** What inspecting a folder found: the repository, or why it is not one. Nothing while idle or checking. */
export function FolderInspectionCallout({ inspection }: { readonly inspection: FolderInspection }) {
  if (inspection.status === 'error') return <Text variant="small" className="text-destructive">{inspection.message}</Text>;
  if (inspection.status !== 'found') return null;
  return <Callout tone="neutral" icon="circle-check" title={`Found ${inspection.name}`} description={`Branch ${inspection.branch ?? 'unknown'}`} />;
}
