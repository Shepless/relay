import { afterEach, beforeEach, expect, test } from 'vitest';
import { addSlice, testProject } from '../pipeline/fixture';
import { formatMilestoneBranch, formatPairBranch, formatSliceBranch, normalizeTicketKey, pickAvailableBranch, resolveBranchContext, slugifyBranchText } from './branch-name';
import { sh, tempRepo } from './fixture';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const validRef = (name: string): boolean => {
  try {
    sh(repo.repo, 'check-ref-format', '--branch', name);
    return true;
  } catch {
    return false;
  }
};

test('branch-name-formatting: every kind of work gets a clean, valid, unprefixed name', () => {
  expect(slugifyBranchText('  Fïx the *Login*… page.lock ')).toBe('fix-the-login-page');
  expect(slugifyBranchText('日本語')).toBe('work');
  expect(slugifyBranchText('a'.repeat(60)).length).toBe(40);
  const names = [
    formatMilestoneBranch({ milestoneCode: 'M81', title: 'M81: Branch names', fallbackId: 'abcdef123456' }),
    formatMilestoneBranch({ title: 'Branch names', fallbackId: 'abcdef123456' }),
    formatSliceBranch({ milestoneCode: 'M81', slicePosition: 3, title: 'Add builder' }),
    formatSliceBranch({ milestoneCode: 'M81', ticketKey: 'ENG-142', title: 'ENG-142: Add builder' }),
    formatSliceBranch({ ticketKey: 'gh-7', title: 'Fix: ..bad~name^?' }),
    formatSliceBranch({ title: 'Tidy the docs' }),
    formatPairBranch({ milestoneCode: 'M81', slicePosition: 2, title: 'Talk', sessionId: 's' }),
    formatPairBranch({ milestoneCode: 'M81', title: 'Talk', sessionId: 's' }),
    formatPairBranch({ ticketKey: 'ENG-1', title: 'Talk', sessionId: 's' }),
    formatPairBranch({ title: '', sessionId: 'abcdef123456' }),
    formatPairBranch({ title: 'Explore ideas', sessionId: 's' }),
  ];
  expect(names).toEqual([
    'M81/branch-names', 'milestone-abcdef12/branch-names', 'M81/03-add-builder', 'M81/ENG-142/add-builder',
    'gh-7/fix-bad-name', 'quick/tidy-the-docs', 'M81/02-talk', 'M81/talk', 'ENG-1/talk', 'pair/abcdef12', 'pair/explore-ideas',
  ]);
  for (const name of names) expect(validRef(name), name).toBe(true);
});

test('branch-name-external-keys: the epic beats the code, Jira stays upper case, GitHub drops the hash', () => {
  expect(normalizeTicketKey('jira', 'eng-142')).toBe('ENG-142');
  expect(normalizeTicketKey('github', '#142')).toBe('gh-142');
  expect(normalizeTicketKey('github', 'acme/app#142')).toBe('gh-142');
  expect(normalizeTicketKey('github', '142')).toBe('gh-142');
  expect(normalizeTicketKey('jira', 'EN G/1..x.lock')).toBe('EN-G-1.X');
  expect(formatMilestoneBranch({ milestoneCode: 'M81', epicKey: 'ENG-9', title: 'Names', fallbackId: 'x' })).toBe('ENG-9/names');
  // a ticket equal to the epic is not repeated
  expect(formatSliceBranch({ milestoneCode: 'M81', epicKey: 'ENG-9', ticketKey: 'ENG-9', slicePosition: 1, title: 'Names' })).toBe('ENG-9/01-names');
});

test('branch-name-formatting: context reads codes, positions and links, ignoring pr_fix', () => {
  const conn = testProject();
  conn.db.exec(`UPDATE milestones SET code = 'M1' WHERE id = 'm1'`);
  addSlice(conn, 's1');
  conn.db.exec(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, updated_at)
      VALUES ('l1', 'github', 'o/r', 'pr_fix', '5', '#5', 'u', 't', 's1', 1), ('l2', 'jira', 'ENG', 'ticket', 'x', 'eng-3', 'u', 't', 's1', 2);
    INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, milestone_id, updated_at)
      VALUES ('l3', 'github', 'o/r', 'issue', '9', '#9', 'u', 't', 'm1', 1);`);
  expect(resolveBranchContext(conn, { sliceId: 's1' })).toEqual({
    milestoneId: 'm1', milestoneTitle: 'Engine', milestoneCode: 'M1', epicKey: 'gh-9', slicePosition: 1, ticketKey: 'ENG-3', title: 'Slice s1',
  });
  expect(resolveBranchContext(conn, { milestoneId: 'm1' })).toMatchObject({ title: 'Engine', ticketKey: null, epicKey: 'gh-9' });
});

test('branch-name-collision-safe: exact and directory-versus-file clashes get numeric suffixes', async () => {
  expect(await pickAvailableBranch(repo.repo, 'M1/fresh')).toBe('M1/fresh');
  sh(repo.repo, 'branch', 'M1/work');
  sh(repo.repo, 'branch', 'M1/dir/inner');
  expect(await pickAvailableBranch(repo.repo, 'M1/work')).toBe('M1/work-2');
  expect(await pickAvailableBranch(repo.repo, 'M1/dir')).toBe('M1/dir-2');
  expect(await pickAvailableBranch(repo.repo, 'M1/work/sub')).toBe('M1/work-2/sub');
  expect(await pickAvailableBranch(repo.repo, 'M1/work', ['M1/work-2', 'M1/work-3'])).toBe('M1/work-4');
});
