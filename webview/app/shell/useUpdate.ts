import { useEffect, useState } from 'react';

/** An update to Relay, ready to install (the app's own, src/app/main/updater.ts; none outside the app). */
/** While Relay waits to quit for it, `waiting` says who for (src/app/main/quitWait.ts, `waitingSaid`): "Update now" sits beside it. */
export type UpdateShown = { version: string; waiting?: string };
export const updateApi = () => (typeof window === 'undefined' ? undefined : (window as unknown as { relayApp?: { update?: { get(): UpdateShown | null; on(handler: (value: unknown) => void): () => void; install(): void; now?(): void } } }).relayApp?.update);

export function useUpdate(): UpdateShown | null {
  const [update, setUpdate] = useState(() => updateApi()?.get() ?? null);
  useEffect(() => updateApi()?.on((value) => setUpdate((value as UpdateShown | null) ?? null)), []);
  return update;
}

/** Running in the Relay app (Electron or web), not inside VS Code (`relayApp` may be installed after module load). */
export const inApp = () => typeof window !== 'undefined' && 'relayApp' in window;
