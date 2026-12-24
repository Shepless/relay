import { expect, test } from 'vitest';
import { baseCaps, cpuListOf, partitionCores, ProjectWindow } from './governor';
import { testGovernor } from './fixture';

const cores = (n: number) => Array.from({ length: n }, (_, at) => at);

test.each([
  // cores, reserved, test slots, agent pool
  [1, [], ['0'], '0'],
  [2, ['0'], ['1'], '1'],
  [4, ['0'], ['3', '2'], '1'],
  [20, ['0', '1'], ['14-19', '8-13'], '2-7'],
  [64, ['0', '1', '2', '3'], ['56-63', '48-55', '40-47', '32-39', '24-31'], '4-23'],
])('%i cores: headroom, disjoint test slots and a shared agent pool', (n, reserved, slots, pool) => {
  const partition = partitionCores(cores(n));
  expect(partition.reserved.map(String)).toEqual(reserved);
  expect(partition.testSlots.map(cpuListOf)).toEqual(slots);
  expect(cpuListOf(partition.agentPool)).toBe(pool);
  // headroom is never handed to a job, and with cores to spare the test slots never overlap each other or the pool
  const handed = [...partition.testSlots.flat(), ...partition.agentPool];
  if (n > 1) expect(handed.some((cpu) => partition.reserved.includes(cpu))).toBe(false);
  if (n >= 4) expect(new Set(handed).size).toBe(handed.length);
});

test('the partition follows Cpus_allowed_list, not core 0 upward', () => {
  const partition = partitionCores([8, 9, 10, 11]);
  expect(partition.reserved).toEqual([8]);
  expect(partition.testSlots).toEqual([[11], [10]]);
  expect(partition.agentPool).toEqual([9]);
});

test.each([
  // overrides, reserved, test slots, agent pool
  [{ testSlots: 3 }, '0-1', ['14-19', '8-13', '2-7'], '2-19'],
  [{ testSlots: 4 }, '0-1', ['16-19', '12-15', '8-11', '4-7'], '2-3'],
  [{ coresPerTest: 2, testSlots: null }, '0-1', ['18-19', '16-17', '14-15', '12-13', '10-11', '8-9'], '2-7'],
  [{ reservedCores: 0, testSlots: 1, coresPerTest: 4 }, '', ['16-19'], '0-15'],
  // out of range: headroom leaves a core, slots shrink to one core each and never outnumber the cores
  [{ reservedCores: 99, testSlots: 5 }, '0-18', ['19'], '19'],
  [{ testSlots: 99, coresPerTest: 99 }, '0-1', ['2-19'], '2-19'],
  [{ testSlots: 99 }, '0-1', Array.from({ length: 18 }, (_, at) => String(19 - at)), '2-19'],
])('20 cores with %o: overrides are clamped to the host', (overrides, reserved, slots, pool) => {
  const partition = partitionCores(cores(20), overrides);
  expect(cpuListOf(partition.reserved)).toBe(reserved);
  expect(partition.testSlots.map(cpuListOf)).toEqual(slots);
  expect(cpuListOf(partition.agentPool)).toBe(pool);
});

test('caps scale with the cores; agent and chat settings override, and the test setting may only lower the slots', () => {
  expect(baseCaps(partitionCores(cores(2)), {})).toEqual({ agent: 4, chat: 4, test: 1 });
  expect(baseCaps(partitionCores(cores(16)), {})).toEqual({ agent: 8, chat: 8, test: 2 });
  expect(baseCaps(partitionCores(cores(64)), {})).toEqual({ agent: 12, chat: 8, test: 5 });
  expect(baseCaps(partitionCores(cores(64)), { RELAY_AGENT_CAP: '3', RELAY_CHAT_CAP: '20', RELAY_TEST_CAP: '2' })).toEqual({ agent: 3, chat: 20, test: 2 });
  expect(baseCaps(partitionCores(cores(64)), { RELAY_TEST_CAP: '50', RELAY_AGENT_CAP: '0.5' })).toEqual({ agent: 12, chat: 8, test: 5 });
});

