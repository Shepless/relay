import { type RenderedSurface, renderSurface, type RpcOutput } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { describeSurface, rawTextOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { RpcFailure } from '../transport/rpc';
import { OwnerSurface } from './relay/OwnerSurface';
import { Callout } from './relay/Extras';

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
  readonly surface: RenderedSurface;
  readonly notRepository: boolean;
  readonly alreadyAdded?: boolean;
}

function inspectionOf({ inspection, alreadyAdded }: RpcOutput<'global.projects.browse'>, asked: string): FolderInspection {
  if (inspection === undefined) return { status: 'error', surface: renderSurface({ code: 'problem.git_cannot_open', detail: asked }), notRepository: true };
  if (alreadyAdded === true) return { status: 'error', alreadyAdded: true, surface: renderSurface({ code: 'problem.folder_already_added', detail: inspection.path }), notRepository: false };
  return { status: 'found', ...inspection };
}

function problemOf(error: unknown): FolderProblem {
  const notRepository = error instanceof RpcFailure && error.code === 'notFound';
  const surface = notRepository ? renderSurface({ code: 'problem.git_cannot_open', detail: error.problem?.detail ?? rawTextOf(error) }) : describeSurface(error);
  return { status: 'error', surface, notRepository };
}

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
  if (inspection.status === 'error') {
    const prefix = inspection.alreadyAdded ? '' : 'Couldn’t use this folder';
    return <OwnerSurface variant="inline" prefix={prefix} surface={inspection.surface} />;
  }
  if (inspection.status !== 'found') return null;
  return <Callout tone="neutral" icon="circle-check" title={`Found ${inspection.name}`} description={`Branch ${inspection.branch ?? 'unknown'}`} />;
}
