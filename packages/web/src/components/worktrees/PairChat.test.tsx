// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES, type SessionId } from '@relay-v3/contract';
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
  await screen.show('worktrees', { workspaces: [{ sessionId, title: 'Update sign-in', state: 'working', branch: 'pair/sign-in', milestoneId: null, sliceId: null, createdAt: 1, handedOffAt: null, lockedForLeadAt: null, discardedAt: null }] });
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

test('a workspace chat lists thinking workflows and runs one into itself, but leaves /abtest to Lead Chat', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.history.replaceState(null, '', `#/p/p1/work?view=worktrees&worktree=${sessionId}`);
  const screen = renderOnWire(<Work projectId="p1" />);
  await screen.show('worktrees', { workspaces: [{ sessionId, title: 'Update sign-in', state: 'working', branch: 'pair/sign-in', milestoneId: null, sliceId: null, createdAt: 1, handedOffAt: null, lockedForLeadAt: null, discardedAt: null }] });
  await screen.answer('chat.item', { chat: { sessionId, title: 'Update sign-in', role: 'pair', state: 'idle', done: false, folder: null, updatedAt: 0 }, options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  await screen.stream('chat', { items: [], more: false });
  const workflows = [DEFAULT_WORKFLOW_TEMPLATES.feature, DEFAULT_WORKFLOW_TEMPLATES.research].map((template) => ({ workflow: { id: `w-${template.slug}`, ...template }, scope: 'global', overridden: false }));
  await screen.show('projectWorkflows', { workflows });
  const box = document.querySelector<HTMLTextAreaElement>('textarea')!;
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.setSelectionRange(text.length, text.length);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const send = () => act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const options = () => Array.from(document.querySelectorAll('[role="option"]'), (option) => option.textContent ?? '');

  type('/');
  expect(options().map((option) => option.split(/[[A-Z]/)[0])).toEqual(['/workflow', '/btw', '/status', '/usage', '/compact']);
  type('/workflow ');
  expect(options()).toEqual([expect.stringContaining(DEFAULT_WORKFLOW_TEMPLATES.research.title)]);
  type('/workflow research Compare sign-in options');
  await send();
  expect(screen.calls('pipeline.runWorkflow')).toEqual([{ slug: 'research', objective: 'Compare sign-in options', sessionId, initiatedBy: 'owner' }]);
  await screen.answer('pipeline.runWorkflow', { runId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' });

  type('/abtest');
  await send();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Use /abtest in Lead Chat.');
  expect(document.querySelector('section[aria-label="A/B test"]')).toBeNull();
});