test('pressure shrinks agent and test caps, keeps one test slot above the floors, and leaves chat alone', () => {
  const { governor, pressure } = testGovernor(64, { RELAY_AGENT_CAP: '12' });
  const caps = () => ({ agent: governor.capFor('agent'), chat: governor.capFor('chat'), test: governor.capFor('test') });
  expect(caps()).toEqual({ agent: 12, chat: 8, test: 5 });
  pressure.reading = { ...pressure.reading, level: 'elevated' };
  expect(caps()).toEqual({ agent: 6, chat: 8, test: 3 });
  pressure.reading = { ...pressure.reading, level: 'saturated' };
  expect(caps()).toEqual({ agent: 3, chat: 8, test: 1 });
  pressure.reading = { ...pressure.reading, level: 'critical' };
  expect(caps()).toEqual({ agent: 0, chat: 8, test: 1 });
  pressure.hardFloor = 'memory';
  expect(caps()).toEqual({ agent: 0, chat: 0, test: 0 });
});

test('a budget names its CPUs, cores, nice and ionice, scaled to the pressure, with the host load it was granted under', () => {
  const { governor, pressure } = testGovernor(20, {});
  expect(governor.budget('test', 1)).toEqual({
    cpuCores: 6, cpuSet: '8-13', memoryMb: 2048, nice: 5, ioniceClass: 'best-effort', hostLoad1m: 0.5, hostCpuPercent: 10, pressure: 'normal',
  });
  expect(governor.budget('agent')).toMatchObject({ cpuCores: 6, cpuSet: '2-7', nice: 10, ioniceClass: 'best-effort' });
  expect(governor.budget('chat')).toMatchObject({ cpuCores: 18, cpuSet: '2-19', nice: 0 });
  pressure.reading = { ...pressure.reading, level: 'saturated', cpuPercent: 95, load1m: 31.234 };
  expect(governor.budget('agent')).toMatchObject({ cpuCores: 2, nice: 15, ioniceClass: 'idle', hostLoad1m: 31.23, hostCpuPercent: 95, pressure: 'saturated' });
  expect(governor.budget('chat')).toMatchObject({ nice: 0, ioniceClass: 'best-effort' });
});

test('the project window keeps one hour in a fixed ring per project and forgets a project quiet for an hour', () => {
  const window = new ProjectWindow();
  const minute = 60_000;
  window.add('p-a', 'heldMs', 5_000, 0);
  window.add('p-a', 'waitMs', 1_000, 30 * minute);
  window.add('p-a', 'timeouts', 1, 59 * minute);
  window.add('p-b', 'heldMs', 0, 0); // nothing to count: no entry
  expect(window.projects(59 * minute)).toEqual(['p-a']);
  expect(window.totals('p-a', 59 * minute)).toEqual({ heldMs1h: 5_000, waitMs1h: 1_000, waitTimeouts1h: 1 });
  // the minute-0 bucket ages out; a later write into its ring slot replaces it rather than adding
  expect(window.totals('p-a', 60 * minute)).toEqual({ heldMs1h: 0, waitMs1h: 1_000, waitTimeouts1h: 1 });
  window.add('p-a', 'heldMs', 7, 120 * minute);
  expect(window.totals('p-a', 120 * minute)).toEqual({ heldMs1h: 7, waitMs1h: 0, waitTimeouts1h: 0 });
  expect(window.projects(181 * minute)).toEqual([]);
});

test.each([[4, 2], [8, 3], [12, 4], [16, 4], [32, 6]])('a %i-core host builds %i slices of a project at once by itself', (count, slices) => {
  expect(testGovernor(count, {}).governor.parallelSlices).toEqual({ auto: slices, effective: slices });
});

test('the owner\'s parallel limit is clamped to 1..the agent cap, live, and a reset returns to Auto', () => {
  const { governor } = testGovernor(32, {});
  const effective = (maxParallelSlices: number | null) => (governor.reconfigure({ maxParallelSlices }), governor.parallelSlices.effective);
  expect([effective(8), effective(99), effective(0), effective(null)]).toEqual([8, 12, 1, 6]);
  expect(testGovernor(32, { RELAY_AGENT_CAP: '3' }).governor.parallelSlices).toEqual({ auto: 3, effective: 3 });
});
