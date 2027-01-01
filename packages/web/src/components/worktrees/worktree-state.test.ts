import { expect, test } from 'vitest';
import type { QuickTask } from '../quick-task-state';
import { deriveWorkspaceTitle, groupWorkspaces, handOffBlocker, handOffWords, progressOf, replyOf, slotLine, targetOf } from './worktree-state';

const turns = (...states: ('running' | 'done' | 'stopped')[]) => new Map(states.map((state, index) => [index + 1, { state }] as const));
// a message waiting for a chat slot streams only in `queued` (the engine sends no turnMeta for a turn with no items)
const QUEUED = [{ turnId: 3, text: 'Also sort by name', attachments: [], mentions: [], at: 5, steer: false }];

test('a running turn means the agent works, queued messages with nothing running mean it waits for a free slot, and the line and hand-off reason follow', () => {
  expect(replyOf(turns('done', 'running'), QUEUED)).toBe('working');
  expect(replyOf(turns('done', 'stopped'), QUEUED)).toBe('waiting');
  expect(replyOf(turns('done'), [])).toBe('idle');
  expect(slotLine('waiting')).toBe('Waiting for a free slot');
  expect(handOffBlocker('working', 3)).toBe('You can hand off when it finishes');
  expect(handOffBlocker('waiting', 3)).toContain('slot');
  expect(handOffBlocker('idle', 0)).toBe('Nothing to hand off yet');
  expect(handOffBlocker('idle', null)).toBe('Reading the changes…');
  expect(handOffBlocker('idle', 3)).toBeNull();
});

test('pull-request delivery, and milestone-branch delivery outside a milestone, open a pull request; the rest merge into the target branch', () => {
  const settings = (deliveryMode: 'direct' | 'pull_request' | 'milestone_branch', targetBranch?: string) =>
    ({ settings: { deliveryMode, ...(targetBranch === undefined ? {} : { targetBranch }) }, status: { checkoutBranch: 'master' } }) as never;
  expect(handOffWords(targetOf(settings('pull_request', 'trunk'), null)).lands).toBe('Opens a pull request into trunk');
  expect(handOffWords(targetOf(settings('direct', 'main'), null)).lands).toBe('Merges into main');
  expect(handOffWords(targetOf(settings('milestone_branch', 'main'), null)).lands).toBe('Opens a pull request into main');
  expect(handOffWords(targetOf(settings('milestone_branch', 'main'), 'm1')).done).toBe('Merged into main');
  expect(targetOf(settings('direct'), null).branch).toBe('master');
});

const task = (over: Partial<QuickTask>) => ({ state: 'active', hold: null, nextRetryAt: null, currentStep: 'review', prState: null, prUrl: null, ...over }) as QuickTask;

test('hand-off progress follows the made slice: locked at once, then review, then merged; a hold says what it needs', () => {
  const words = handOffWords({ pullRequest: false, branch: 'main' });
  expect(progressOf(undefined, words).steps.map((step) => step.state)).toEqual(['done', 'now', 'next']);
  expect(progressOf(task({}), words).note).toBe('review');
  expect(progressOf(task({ hold: { code: 'needs_decision', reason: 'Pick one', since: 1 } }), words).note).toBe('Needs decision: Pick one');
  expect(progressOf(task({ state: 'completed' }), words)).toMatchObject({ merged: true, note: 'Merged into main' });
});

test('a pull-request hand-off reads opened, with its link, until the pull request itself merges', () => {
  const words = handOffWords({ pullRequest: true, branch: 'main' });
  const opened = progressOf(task({ state: 'completed', prState: 'open', prUrl: 'https://github.com/o/r/pull/7' }), words);
  expect(opened).toMatchObject({ merged: false, note: 'Pull request opened', prUrl: 'https://github.com/o/r/pull/7' });
  expect(opened.steps.map((step) => step.state)).toEqual(['done', 'done', 'done', 'now']);
  expect(progressOf(task({ state: 'completed', prState: 'merged' }), words)).toMatchObject({ merged: true, note: 'Pull request merged', prUrl: null });
  const ws = { sessionId: 's', state: 'handed_off', sliceId: 'x' } as never;
  expect(groupWorkspaces([ws], [task({ sliceId: 'x' as never, state: 'completed', prState: 'open' })]).merged).toHaveLength(0);
  expect(groupWorkspaces([ws], [task({ sliceId: 'x' as never, state: 'completed', prState: 'merged' })]).merged).toHaveLength(1);
});

test('a new workspace takes the typed name, else a short plain first sentence of the prompt cut on a word', () => {
  expect(deriveWorkspaceTitle('## Fix the sign-in page', '  Sign-in  ')).toBe('Sign-in');
  expect(deriveWorkspaceTitle('\n## **Fix** the [sign-in](https://x.dev) `page`.\n\nThen much more detail.', ' ')).toBe('Fix the sign-in page');
  const long = deriveWorkspaceTitle('Rework the release list so that every entry is sorted by date and grouped by month');
  expect(long).toBe('Rework the release list so that every entry is sorted…');
});

test.each([
  '1. Fix the login page\n2. Add tests',
  '1) Fix the login page',
  '- Fix the login page\n- Add tests',
  '* **Fix** the login page',
  '- [ ] Fix the login page',
  '## 1. Fix the login page',
  '**1. Fix the login page**',
  '**1.** Fix the login page',
  '1.\nFix the login page',
])('a prompt written as a list is named after its first item, without the marker: %j', (prompt) => {
  expect(deriveWorkspaceTitle(prompt)).toBe('Fix the login page');
});

test('numbers and dashes that are not list markers stay in the derived title', () => {
  expect(deriveWorkspaceTitle('2.5 second delay on sign-in')).toBe('2.5 second delay on sign-in');
  expect(deriveWorkspaceTitle('**Fix** the login page')).toBe('Fix the login page');
  expect(deriveWorkspaceTitle('--verbose prints nothing')).toBe('--verbose prints nothing');
});
