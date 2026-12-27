import { expect, test } from 'vitest';
import { createMacMemorySampler } from './host-memory';

// verbatim `vm_stat` from an Apple silicon Mac (macOS 27)
const PAGES_16K = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   150850.
Pages active:                                 275005.
Pages inactive:                               261869.
Pages speculative:                             12924.
Pages throttled:                                   0.
Pages wired down:                             158837.
Pages purgeable:                               12025.
"Translation faults":                      925044881.
`;
// verbatim `vm_stat` with 4 KiB pages: puppetlabs/facter, spec/fixtures/vm_stat
const PAGES_4K = `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                             1364873.
Pages active:                           2653007.
Pages inactive:                         1583485.
Pages speculative:                      1061442.
Pages throttled:                              0.
Pages wired down:                        986842.
Pages purgeable:                         207521.
"Translation faults":                2444018907.
`;

test('a slow or failing vm_stat never holds a read: one bounded run at a time, cached 2 s, free memory as fallback', () => {
  const clock = { now: 0 };
  const runs: { timeout: number; signal: AbortSignal; done: (error: Error | null, stdout: string) => void }[] = [];
  const sampler = createMacMemorySampler({
    freemem: () => 7,
    now: () => clock.now,
    exec: (_file, _args, { timeout, signal }, done) => void runs.push({ timeout, signal, done }),
  });
  // still running: reads answer at once and start no second process, however long it takes
  expect(sampler.read()).toBe(7);
  clock.now = 10_000;
  expect(sampler.read()).toBe(7);
  expect(runs.map((run) => run.timeout)).toEqual([1_000]);

  runs[0]!.done(null, PAGES_16K);
  clock.now = 11_999;
  expect(sampler.read()).toBe((150_850 + 261_869) * 16_384);
  expect(runs).toHaveLength(1);
  // expired: the last reading is answered while its one replacement runs
  clock.now = 12_000;
  expect(sampler.read()).toBe((150_850 + 261_869) * 16_384);
  expect(runs).toHaveLength(2);
  runs[1]!.done(null, PAGES_4K);
  expect(sampler.read()).toBe((1_364_873 + 1_583_485) * 4_096);

  // a failed (or timed out) run falls back to free memory, and is not retried before the cache expires
  clock.now = 14_000;
  sampler.read();
  runs[2]!.done(new Error('timed out'), '');
  expect(sampler.read()).toBe(7);
  expect(runs).toHaveLength(3);

  clock.now = 16_000;
  sampler.read();
  sampler.dispose();
  expect(runs[3]!.signal.aborted).toBe(true);
  runs[3]!.done(new Error('aborted'), '');
  clock.now = 30_000;
  expect(sampler.read()).toBe(7);
  expect(runs).toHaveLength(4);
});

test('a spawn that throws is a failed reading', () => {
  const sampler = createMacMemorySampler({ freemem: () => 7, exec: () => { throw new Error('EMFILE'); } });
  expect(sampler.read()).toBe(7);
});
