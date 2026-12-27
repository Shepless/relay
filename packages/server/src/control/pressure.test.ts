import { expect, test, vi } from 'vitest';
import { availableMemoryReader, HostPressureMonitor, parseCpuList, usableCpus } from './pressure';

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
