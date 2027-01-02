import { expect, test, vi, describe } from 'vitest';
import { baseCaps, cpuListOf, partitionCores, ProjectWindow } from '../../src/control/governor';
import { testGovernor, addWorker, controlStore } from './fixture';
import { availableMemoryReader, HostPressureMonitor, parseCpuList, usableCpus } from '../../src/control/pressure';
import { bestCheckMachine, checkScore, expectedMs, MachineSpeedTracker, NEUTRAL_MS } from '../../src/control/machine-speed.js';
import { loadScore, WorkerPool, workerSlots } from '../../src/control/worker-pool';

describe('governor', () => {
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
});

describe('pressure', () => {
  const GB = 1024 ** 3;

  /** A monitor over 4 cores whose readings and timer the test drives: `busy(percent)` advances the CPU times one sample. */
  function monitor() {
    const clock = { now: 0 };
    const host = { idleMs: 0, totalMs: 0, load1m: 0.4, availableBytes: 12 * GB, totalBytes: 16 * GB, diskBytes: 100 * GB, diskReads: 0 };
    const timers: { ms: number; run: () => void; stopped: boolean }[] = [];
    const pressure = new HostPressureMonitor({
      readings: {
        cpuTimes: () => ({ idleMs: host.idleMs, totalMs: host.totalMs }),
        load1m: () => host.load1m,
        memory: () => ({ availableBytes: host.availableBytes, totalBytes: host.totalBytes }),
        diskFreeBytes: () => (host.diskReads += 1, host.diskBytes),
      },
      cpus: [0, 1, 2, 3],
      minFreeMemoryBytes: 1 * GB,
      minFreeDiskBytes: 5 * GB,
      now: () => clock.now,
      every: (ms, run) => {
        const timer = { ms, run, stopped: false };
        timers.push(timer);
        return () => void (timer.stopped = true);
      },
    });
    /** One 2 s sample with the cores `percent` busy, run by the timer. */
    const busy = (percent: number): void => {
      clock.now += 2_000;
      host.totalMs += 8_000;
      host.idleMs += 8_000 * (1 - percent / 100);
      timers.at(-1)!.run();
    };
    return { clock, host, timers, pressure, busy };
  }

  test('the CPU percent is a 2 s EWMA over the usable cores, and load is read per usable core', () => {
    const { pressure, busy, host } = monitor();
    pressure.setDemand('engines', true);
    busy(100);
    // the first timed sample is a delta from when the timer started, taken whole, then each sample moves the average 30% of the way
    expect(pressure.current()).toMatchObject({ cpuPercent: 100, load1m: 0.4, loadPerCore: 0.1 });
    busy(0);
    expect(pressure.current().cpuPercent).toBe(70);
    busy(0);
    expect(pressure.current().cpuPercent).toBe(49);
    host.load1m = 6;
    busy(0);
    expect(pressure.current()).toMatchObject({ load1m: 6, loadPerCore: 1.5, level: 'saturated' });
  });

  test('hysteresis: up at once to the level a reading crosses, down one level only once its stay threshold clears', () => {
    const { pressure, busy, host } = monitor();
    pressure.setDemand('engines', true);
    busy(0);
    busy(0);
    expect(pressure.current().level).toBe('normal');

    // the average climbs 30, 51, 65.7 (still normal: under 70), then 76 enters elevated
    for (let at = 0; at < 3; at += 1) busy(100);
    expect(pressure.current()).toMatchObject({ level: 'normal', cpuPercent: 65.7 });
    busy(100);
    expect(pressure.current()).toMatchObject({ level: 'elevated', cpuPercent: 76 });
    // 65.2 is under elevated's 70 to enter but over its 60 to stay: no flapping back
    busy(40);
    expect(pressure.current()).toMatchObject({ level: 'elevated', cpuPercent: 65.2 });
    busy(0);
    expect(pressure.current()).toMatchObject({ level: 'normal', cpuPercent: 45.6 });
    for (let at = 0; at < 10; at += 1) busy(0);

    // little memory left: straight to saturated; it steps down through elevated as memory comes back
    host.availableBytes = 1.5 * GB;
    busy(0);
    expect(pressure.current().level).toBe('saturated');
    host.availableBytes = 2.2 * GB; // 13.75%: still under saturated's 15% stay
    busy(0);
    expect(pressure.current().level).toBe('saturated');
    host.availableBytes = 3.5 * GB; // 21.9%: past saturated's stay, still under elevated's 25%
    busy(0);
    expect(pressure.current().level).toBe('elevated');
    host.availableBytes = 8 * GB;
    busy(0);
    expect(pressure.current().level).toBe('normal');
  });

  test('critical is a hard floor, entered below it and left only well clear of it; floor() reads memory live', () => {
    const { pressure, busy, host, clock } = monitor();
    pressure.setDemand('engines', true);
    busy(0);
    host.availableBytes = 0.9 * GB;
    expect(pressure.floor()).toBe('memory');
    busy(0);
    expect(pressure.current().level).toBe('critical');
    host.availableBytes = 1.2 * GB;
    expect(pressure.floor()).toBeNull();
    busy(0);
    // above the floor but under 1.5x it: still critical, though floor() no longer holds anyone
    expect(pressure.current().level).toBe('critical');
    host.availableBytes = 8 * GB;
    busy(0);
    expect(pressure.current().level).toBe('normal');

    // free disk is read at most every 5 s
    const reads = host.diskReads;
    host.diskBytes = 1 * GB;
    clock.now += 1_000;
    expect(pressure.floor()).toBeNull();
    clock.now += 5_000;
    expect(pressure.floor()).toBe('disk');
    expect(host.diskReads).toBe(reads + 1);
  });

  test('the timer runs only while something needs it, calls each listener per sample, and an idle read samples on demand', () => {
    const { pressure, timers, busy, host, clock } = monitor();
    let samples = 0;
    pressure.onSample(() => (samples += 1));
    expect(pressure.running).toBe(false);

    pressure.setDemand('engine:p-a', true);
    pressure.setDemand('waiters', true);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(2_000);
    busy(50);
    expect(samples).toBe(1);

    pressure.setDemand('engine:p-a', false);
    expect(pressure.running).toBe(true);
    pressure.setDemand('waiters', false);
    expect(pressure.running).toBe(false);
    expect(timers[0]!.stopped).toBe(true);

    // idle, a read still samples when the last sample is stale
    host.load1m = 2;
    expect(pressure.current().load1m).toBe(0.4);
    clock.now += 2_000;
    expect(pressure.current().load1m).toBe(2);
  });

  test('Cpus_allowed_list and MemAvailable are parsed from /proc, with fallbacks off Linux', () => {
    expect(parseCpuList('0-3,6,8-9\n')).toEqual([0, 1, 2, 3, 6, 8, 9]);
    expect(parseCpuList('5,junk,1')).toEqual([1, 5]);
    // a reversed, huge or unsafe range is skipped at once, never looped over
    expect(parseCpuList('3-1,2')).toEqual([2]);
    expect(parseCpuList('0-4096,7')).toEqual([7]);
    expect(parseCpuList('4095')).toEqual([4095]);
    expect(parseCpuList('0-99999999999999999999,1')).toEqual([1]);
    expect(parseCpuList('99999999999999999999')).toEqual([]);
    expect(usableCpus('Name:\trelay\nCpus_allowed_list:\t2-4\nMems_allowed:\t1\n')).toEqual([2, 3, 4]);
    expect(usableCpus('').length).toBeGreaterThan(0);
    const meminfo = () => 'MemTotal:       16000000 kB\nMemAvailable:    2048 kB\n';
    const sampler = { read: () => 400, dispose: () => undefined };
    const mac = vi.fn(() => sampler);
    const readers = { meminfo, freemem: () => 7, mac };
    expect(availableMemoryReader({ ...readers, platform: 'linux' }).read()).toBe(2048 * 1024);
    expect(availableMemoryReader({ ...readers, platform: 'linux', meminfo: () => 'MemTotal: 1 kB\n' }).read()).toBe(7);
    // Linux never makes the macOS sampler, so never runs vm_stat
    expect(mac).not.toHaveBeenCalled();
    expect(availableMemoryReader({ ...readers, platform: 'darwin' })).toBe(sampler);
  });
});

