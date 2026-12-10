import { expect, test } from 'vitest';
import { fakeClock } from './fixture';
import { soakHealthy } from './health';

const SOAK = { timeoutMs: 10_000, soakMs: 2_000, pollMs: 500, needed: 2 };

test('the dual soak never passes on two healthy checks less than the soak gap apart, even at the deadline', async () => {
  const clock = fakeClock();
  const start = clock.now();
  // first healthy on the last poll before the deadline, healthy from then on
  const late = async () => clock.now() >= start + SOAK.timeoutMs - SOAK.pollMs;
  expect(await soakHealthy(late, SOAK, clock)).toBe(false);

  const times: number[] = [];
  const always = async () => (times.push(clock.now()), true);
  expect(await soakHealthy(always, SOAK, clock)).toBe(true);
  expect((times[1] ?? 0) - (times[0] ?? 0)).toBe(SOAK.soakMs);
});
