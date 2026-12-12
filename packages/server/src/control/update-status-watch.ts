/**
 * Calls `refresh` only when a committed change can make the cached update status stale: the update connection choice
 * changed, or the connection it names was written. Any other `settings` write (a theme, a governor limit) leaves the
 * 5-minute cache alone.
 */
export function updateStatusWatch(chosen: () => string | null | undefined, refresh: () => void): (change: { readonly table: string; readonly entityId: string | number }) => void {
  let current = chosen();
  return ({ table, entityId }) => {
    if (table === 'settings') {
      const next = chosen();
      if (next === current) return;
      current = next;
      refresh();
    } else if (table === 'integration_connections' && entityId === current) refresh();
  };
}
