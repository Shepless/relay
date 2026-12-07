// Test-only: never imported by a program. A migrated in-memory `global.db` with two projects, fake engines and fake provider tools.
import { EMPTY_CAPABILITIES, type ServerToEngine } from '@relay-v3/contract';
import { openGlobalStore, type GlobalStore } from '@relay-v3/storage';
import { vi, type Mock } from 'vitest';
import type { ActiveEngines, ProviderTools } from '../index';
import type { AcpProbe } from '../providers/types';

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

/** A probe answer: signed in, offering `models` as its model option. */
export function probeAnswer(models: readonly string[], overrides: Partial<AcpProbe> = {}): AcpProbe {
  const values = models.map((id) => ({ id, label: id }));
  return {
    signedIn: true, authMethods: [], capabilities: EMPTY_CAPABILITIES, agentVersion: null, transcript: null,
    options: values.length === 0 ? [] : [{ id: 'model', category: 'model', label: 'Model', current: null, values }],
    ...overrides,
  };
}

/** Tools that start nothing: every probe offers `opus`, every program exits 0, and the network is offline. */
export function fakeTools(overrides: Partial<ProviderTools> = {}): ProviderTools & { probe: Mock<ProviderTools['probe']>; run: Mock<ProviderTools['run']> } {
  return {
    probe: vi.fn<ProviderTools['probe']>(async () => probeAnswer(['opus'])),
    run: vi.fn<ProviderTools['run']>(async () => ({ code: 0, stdout: '' })),
    fetchJson: async () => {
      throw new Error('offline');
    },
    pathEnv: '',
    homeDir: '/nonexistent',
    ...overrides,
  } as ProviderTools & { probe: Mock<ProviderTools['probe']>; run: Mock<ProviderTools['run']> };
}
