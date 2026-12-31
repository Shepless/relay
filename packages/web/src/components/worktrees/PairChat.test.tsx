// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../../transport/fake-wire';
import { navigate } from '../../layouts/nav';
import { Work } from '../../screens/Work';
import { BELOW_MD } from '../../ui/use-media-query';

const sessionId = '00000000-0000-4000-8000-000000000201' as SessionId;

afterEach(() => {
  unmountPages();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

test.for([
  { source: 'on entry', fromDiff: false },
  { source: 'from Diff on a phone', fromDiff: true },
])('a worktree link $source loads and highlights an older question', async ({ fromDiff }, { onTestFinished }) => {
  if (fromDiff) vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
  const viewport = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  onTestFinished(() => { height.mockRestore(); viewport.mockRestore(); });
  const path = `#/p/p1/work?view=worktrees&worktree=${sessionId}`;
  const link = `${path}&at=4`;
  window.history.replaceState(null, '', fromDiff ? path : link);
  const screen = renderOnWire(<Work projectId="p1" />);
  await screen.show('worktrees', { workspaces: [{ sessionId, title: 'Update sign-in', state: 'working', branch: 'pair/sign-in', milestoneId: null, sliceId: null, createdAt: 1, handedOffAt: null, discardedAt: null }] });
  await screen.stream('chat', { items: [], more: false, hasMoreBefore: true });
  if (fromDiff) {
    const diff = Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Diff');
    act(() => diff!.click());
    expect(document.querySelector('[aria-label="Chat with the agent"]')).toBeNull();
    act(() => navigate(link));
  }
  expect(screen.calls('chat.transcript')).toContainEqual(expect.objectContaining({ sessionId, around: 4 }));
  expect(window.location.hash).toBe(path);
  const card = { kind: 'question', id: 33, ordinal: 4, turnId: 1, at: 1, streaming: false, title: 'Continue?', questionKind: 'choice', state: 'open', answer: null, options: [] };
  await screen.answer('chat.transcript', { items: [card], more: false, hasMoreAfter: true, hasMoreBefore: false });
  expect(document.querySelector('[data-highlighted]')?.textContent).toContain('Continue?');
});
