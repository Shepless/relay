// The dual health soak a new or restarted Relay container must pass. Only `node:*` modules may be imported here.
import type { SoakConfig } from './config';

/** Time, injected so the soak runs on a fake clock in tests. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** One look at Relay's `/api/health`: healthy only on HTTP 200 with `{ ok: true }`. */
export async function healthOnce(url: string): Promise<boolean> {
  try {
    const answer = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    if (answer.status !== 200) return false;
    const body = (await answer.json()) as { ok?: unknown } | null;
    return body?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Healthy once `needed` consecutive checks pass with `soakMs` between them, before `timeoutMs` runs out. One failed
 * check starts the count again, so a container that answers once and then falls over never passes.
 */
export async function soakHealthy(check: () => Promise<boolean>, soak: SoakConfig, clock: Clock): Promise<boolean> {
  const deadline = clock.now() + soak.timeoutMs;
  let passed = 0;
  while (clock.now() <= deadline) {
    passed = (await check()) ? passed + 1 : 0;
    if (passed >= soak.needed) return true;
    const left = deadline - clock.now();
    // a healthy answer counts only with the full soak gap after it, so the next check never comes early
    if (left <= 0 || (passed > 0 && left < soak.soakMs)) return false;
    await clock.sleep(passed > 0 ? soak.soakMs : Math.min(soak.pollMs, left));
  }
  return false;
}
