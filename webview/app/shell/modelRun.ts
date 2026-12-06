/**
 * Whether the product runs, in a word and a colour: the one way it is said, on the Lead page's pill and as the
 * name of App Preview's page. (Which state it is in is the engine's one rule, `ProductRuns.standing`, read through
 * `useRunning`.) One that is up though Relay did not start it is running too, with `note` to say so.
 */
export function runSaid(product: { state: string; url: string | null; outside?: boolean; goneAt?: number } | undefined): { tone: 'done' | 'bad' | 'work' | 'quiet'; word: string; url?: string; note?: string } {
  // (Relay's own run, found stopped when it was looked at again: nothing failed, it was stopped outside Relay)
  if (product?.state === 'stopped' && product.goneAt) {
    return { tone: 'quiet', word: 'Stopped', note: `it was stopped outside Relay at about ${new Date(product.goneAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` };
  }
  if (product?.state === 'running') {
    return { tone: 'done', word: 'Running', ...(product.url ? { url: product.url.replace(/^https?:\/\//, '').replace(/\/$/, '') } : {}), ...(product.outside ? { note: 'started outside Relay' } : {}) };
  }
  return product?.state === 'starting' ? { tone: 'work', word: 'Starting' } : product?.state === 'stopping' ? { tone: 'work', word: 'Stopping' } : product?.state === 'failed' ? { tone: 'bad', word: 'Could not start' } : { tone: 'quiet', word: 'Not running' };
}

/**
 * How one service of the product stands, in a word and a colour: the one way it is said, on Run's page and on the
 * service's own. A service that ended by itself with exit code 0 did its job and finished (a one-shot: a migration, an
 * `-init`): "Finished", quietly, never a red "Stopped". One that ended any other way went wrong (`failed`).
 */
export function serviceSaid(service: { state: 'running' | 'stopped' | 'exited' | 'starting' | 'waiting' | 'unknown'; exitCode: number | null; health?: string | null }): { tone: 'done' | 'bad' | 'work' | 'quiet' | 'open'; word: string; failed: boolean } {
  switch (service.state) {
    case 'running':
      // (a healthy one just runs: only one whose health check fails gets a word of its own)
      return service.health === 'unhealthy' ? { tone: 'bad', word: 'Unhealthy', failed: true } : { tone: 'done', word: 'Running', failed: false };
    case 'waiting':
      return { tone: 'open', word: 'Waiting', failed: false };
    case 'starting':
      return { tone: 'work', word: 'Starting', failed: false };
    case 'exited':
      return service.exitCode === 0 ? { tone: 'quiet', word: 'Finished', failed: false } : { tone: 'bad', word: `Stopped${service.exitCode !== null ? ` · exit code ${service.exitCode}` : ''}`, failed: true };
    default:
      return { tone: 'quiet', word: 'Stopped', failed: false };
  }
}
