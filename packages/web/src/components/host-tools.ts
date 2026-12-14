import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';

type Capabilities = NonNullable<ViewValue<'host'>['capabilities']>;

/** What the host view says about `gh` and Docker; an older server that says nothing leaves both unflagged. */
export function useHostTools(): Partial<Capabilities> {
  return useLastReady(useView({ name: 'host' }))?.capabilities ?? {};
}

/** The owner's next step for `gh`, or null when it is ready or unknown. */
export function ghHint(gh: Capabilities['gh'] | undefined): string | null {
  if (gh === undefined || gh.state === 'ready') return null;
  return gh.state === 'missing'
    ? 'Install GitHub CLI (gh) and run gh auth login on this machine, then reopen this page.'
    : 'Run gh auth login on this machine to use pull requests.';
}

/** Why Docker cannot be used and what to do instead, or null when it is ready or unknown. `fallback` names what works without it. */
export function dockerHint(docker: Capabilities['docker'] | undefined, fallback: string): string | null {
  if (docker === undefined || docker.state === 'ready') return null;
  const why = docker.state === 'missing' ? 'Docker isn’t installed on this machine — install Docker Desktop or OrbStack' : 'Docker isn’t running — start Docker Desktop or OrbStack';
  return `${why}, or use ${fallback}.`;
}
