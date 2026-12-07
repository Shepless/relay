// Test-only: never imported by a program. A migrated in-memory `global.db` with two projects, and fake engines.
import type { ServerToEngine } from '@relay-v3/contract';
import { openGlobalStore, type GlobalStore } from '@relay-v3/storage';
import type { ActiveEngines } from '../index';

/** A store whose clock reads `clock.now`, holding projects `p-a` and `p-b`. */
export function controlStore(clock: { now: number }): GlobalStore {
  const { store } = openGlobalStore(':memory:', () => clock.now);
  store.projects.add({ id: 'p-a', name: 'A', path: '/projects/a', position: 0 });
  store.projects.add({ id: 'p-b', name: 'B', path: '/projects/b', position: 1 });
  return store;
}

/** Engines `active` are running; whatever is sent to any of them lands in `sent`. */
export function fakeEngines(active: string[]): ActiveEngines & { sent: [string, ServerToEngine][] } {
  const sent: [string, ServerToEngine][] = [];
  return { sent, active: () => active, send: (projectId, message) => sent.push([projectId, message]) };
}
