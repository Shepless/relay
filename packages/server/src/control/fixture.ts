// Test-only: never imported by a program. A migrated in-memory `global.db` with two projects, fake engines and fake provider tools.
import { EMPTY_CAPABILITIES, type ServerToEngine, type WorkerId, type WorkerRouting } from '@relay-v3/contract';
import { openGlobalStore, type GlobalStore } from '@relay-v3/storage';
import { vi, type Mock } from 'vitest';
import type { ActiveEngines, ProviderTools } from '../index';
import { ResourceGovernor } from './governor';
import type { HardFloor, HostPressure, PressureReading } from './pressure';
import type { AcpProbe } from '../providers/types';

/** A store whose clock reads `clock.now`, holding projects `p-a` and `p-b`. */
export function controlStore(clock: { now: number }): GlobalStore {
  const { store } = openGlobalStore(':memory:', () => clock.now);
  store.projects.add({ id: 'p-a', name: 'A', path: '/projects/a', position: 0 });
  store.projects.add({ id: 'p-b', name: 'B', path: '/projects/b', position: 1 });
  return store;
}

/** An online worker allowed to work for `projects`, with `tools` ready on `cores` CPUs and `gb` of memory. */
export function addWorker(
  store: GlobalStore, name: string, projects: readonly string[], { cores = 4, gb = 8, tools = [] as string[] } = {},
): WorkerId {
  const id = name as WorkerId;
  store.workers.create({ id, name, credential: `secret-${name}` });
  store.workers.setCapabilities(id, {
    os: 'linux', arch: 'x64', cpuCores: cores, memoryMb: gb * 1024, tools: tools.map((tool) => ({ name: tool, ready: true })), browser: { ready: false }, webgl: { ready: false },
  });
  store.workers.setStatus(id, 'online');
  for (const project of projects) store.workers.setAllowed(id, project, true);
  return id;
}

export const routeProjects = (store: GlobalStore, projects: readonly string[], mode: WorkerRouting['mode'] = 'prefer_remote', needs: string[] = []): void => {
  for (const project of projects) store.workers.setRouting(project, { mode, needs });
};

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
export function fakeTools(overrides: Partial<ProviderTools> = {}): ProviderTools & { probe: Mock<ProviderTools['probe']>; run: Mock<ProviderTools['run']>; rpc: Mock<NonNullable<ProviderTools['rpc']>> } {
  return {
    probe: vi.fn<ProviderTools['probe']>(async () => probeAnswer(['opus'])),
    run: vi.fn<ProviderTools['run']>(async () => ({ code: 0, stdout: '' })),
    rpc: vi.fn<NonNullable<ProviderTools['rpc']>>(async () => {
      throw new Error('offline');
    }),
    fetchJson: async () => {
      throw new Error('offline');
    },
    pathEnv: '',
    homeDir: '/nonexistent',
    toolsDir: '/nonexistent/.relay/tools',
    ...overrides,
  } as ReturnType<typeof fakeTools>;
}

/** A host pressure set by hand: `reading` (level included) and `floor` are whatever the test makes them. */
function fixedPressure(): HostPressure & { reading: PressureReading; hardFloor: HardFloor | null } {
  const GB = 1024 ** 3;
  const pressure = {
    reading: { level: 'normal', cpuPercent: 10, load1m: 0.5, loadPerCore: 0.1, memAvailableBytes: 8 * GB, memTotalBytes: 16 * GB, diskFreeBytes: 100 * GB } as PressureReading,
    hardFloor: null as HardFloor | null,
    current: () => pressure.reading,
    floor: () => pressure.hardFloor,
  };
  return pressure;
}

/** A governor over `cores` CPUs with one lease of each kind unless `vars` says otherwise, at a hand-set pressure. */
export function testGovernor(cores = 1, vars: Record<string, string> = { RELAY_AGENT_CAP: '1', RELAY_CHAT_CAP: '1' }) {
  const pressure = fixedPressure();
  const governor = new ResourceGovernor({ cpus: Array.from({ length: cores }, (_, at) => at), pressure, vars });
  return { governor, pressure };
}
