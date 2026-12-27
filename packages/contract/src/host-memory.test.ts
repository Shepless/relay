import { expect, test } from 'vitest';
import { vmStatAvailableBytes } from './host-memory';

// verbatim `vm_stat` from an Apple silicon Mac (macOS 27)
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   150850.
Pages active:                                 275005.
Pages inactive:                               261869.
Pages speculative:                             12924.
Pages throttled:                                   0.
Pages wired down:                             158837.
Pages purgeable:                               12025.
"Translation faults":                      925044881.
`;

test('available memory on macOS counts free and inactive pages, and nothing from unreadable output', () => {
  expect(vmStatAvailableBytes(VM_STAT)).toBe((150_850 + 261_869) * 16_384);
  expect(vmStatAvailableBytes('Pages free: 1.\n')).toBeNull();
});
