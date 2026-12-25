import { expect, test } from 'vitest';
import { inputEnvelope, promptProblem } from './audit-capacity';

const KIB = 1024;
const route = { runner: 'claude', model: 'opus' } as never;

test('sizes each window with headroom: a smaller one shrinks, a large one gets 512 KiB', () => {
  // The windows claude-agent-acp and agy report (acp/fixture.ts).
  for (const window of [1_000_000, 1_048_576]) expect(inputEnvelope(route, window)).toMatchObject({ ok: true, sourceBytes: 512 * KIB });
  expect(inputEnvelope(route, 272_000)).toEqual({ ok: true, promptBytes: 408_000, sourceBytes: 320 * KIB });
  expect(inputEnvelope(route, 200_000)).toEqual({ ok: true, promptBytes: 300_000, sourceBytes: 300_000 - 64 * KIB });
});

test('refuses a route with no usable window', () => {
  for (const window of [null, 0, -1, 1.5, Number.NaN, 40_000]) expect(inputEnvelope(route, window).ok).toBe(false);
});

test('refuses a prompt that cannot fit instead of cutting it', () => {
  const envelope = inputEnvelope(route, 200_000);
  const source = 300_000 - 64 * KIB;
  expect(promptProblem(envelope, 'x'.repeat(300_000), [{ path: 'a.ts', bytes: source }])).toBeNull();
  expect(promptProblem(envelope, 'x'.repeat(300_001), [])).toContain('prompt');
  expect(promptProblem(envelope, '', [{ path: 'big.ts', bytes: source + 1 }])).toContain('big.ts');
  expect(promptProblem(envelope, '', [{ path: 'a.ts', bytes: source }, { path: 'b.ts', bytes: 1 }])).toContain('group');
  expect(promptProblem(inputEnvelope(route, null), '', [])).toContain('not known');
});
