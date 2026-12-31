import type { SqlConnection } from '@relay-v3/storage';
import { ProjectIntegrationsStore, UnreadableTargetError } from '../integrations/registry';
import { ReleaseStore, type ReleaseSource } from '../release/store';

/** What a release carries until its publish pins the project's deployment afresh (anything but a JSON object). */
const UNPINNED_TARGET = 'none';

/** The saved target a new release pins. An unreadable one stays unpinned, so the release's first step fails on it and holds. */
export function savedReleaseTarget(conn: SqlConnection): string {
  try {
    const saved = new ProjectIntegrationsStore(conn).saved();
    return saved === null ? UNPINNED_TARGET : JSON.stringify(saved);
  } catch (error) {
    if (!(error instanceof UnreadableTargetError)) throw error;
    return UNPINNED_TARGET;
  }
}

/** Call after writing the completion or verified landing. Only drive the returned train after commit. */
export function syncTargetReady(conn: SqlConnection, source: ReleaseSource, at: number): string | null {
  if (!conn.db.isTransaction) throw new Error('Release readiness requires a transaction');
  return new ReleaseStore(conn).sync(source, savedReleaseTarget(conn), at);
}
