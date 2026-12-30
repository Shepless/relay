import { expect, test } from 'vitest';
import { canOwn, pullOwnState, pullSignals, type PullRow } from './pull-row-model';

const base: Pick<PullRow, 'ownership' | 'ownedBy' | 'blocked' | 'baseBranch'> = { ownership: 'none', ownedBy: null, blocked: null, baseBranch: 'main' };
const name = (id: string) => (id === 'p2' ? 'Storefront Admin' : id);

test('every ownership state reads as one word, and nothing offers to stop owning', () => {
  expect(pullOwnState({ ...base, ownership: 'authored' }, true, name)).toEqual({ kind: 'watching', who: 'Yours' });
  expect(pullOwnState({ ...base, ownership: 'adopted' }, true, name)).toEqual({ kind: 'watching', who: 'Owned' });
  expect(pullOwnState({ ...base, ownership: 'relay' }, true, name)).toEqual({ kind: 'watching', who: 'Relay' });
  expect(pullOwnState(base, true, name)).toEqual({ kind: 'own' });
});

test('block reasons use the mock-up wording and never offer Own', () => {
  const cases = [['fork', 'From a fork'], ['read_only', 'Read-only repo'], ['target_branch', 'From main']] as const;
  for (const [blocked, text] of cases) expect(pullOwnState({ ...base, blocked }, true, name)).toEqual({ kind: 'reason', text });
  const other = pullOwnState({ ...base, blocked: 'other_base', baseBranch: 'release/v2' }, true, name);
  expect(other).toEqual({ kind: 'reason', text: 'Targets release/v2, not main' });
  expect(canOwn(other, true)).toBe(false);
});

test('another project\'s claim is named, with alerts on or off', () => {
  const held = { ...base, blocked: 'owned_elsewhere', ownedBy: 'p2' } as const;
  expect(pullOwnState(held, true, name)).toEqual({ kind: 'elsewhere', project: 'Storefront Admin' });
  expect(pullOwnState(held, false, name)).toEqual({ kind: 'elsewhere', project: 'Storefront Admin' });
});

test('alerts off drops Watching and leaves Own visible but switched off', () => {
  const off = pullOwnState({ ...base, ownership: 'authored' }, false, name);
  expect(off).toEqual({ kind: 'own' });
  expect(canOwn(off, false)).toBe(false);
  expect(canOwn(pullOwnState(base, true, name), true)).toBe(true);
});

test('signals list checks, review and conflicts, and stay silent on a clean merge', () => {
  expect(pullSignals({ checks: 'failing', review: 'changes_requested', conflict: true }).map((s) => s.word)).toEqual(['Checks failing', 'Changes requested', 'Conflicts']);
  expect(pullSignals({ checks: 'none', review: 'none', conflict: null })).toEqual([]);
  expect(pullSignals({ checks: 'pending', review: 'approved', conflict: false }).map((s) => s.tone)).toEqual(['building', 'completed']);
});
