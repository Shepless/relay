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
  const title = 'mention-live-buffering-placeholder-in-project-readme';
  expect(formatSliceBranch({ title })).toBe('quick/mention-live-buffering-placeholder-in');
  expect(formatMilestoneBranch({ title, milestoneCode: 'M81', fallbackId: 'x' })).toBe('M81/mention-live-buffering-placeholder-in');
  expect(slugifyBranchText('one two three', 7)).toBe('one-two');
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
  expect(normalizeTicketKey('github', 'I_kwDODKw3uc60')).toBe('i_kwdodkw3uc60');
  expect(normalizeTicketKey('jira', 'EN G/1..x.lock')).toBe('EN-G-1.X');
  expect(formatMilestoneBranch({ milestoneCode: 'M81', epicKey: 'ENG-9', title: 'Names', fallbackId: 'x' })).toBe('ENG-9/names');
  // a ticket equal to the epic is not repeated
  expect(formatSliceBranch({ milestoneCode: 'M81', epicKey: 'ENG-9', ticketKey: 'ENG-9', slicePosition: 1, title: 'Names' })).toBe('ENG-9/01-names');
});

test('branch-name-external-keys: context reads codes, positions and links; the human key beats the work link, pr_fix names nothing', () => {
  const conn = testProject();
  conn.db.exec(`UPDATE milestones SET code = 'M1' WHERE id = 'm1'`);
  for (const id of ['s1', 's2', 's3']) addSlice(conn, id);
  // As GithubActions writes them: a work link keyed by the GitHub node ID (or pr:<n>:<alert>) beside an external link carrying the human key.
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('pair', 'Coder', 'claude', 'open', 1, 1);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('pair', 1);
    INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, milestone_id, updated_at) VALUES
      ('l1', 'github', 'o/r', 'pr_fix', 'pr:5:github_ci', '#5', 'u', 't', 's1', NULL, 1), ('l2', 'jira', 'ENG', 'ticket', 'x', 'eng-3', 'u', 't', 's1', NULL, 2),
      ('l3', 'github', 'o/r', 'issue', 'I_kwDOm9', '#9', 'u', 't', NULL, 'm1', 1),
      ('l4', 'github', 'o/r', 'issue', 'I_kwDOa142', '#142', 'u', 't', 's2', NULL, 50),
      ('l5', 'github', 'o/r', 'pr_fix', 'pr:6:github_review', '#6', 'u', 't', 's3', NULL, 1),
      ('l6', 'github', 'o/r', 'issue', 'I_kwDOp77', '#7', 'u', 't', NULL, NULL, 1);
    INSERT INTO work_links (id, kind, source, namespace, remote_id, request_id, request_digest, slice_id, session_id, created_at) VALUES
      ('w1', 'quick', 'github', 'o/r', 'pr:5:github_ci', 'r1', 'd', 's1', NULL, 0),
      ('w2', 'quick', 'github', 'o/r', 'I_kwDOa142', 'r2', 'd', 's2', NULL, 0),
      ('w3', 'quick', 'github', 'o/r', 'pr:6:github_review', 'r3', 'd', 's3', NULL, 0),
      ('w4', 'pair', 'github', 'o/r', 'I_kwDOp77', 'r4', 'd', NULL, 'pair', 0);`);
  expect(resolveBranchContext(conn, { sliceId: 's1' })).toEqual({
    milestoneId: 'm1', milestoneTitle: 'Engine', milestoneCode: 'M1', epicKey: 'gh-9', slicePosition: 1, ticketKey: 'ENG-3', title: 'Slice s1',
  });
  expect(resolveBranchContext(conn, { milestoneId: 'm1' })).toMatchObject({ title: 'Engine', ticketKey: null, epicKey: 'gh-9' });
  expect(resolveBranchContext(conn, { sliceId: 's2' }).ticketKey).toBe('gh-142');
  expect(resolveBranchContext(conn, { sliceId: 's3' }).ticketKey).toBeNull();
  expect(resolveBranchContext(conn, { sessionId: 'pair' })).toMatchObject({ ticketKey: 'gh-7', milestoneId: null });
  conn.db.exec(`UPDATE work_links SET session_id = NULL, slice_id = 's2' WHERE id = 'w4'; UPDATE work_links SET slice_id = NULL, session_id = 'pair' WHERE id = 'w3'`);
  expect(resolveBranchContext(conn, { sessionId: 'pair' }).ticketKey).toBeNull();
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
