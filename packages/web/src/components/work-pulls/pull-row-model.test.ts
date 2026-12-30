import { expect, test } from 'vitest';
import { canOwn, pullOwnState, pullSignals, type PullRow } from './pull-row-model';

const base: Pick<PullRow, 'ownership' | 'ownedBy' | 'blocked' | 'baseBranch'> = { ownership: 'none', ownedBy: null, blocked: null, baseBranch: 'main' };
const names = { mainBranch: 'develop', projectName: (id: string) => (id === 'p2' ? 'Storefront Admin' : id) };

test('every ownership state names its holder, and nothing offers to stop owning', () => {
  expect(pullOwnState({ ...base, ownership: 'authored' }, true, names)).toEqual({ kind: 'held', who: 'Yours', watching: true });
  expect(pullOwnState({ ...base, ownership: 'adopted' }, true, names)).toEqual({ kind: 'held', who: 'Owned', watching: true });
  expect(pullOwnState({ ...base, ownership: 'relay' }, true, names)).toEqual({ kind: 'held', who: 'Relay', watching: true });
  expect(pullOwnState(base, true, names)).toEqual({ kind: 'own' });
});

test('the user\'s own pull request from a fork or into another branch still reads as theirs', () => {
  expect(pullOwnState({ ...base, ownership: 'authored', blocked: 'fork' }, true, names)).toEqual({ kind: 'held', who: 'Yours', watching: true });
  expect(pullOwnState({ ...base, ownership: 'authored', blocked: 'other_base', baseBranch: 'release/v2' }, false, names)).toEqual({ kind: 'held', who: 'Yours', watching: false });
});

test('block reasons use the mock-up wording with the project\'s own main branch, and never offer Own', () => {
  const cases = [['fork', 'From a fork'], ['read_only', 'Read-only repo'], ['target_branch', 'From develop']] as const;
  for (const [blocked, text] of cases) expect(pullOwnState({ ...base, blocked }, true, names)).toEqual({ kind: 'reason', text });
  const other = pullOwnState({ ...base, blocked: 'other_base', baseBranch: 'release/v2' }, true, names);
  expect(other).toEqual({ kind: 'reason', text: 'Targets release/v2, not develop' });
  expect(canOwn(other, true)).toBe(false);
});

test('another project\'s claim is named, with alerts on or off', () => {
  const held = { ...base, blocked: 'owned_elsewhere', ownedBy: 'p2' } as const;
  expect(pullOwnState(held, true, names)).toEqual({ kind: 'elsewhere', project: 'Storefront Admin' });
  expect(pullOwnState(held, false, names)).toEqual({ kind: 'elsewhere', project: 'Storefront Admin' });
});

test('alerts off drops Watching from held rows and leaves a teammate\'s Own visible but switched off', () => {
  expect(pullOwnState({ ...base, ownership: 'relay' }, false, names)).toEqual({ kind: 'held', who: 'Relay', watching: false });
  const off = pullOwnState({ ...base, blocked: 'alerts_off' }, false, names);
  expect(off).toEqual({ kind: 'own' });
  expect(canOwn(off, false)).toBe(false);
  expect(canOwn(pullOwnState(base, true, names), true)).toBe(true);
});

test('signals list checks, review and conflicts, and stay silent on a clean merge', () => {
  expect(pullSignals({ checks: 'failing', review: 'changes_requested', conflict: true }).map((s) => s.word)).toEqual(['Checks failing', 'Changes requested', 'Conflicts']);
  expect(pullSignals({ checks: 'none', review: 'none', conflict: null })).toEqual([]);
  expect(pullSignals({ checks: 'pending', review: 'approved', conflict: false }).map((s) => s.tone)).toEqual(['building', 'completed']);
});
