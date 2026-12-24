import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';

type Capabilities = NonNullable<ViewValue<'host'>['capabilities']>;

/** What the host view says about `gh` and Docker; an older server that says nothing leaves both unflagged. */
export function useHostTools(): Partial<Capabilities> {
  return useLastReady(useView({ name: 'host' }))?.capabilities ?? {};
}

/** The owner's next step for `gh`, or undefined when it is ready or unknown. */
export function ghHint(gh: Capabilities['gh'] | undefined, purpose = 'use pull requests'): string | undefined {
  if (gh === undefined || gh.state === 'ready') return undefined;
  return gh.state === 'missing'
    ? 'Install GitHub CLI (gh) and run gh auth login on this machine, then reopen this page.'
    : `Run gh auth login on this machine to ${purpose}.`;
}

/**
 * Why Docker cannot be used and what to do instead (`fallback` names what works without it), or undefined when it is
 * usable or unknown. Read from `installed`/`daemonRunning`/`composeAvailable`, not `state`: the probe reports a running
 * Docker without its Compose plugin as `missing`, which only blocks callers that `requireCompose`.
 */
export function dockerHint(docker: Capabilities['docker'] | undefined, fallback: string, requireCompose = false): string | undefined {
  if (docker === undefined) return undefined;
  if (!docker.installed) return `Docker isn’t installed on this machine — install Docker Desktop or OrbStack, or use ${fallback}.`;
  if (!docker.daemonRunning) return `Docker isn’t running — start Docker Desktop or OrbStack, or use ${fallback}.`;
  return requireCompose && !docker.composeAvailable ? `Docker Compose isn’t available — install the Docker Compose plugin, or use ${fallback}.` : undefined;
}
