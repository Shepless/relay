import { expect, test } from 'vitest';
import { baseCaps, cpuListOf, partitionCores, ProjectWindow } from './governor';
import { testGovernor } from './fixture';

const cores = (n: number) => Array.from({ length: n }, (_, at) => at);

test.each([
  // cores, reserved, test slots, agent pool
  [1, [], ['0'], '0'],
  [2, ['0'], ['1'], '1'],
  [4, ['0'], ['3'], '1-2'],
  [20, ['0', '1'], ['16-19', '12-15'], '2-11'],
  [64, ['0', '1', '2', '3'], ['60-63', '56-59', '52-55', '48-51', '44-47', '40-43', '36-39'], '4-35'],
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
  expect(partition.testSlots).toEqual([[11]]);
  expect(partition.agentPool).toEqual([9, 10]);
});

test('caps scale with the cores; agent and chat settings override, and the test setting may only lower the slots', () => {
  expect(baseCaps(partitionCores(cores(2)), {})).toEqual({ agent: 4, chat: 4, test: 1 });
  expect(baseCaps(partitionCores(cores(16)), {})).toEqual({ agent: 8, chat: 8, test: 3 });
  expect(baseCaps(partitionCores(cores(64)), {})).toEqual({ agent: 12, chat: 8, test: 7 });
  expect(baseCaps(partitionCores(cores(64)), { RELAY_AGENT_CAP: '3', RELAY_CHAT_CAP: '20', RELAY_TEST_CAP: '2' })).toEqual({ agent: 3, chat: 20, test: 2 });
  expect(baseCaps(partitionCores(cores(64)), { RELAY_TEST_CAP: '50', RELAY_AGENT_CAP: '0.5' })).toEqual({ agent: 12, chat: 8, test: 7 });
});

test('pressure shrinks agent and test caps, keeps one test slot above the floors, and leaves chat alone', () => {
  const { governor, pressure } = testGovernor(64, { RELAY_AGENT_CAP: '12' });
  const caps = () => ({ agent: governor.capFor('agent'), chat: governor.capFor('chat'), test: governor.capFor('test') });
  expect(caps()).toEqual({ agent: 12, chat: 8, test: 7 });
  pressure.reading = { ...pressure.reading, level: 'elevated' };
  expect(caps()).toEqual({ agent: 6, chat: 8, test: 4 });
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
    cpuCores: 4, cpuSet: '12-15', memoryMb: 2048, nice: 5, ioniceClass: 'best-effort', hostLoad1m: 0.5, hostCpuPercent: 10, pressure: 'normal',
  });
  expect(governor.budget('agent')).toMatchObject({ cpuCores: 10, cpuSet: '2-11', nice: 10, ioniceClass: 'best-effort' });
  expect(governor.budget('chat')).toMatchObject({ cpuCores: 18, cpuSet: '2-19', nice: 0 });
  pressure.reading = { ...pressure.reading, level: 'saturated', cpuPercent: 95, load1m: 31.234 };
  expect(governor.budget('agent')).toMatchObject({ cpuCores: 3, nice: 15, ioniceClass: 'idle', hostLoad1m: 31.23, hostCpuPercent: 95, pressure: 'saturated' });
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
