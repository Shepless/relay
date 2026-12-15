import type { ProjectCheck } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Callout } from './relay/Extras';
import { Text } from './relay/Layout';

const INSPECT_DELAY_MS = 300;
/** Checks named in the summary before the rest fold into "+k more", so a monorepo never floods the callout. */
const SHOWN_CHECKS = 3;

// `path` is the server's resolved absolute path (`~` expanded): `global.projects.add` accepts only absolute paths.
export type FolderInspection =
  | { readonly status: 'idle' }
  | { readonly status: 'checking' }
  | { readonly status: 'found'; readonly path: string; readonly name: string; readonly branch: string | null; readonly checks: readonly ProjectCheck[] }
  | { readonly status: 'error'; readonly message: string };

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
        ({ inspection }) => {
          if (!current) return;
          setResult(inspection === undefined ? { status: 'error', message: `No git repository at ${trimmed}.` } : { status: 'found', path: inspection.path, name: inspection.name, branch: inspection.branch, checks: inspection.detectedChecks });
        },
        (error: unknown) => current && setResult({ status: 'error', message: messageOf(error) }),
      );
    }, INSPECT_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [socket, trimmed, active]);
  return result;
}

/** `command` for the repository root, `folder: command` for a subfolder, which may hold spaces. */
const labelOf = (check: ProjectCheck): string => (check.cwd === '.' ? check.command : `${check.cwd}: ${check.command}`);

/** The detected checks as one phrase: none, the single check, or a count with the first few named. */
function formatDetectedChecks(checks: readonly ProjectCheck[]): string {
  const [only] = checks;
  if (only === undefined) return 'no checks detected';
  if (checks.length === 1) return `check ${labelOf(only)}`;
  const more = checks.length - SHOWN_CHECKS;
  const named = checks.slice(0, SHOWN_CHECKS).map(labelOf).join(', ');
  return `${checks.length} checks detected (${named}${more > 0 ? `, +${more} more` : ''})`;
}

/** What inspecting a folder found: the repository and its checks, or why it is not one. Nothing while idle or checking. */
export function FolderInspectionCallout({ inspection }: { readonly inspection: FolderInspection }) {
  if (inspection.status === 'error') return <Text variant="small" className="text-destructive">{inspection.message}</Text>;
  if (inspection.status !== 'found') return null;
  return <Callout tone="neutral" icon="circle-check" title={`Found ${inspection.name}`} description={`Branch ${inspection.branch ?? 'unknown'} · ${formatDetectedChecks(inspection.checks)}`} />;
}
