import { expect, test, vi } from 'vitest';
import { updateStatusWatch } from './update-status-watch';

test('only the update connection choice, or the connection it names, drops the cached update status', () => {
  let chosen: string | null = 'c1';
  const refresh = vi.fn();
  const watch = updateStatusWatch(() => chosen, refresh);

  // an unrelated setting (a theme) and an unrelated connection leave the cache alone
  watch({ table: 'settings', entityId: 1 });
  watch({ table: 'integration_connections', entityId: 'c2' });
  watch({ table: 'workflows', entityId: 'c1' });
  expect(refresh).not.toHaveBeenCalled();

  watch({ table: 'integration_connections', entityId: 'c1' });
  expect(refresh).toHaveBeenCalledTimes(1);

  chosen = 'c2';
  watch({ table: 'settings', entityId: 1 });
  expect(refresh).toHaveBeenCalledTimes(2);
  // the new choice is now the one that matters, the old one no longer does
  watch({ table: 'integration_connections', entityId: 'c1' });
  watch({ table: 'integration_connections', entityId: 'c2' });
  expect(refresh).toHaveBeenCalledTimes(3);
});
