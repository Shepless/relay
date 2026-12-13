// @vitest-environment jsdom
import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { BELOW_MD } from '../ui/use-media-query';
import { indexOf, type Milestone, type Plan } from './WorkBoard';
import { NO_FILTER } from './WorkFilters';
import { WorkRoadmap } from './WorkRoadmap';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
type Slice = Milestone['slices'][number];
const MILESTONE = '00000000-0000-4000-8000-000000000100' as MilestoneId;
const slice = (n: number, over: Partial<Slice> = {}): Slice => ({
  sliceId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as SliceId, title: `Slice ${n}`, state: 'completed', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [], ...over,
});
const milestone = (over: Partial<Milestone>, slices: Slice[] = []): Milestone => ({ milestoneId: MILESTONE, code: 'M6', title: 'Work screen', purpose: '', status: 'active', slices, ...over });

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/** The roadmap on a fake wire, on a desktop or a 390px phone drilled into the milestone; release settings, when read, are answered (or refused). */
async function show(chosen: Milestone, phone: boolean, mode: 'direct' | 'pull_request' | Error = 'direct') {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: phone && query === BELOW_MD, addEventListener() {}, removeEventListener() {} }));
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), { frames: { request: () => 1, cancel: () => undefined }, timer: () => () => undefined });
  act(() => events?.opened());
  const plan: Plan = { milestones: [chosen] };
  const none = { busy: false, archive: () => undefined, unarchive: () => undefined } as never;
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <WorkRoadmap projectId="p1" plan={plan} index={indexOf(plan)} onOpen={() => undefined} initialMilestoneId={MILESTONE} highlightSliceIds={new Set()} highlightMilestoneIds={new Set()} onClearHighlight={() => undefined}
          filter={NO_FILTER} onFilter={() => undefined} archived={{ plan: null, error: null, reload: () => undefined }} changes={none} toolbar={null} filterButton={null} drilled={phone ? chosen : undefined} onDrill={() => undefined} backTo="#/p1/work" />
      </TooltipProvider>
    </TransportProvider>,
  ));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const reply = {
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    calls: (name: string) => named(name).map((message) => message.call?.input),
  };
  if (reply.calls('release.settings').length > 0) {
    await (mode instanceof Error ? reply.fail('release.settings', mode.message) : reply.answer('release.settings', { settings: { targetBranch: 'main', milestoneMergeMode: mode } }));
  }
  return reply;
}

const prBadges = () => Array.from(document.querySelectorAll<HTMLAnchorElement>('a[data-pr-state]'), (link) => `${link.textContent}|${link.getAttribute('data-pr-state')}|${link.getAttribute('href')}`);
const landButton = () => Array.from(document.querySelectorAll('button')).find((each) => /^(Merge to|Open combined)/.test(each.textContent ?? ''));

test.each([['desktop', false], ['390px phone', true]])('a slice row on a %s links its pull request as a badge toned by where it stands', async (_name, phone) => {
  await show(milestone({}, [slice(1, { prNumber: 41, prUrl: 'https://gh/pull/41', prState: 'open' }), slice(2, { prNumber: 42, prUrl: 'https://gh/pull/42', prState: 'merged' }), slice(3, { prNumber: 43, prUrl: 'https://gh/pull/43', prState: 'closed' }), slice(4)]), phone);
  expect(prBadges()).toEqual(['PR #41|open|https://gh/pull/41', 'PR #42|merged|https://gh/pull/42', 'PR #43|closed|https://gh/pull/43']);
  // a row with neither counts nor a pull request draws no dangling separator after its type
  const bare = document.querySelector(`[data-slice="${slice(4).sliceId}"]`);
  expect(bare?.textContent).not.toMatch(/·\s*$/u);
  expect(bare?.textContent).not.toContain('Feature ·');
});

test('a milestone without a branch reads no release settings, and an unreadable setting is shown rather than hiding the action silently', async () => {
  const plain = await show(milestone({}), false);
  expect(plain.calls('release.settings')).toEqual([]);
  act(() => void roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  await show(milestone({ branchName: 'relay/milestone-m6' }), false, new Error('Settings unavailable'));
  expect(landButton()).toBeUndefined();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Settings unavailable');
});

test.each([['desktop', false], ['390px phone', true]])('a milestone branch on a %s shows its pill and Preview link and merges to the target, refusals inline', async (_name, phone) => {
  const reply = await show(milestone({ branchName: 'relay/milestone-m6' }), phone);
  expect(document.body.textContent).toContain('relay/milestone-m6');
  expect(document.querySelector('a[href$="/preview"]')?.textContent).toBe('Preview');
  expect(landButton()?.textContent).toBe('Merge to main');
  act(() => (landButton() as HTMLElement).click());
  expect(reply.calls('release.landMilestone')).toEqual([{ milestoneId: MILESTONE }]);
  await reply.fail('release.landMilestone', 'Slices are still unfinished');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Slices are still unfinished');
});

test('a pull-request milestone offers the combined PR, and once it is open shows its badge instead of the action', async () => {
  await show(milestone({ branchName: 'relay/milestone-m6' }), false, 'pull_request');
  expect(landButton()?.textContent).toBe('Open combined PR');
  act(() => void roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  await show(milestone({ branchName: 'relay/milestone-m6', prNumber: 9, prUrl: 'https://gh/pull/9', prState: 'open' }), false, 'pull_request');
  expect(prBadges()).toEqual(['PR #9|open|https://gh/pull/9']);
  expect(landButton()).toBeUndefined();
});

test('a closed combined PR keeps its badge and offers the land action again, as the branch is still unlanded', async () => {
  await show(milestone({ branchName: 'relay/milestone-m6', prNumber: 9, prUrl: 'https://gh/pull/9', prState: 'closed' }), false, 'pull_request');
  expect(prBadges()).toEqual(['PR #9|closed|https://gh/pull/9']);
  expect(landButton()?.textContent).toBe('Open combined PR');
});