describe('machine-speed', () => {
  test('EWMA smooths, ignores short runs and caps outliers', () => {
    const t = new MachineSpeedTracker();
    t.record('p', 'local', 1_999);
    t.record('p', 'local', Number.NaN);
    expect(t.measured('p', 'local')).toBeUndefined();
    t.record('p', 'local', 10_000);
    expect(t.measured('p', 'local')).toBe(10_000);
    t.record('p', 'local', 20_000);
    expect(t.measured('p', 'local')).toBeCloseTo(13_000);
    t.record('p', 'local', 10_000_000); // capped to 3x EWMA = 39_000
    expect(t.measured('p', 'local')).toBeCloseTo(13_000 + 0.3 * 26_000);
    expect(t.measured('other', 'local')).toBeUndefined();
  });

  test('unmeasured machines use the project median, then a neutral value', () => {
    const t = new MachineSpeedTracker();
    const peers = ['local', 'a', 'b', 'new'];
    expect(expectedMs(t, 'p', 'new', peers)).toBe(NEUTRAL_MS);
    t.record('p', 'local', 10_000);
    t.record('p', 'a', 30_000);
    t.record('p', 'b', 20_000);
    expect(expectedMs(t, 'p', 'new', peers)).toBe(20_000);
    expect(bestCheckMachine(t, 'p', [{ machineKey: 'a', load: 0 }, { machineKey: 'b', load: 1 }, { machineKey: 'new', load: 0 }])).toBe('new');
    expect(bestCheckMachine(t, 'p', [{ machineKey: 'local', load: 0 }, { machineKey: 'new', load: 0 }])).toBe('local');
  });

  test('ranking prefers the faster idle machine and balances as it gets busy', () => {
    const t = new MachineSpeedTracker();
    t.record('p', 'fast', 10_000);
    t.record('p', 'slow', 20_000);
    const pick = (fast: number, slow: number) => bestCheckMachine(t, 'p', [{ machineKey: 'slow', load: slow }, { machineKey: 'fast', load: fast }]);
    expect(pick(0, 0)).toBe('fast');
    expect(pick(1, 0)).toBe('fast'); // 15_000 < 20_000
    expect(pick(3, 0)).toBe('slow'); // 25_000 > 20_000
    expect(checkScore(10_000, 1)).toBe(15_000);
    expect(bestCheckMachine(t, 'p', [])).toBeUndefined();
  });

  test('memory stays bounded, evicting the least recently updated entry', () => {
    const t = new MachineSpeedTracker(2);
    t.record('p', 'a', 5_000);
    t.record('p', 'b', 5_000);
    t.record('p', 'a', 5_000);
    t.record('p', 'c', 5_000);
    expect(t.size()).toBe(2);
    expect(t.measured('p', 'b')).toBeUndefined();
    expect(t.measured('p', 'a')).toBeDefined();
  });
});

describe('worker-pool', () => {
  const PROJECTS = ['p-a', 'p-b', 'p-c', 'p-d', 'p-e'];

  function pool() {
    const store = controlStore({ now: 1_000 });
    for (const id of PROJECTS.slice(2)) store.projects.add({ id, name: id, path: `/projects/${id}`, position: 9 });
    return { store, pool: new WorkerPool(store.workers) };
  }

  test('unified-worker-pool: five projects spread over every online worker by load', () => {
    const { store, pool: workers } = pool();
    addWorker(store, 'big', { cores: 16, gb: 64 }); // 8 slots
    addWorker(store, 'small', { cores: 8, gb: 4 }); // 2 slots: memory bound

    const survey = workers.survey();
    const placed = PROJECTS.map((projectId) => {
      const { worker } = survey();
      if (worker) workers.occupy(`lease-${projectId}`, worker.id, projectId);
      return worker?.id;
    });
    // no project lists its workers: each job goes to whichever is least full
    expect(placed).toEqual(['big', 'small', 'big', 'big', 'big']);
    expect(survey().worker?.id).toBe('small'); // both half full: the one with fewer jobs
  });

  test('scheduler-matches-worker-ai-tool: only a worker with the tool installed and signed in takes its turn', () => {
    const { store, pool: workers } = pool();
    addWorker(store, 'none', { tools: [] });
    addWorker(store, 'missing', { tools: [{ name: 'codex', ready: false }] });
    addWorker(store, 'lapsed', { tools: [{ name: 'codex', ready: true, signedIn: false }] });
    addWorker(store, 'other', { tools: [{ name: 'claude', ready: true, signedIn: true }] });

    expect(workers.survey('agent', 'codex')()).toMatchObject({ qualified: false, worker: undefined, roomy: [] });
    expect(workers.survey('agent', 'claude')().worker?.id).toBe('other');
    addWorker(store, 'older', { tools: [{ name: 'codex', ready: true }] }); // says nothing of sign-in
    expect(workers.survey('agent', 'codex')().worker?.id).toBe('older');
  });

  test('a placement is lost when its worker goes offline or is revoked', () => {
    const { store, pool: workers } = pool();
    const [one, two] = ['one', 'two'].map((name) => addWorker(store, name));
    workers.occupy('l1', one!, 'p-a');
    workers.occupy('l2', two!, 'p-a');
    expect(workers.lost()).toEqual([]);

    store.workers.setStatus(one!, 'offline');
    store.workers.revoke(two!);
    expect(workers.lost()).toEqual(['l1', 'l2']);
    workers.vacate('l1');
    expect(workers.lost()).toEqual(['l2']);
  });

  test('a paused worker takes no new job but keeps the ones it is running, until resumed', () => {
    const { store, pool: workers } = pool();
    const one = addWorker(store, 'one');
    workers.occupy('l1', one, 'p-a');

    store.workers.setPaused(one, true);
    expect(workers.survey()()).toMatchObject({ qualified: false, worker: undefined, roomy: [] });
    expect(workers.lost()).toEqual([]);
    expect(workers.running()).toEqual(new Map([[one, 1]]));

    workers.vacate('l1');
    expect(workers.survey()().worker).toBeUndefined(); // still paused, though now idle
    store.workers.setPaused(one, false);
    expect(workers.survey()().worker?.id).toBe(one);
  });

  test('pool-excludes-provisioning-workers: a worker takes no job while provisioning and is eligible as soon as it finishes', () => {
    let installing = true;
    const store = controlStore({ now: 1_000 });
    const one = addWorker(store, 'one');
    const survey = () => new WorkerPool(store.workers, undefined, (id) => installing && id === one).survey()();

    expect(survey()).toMatchObject({ qualified: false, worker: undefined, roomy: [] });
    installing = false;
    expect(survey().worker?.id).toBe(one);
  });

  test('headroom-balanced-placement: live processor and memory steer jobs to the least busy worker and skip a saturated one', () => {
    const telemetry = new Map<string, { cpuPercent: number; memUsedMb: number; memTotalMb: number; load1m: number }>();
    const store = controlStore({ now: 1_000 });
    const workers = new WorkerPool(store.workers, () => telemetry);
    addWorker(store, 'one');
    addWorker(store, 'two');
    addWorker(store, 'three');
    const reading = (cpuPercent: number, memUsedMb: number) => ({ cpuPercent, memUsedMb, memTotalMb: 1000, load1m: 0 });

    expect(workers.survey()().worker?.id).toBe('one'); // nothing reported: oldest first
    telemetry.set('one', reading(60, 100));
    telemetry.set('two', reading(10, 500));
    telemetry.set('three', reading(95, 100)); // processor saturated
    expect(workers.survey()().worker).toMatchObject({ id: 'two', load: 0.1 });
    telemetry.set('two', reading(10, 950)); // now memory saturated
    expect(workers.survey()().worker?.id).toBe('one');
    telemetry.set('one', reading(90, 100));
    expect(workers.survey()()).toMatchObject({ qualified: true, worker: undefined, roomy: [] });
  });

  test('fastest-check-placement: a survey lists every worker with room for the kind, least loaded first choice', () => {
    const { store, pool: workers } = pool();
    const big = addWorker(store, 'big', { cores: 16, gb: 64 }); // 4 test slots
    const small = addWorker(store, 'small', { cores: 4, gb: 4 }); // 1 test slot
    workers.occupy('l1', small, 'p-a', 'test');
    expect(workers.survey('test')().roomy.map(({ id }) => id)).toEqual([big]);
    workers.vacate('l1');
    const choice = workers.survey('test')();
    expect(choice.roomy.map(({ id }) => id)).toEqual([big, small]);
    expect(choice.worker?.id).toBe(big);
  });

  test('a full or saturated machine scores as no room, otherwise by its tighter of slots and processor (memory only saturates)', () => {
    expect(loadScore({ jobs: 1, slots: 4, cpuPercent: 20, memUsedRatio: 0.65 })).toBe(0.25);
    expect(loadScore({ jobs: 0, slots: 4, cpuPercent: 40, memUsedRatio: 0.65 })).toBe(0.4);
    expect(loadScore({ jobs: 3, slots: 4 })).toBe(0.75);
    expect([loadScore({ jobs: 4, slots: 4 }), loadScore({ jobs: 0, slots: 4, cpuPercent: 90 }), loadScore({ jobs: 0, slots: 4, memUsedRatio: 0.9 })]).toEqual([Infinity, Infinity, Infinity]);
  });

  test('worker-split-agent-test-slots: agents get one slot per 2 cores / 2 GB, tests one per 4 cores / 4 GB, and together never pass the agent total', () => {
    const caps = (cpuCores: number, gb: number) => ({ cpuCores, memoryMb: gb * 1024 }) as Parameters<typeof workerSlots>[0];
    expect([workerSlots(caps(8, 16)), workerSlots(caps(8, 16), 'test')]).toEqual([4, 2]);
    expect([workerSlots(caps(11, 18)), workerSlots(caps(11, 18), 'test')]).toEqual([5, 2]);
    expect([workerSlots(caps(1, 1)), workerSlots(caps(1, 1), 'test')]).toEqual([1, 1]);

    const { store, pool: workers } = pool();
    const id = addWorker(store, 'box', { cores: 8, gb: 16 });
    workers.occupy('t1', id, 'p-a', 'test');
    expect(workers.survey('test')().worker?.id).toBe(id);
    workers.occupy('t2', id, 'p-b', 'test');
    expect(workers.survey('test')().worker).toBeUndefined(); // test cap of 2 reached
    expect(workers.survey('agent')().worker?.id).toBe(id); // agents still have 2 of 4
    workers.occupy('a1', id, 'p-a');
    workers.occupy('a2', id, 'p-b');
    expect(workers.survey()().worker).toBeUndefined(); // total cap of 4 reached
    expect(workers.running('test')).toEqual(new Map([[id, 2]]));
  });

  test('governor-matches-custom-machine-labels: a job needing labels goes only to a worker carrying every one, and names what is missing otherwise', () => {
    const { store, pool: workers } = pool();
    addWorker(store, 'plain'); // no labels: never a candidate
    const gpu = addWorker(store, 'gpu');
    const both = addWorker(store, 'both');
    store.workers.setLabels(gpu, ['gpu']);
    store.workers.setLabels(both, ['gpu', 'xcode-16']);

    expect(workers.survey('agent', undefined, { os: ['linux'], labels: ['gpu'] })().worker?.id).toBe('both');
    workers.occupy('l1', both, 'p-a');
    expect(workers.survey('agent', undefined, { os: ['linux'], labels: ['gpu', 'xcode-16'] })().worker?.id).toBe('both');
    expect(workers.survey('agent', undefined, { os: ['linux'], labels: ['gpu', 'xcode-16'] })().unmet).toBeUndefined();
    store.workers.setLabels(both, []);
    expect(workers.survey('agent', undefined, { os: ['linux'], labels: ['gpu', 'xcode-16'] })().unmet).toEqual({ cause: 'missing_label', missing: ['gpu', 'xcode-16'] });
  });

  test('worker-capability-gate: a worker without project setup is never chosen, with or without a machine need, and is reported as outdated', () => {
    const { store, pool: workers } = pool();
    addWorker(store, 'old', { projectSetup: false });
    expect(workers.survey()()).toMatchObject({ qualified: false, worker: undefined, unmet: { cause: 'worker_outdated' } });
    expect(workers.survey('agent', undefined, { os: ['linux'] })().unmet).toEqual({ cause: 'worker_outdated' });
    addWorker(store, 'new');
    expect(workers.survey()().worker?.id).toBe('new');
  });
});
