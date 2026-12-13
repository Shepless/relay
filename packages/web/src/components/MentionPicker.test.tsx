// @vitest-environment jsdom
import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket, type ViewValue } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Composer } from './Composer';
import { mentionSpans, mentionTrigger, withReferences, type Mention } from './composer-trigger';
import { MENTION_SEARCH_MS } from './MentionPicker';
import type { SlashSource } from './SlashCommandMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

const M36 = '11111111-0000-4000-8000-000000000036' as MilestoneId;
const S01 = '00000000-0000-4000-8000-000000000001' as SliceId;
const S02 = '00000000-0000-4000-8000-000000000002' as SliceId;
const milestone: Mention = { kind: 'milestone', milestoneId: M36, code: 'M36', title: 'Lead Chat Power Tools' };
const slice1: Mention = { kind: 'slice', sliceId: S01, milestoneId: M36, code: 'M36/01', title: 'Slash commands' };
const slice2: Mention = { kind: 'slice', sliceId: S02, milestoneId: M36, code: 'M36/02', title: 'Mention pills' };

const roots: Root[] = [];
afterEach(() => {
  vi.useRealTimers();
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

test('an @ opens only at the start or after a space and closes at a space; a label is found only as a whole code', () => {
  expect(mentionTrigger('see @M36/0', 10)).toEqual({ query: 'M36/0', from: 4, to: 10 });
  expect(mentionTrigger('@', 1)).toEqual({ query: '', from: 0, to: 1 });
  expect(mentionTrigger('mail a@b.c', 10)).toBeNull();
  expect(mentionTrigger('@M36 done', 9)).toBeNull();
  expect(mentionSpans('@M36/01 then @M36, not @M360', [milestone, slice1])).toEqual([
    { mention: slice1, label: '@M36/01' }, ' then ', { mention: milestone, label: '@M36' }, ', not @M360',
  ]);
});

/** The composer on a fake wire, searching with `search`; `scope` pushes the rows' live `roadmapScope`. */
function mount(search: (query: string) => Promise<readonly Mention[]>, slash?: SlashSource) {
  const sent: { readonly type: string; readonly subId?: string }[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as { type: string }), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const onSend = vi.fn(async () => undefined);
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <Composer running={false} onSend={onSend} onStop={() => {}} upload={vi.fn()} picker={null} queued={null} meter={null} chat={null} savedDraft={null} onDraft={() => {}} history={[]} mentionSource={{ projectId: 'p1', search }} {...(slash === undefined ? {} : { slash })} />
      </TooltipProvider>
    </TransportProvider>,
  ));
  const box = document.querySelector('textarea')!;
  return {
    box,
    onSend,
    type(text: string) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
        box.dispatchEvent(new Event('input', { bubbles: true }));
      });
    },
    press: (key: string) => act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))),
    settle: () => act(async () => void vi.advanceTimersByTime(MENTION_SEARCH_MS)),
    scope: (value: ViewValue<'roadmapScope'>) =>
      act(async () => events?.message(JSON.stringify({ type: 'view.patch', subId: sent.filter((m) => m.type === 'view.sub').at(-1)?.subId, rev: 1, view: { name: 'roadmapScope', value } }))),
  };
}

const options = () => Array.from(document.querySelectorAll('[role="option"]'));
const listbox = () => document.querySelector('[role="listbox"]');

test('typing @ searches once typing rests, lists milestones then slices with live status and work type, and the keys move, insert and close', async () => {
  vi.useFakeTimers();
  const search = vi.fn(async () => [slice1, milestone, slice2]);
  const composer = mount(search);
  composer.type('Look at @M3');
  composer.type('Look at @M36');
  expect(search).not.toHaveBeenCalled();
  expect(document.querySelector('[role="status"][aria-busy="true"]')?.textContent).toContain('Searching');
  await composer.settle();
  expect(search).toHaveBeenCalledOnce();
  expect(search).toHaveBeenCalledWith('M36');

  expect(Array.from(document.querySelectorAll('[role="group"]')).map((group) => group.getAttribute('aria-label'))).toEqual(['Milestones', 'Slices']);
  expect(options().map((option) => option.textContent)).toEqual(['M36Lead Chat Power Tools', 'M36/01Slash commands', 'M36/02Mention pills']);
  expect(composer.box.getAttribute('aria-activedescendant')).toBe(options()[0]!.id);

  await composer.scope({
    milestones: [{ milestoneId: M36, code: 'M36', title: milestone.title, position: 1, status: 'active', stateCounts: { total: 2, planned: 1, queued: 0, active: 1, waitingOwner: 0, stopped: 0, held: 0, completed: 0, released: 0 } }],
    slices: [{
      sliceId: S01, milestoneId: M36, position: 1, title: slice1.title, state: 'active', hold: null, nextRetryAt: null, workflowSlug: 'bugfix', currentStep: 'build',
      outcome: '', steps: [], checks: { met: 0, total: 0 }, timing: { createdAt: 0, startedAt: 0, endedAt: null, mergeMs: null, currentStepStartedAt: 0 },
    }],
  });
  // the milestone's and the slice's status are the Relay tones, each named by its word (a dot below `sm`, the badge from it)
  const toned = (index: number) => Array.from(options()[index]!.querySelectorAll('[data-tone]')).map((each) => [each.getAttribute('data-tone'), each.textContent]);
  expect(toned(0)).toEqual([['building', ''], ['building', 'Active']]);
  expect(options()[0]!.querySelectorAll('[role="img"][aria-label="Active"]')).toHaveLength(1);
  expect(options()[1]!.querySelector('[data-work-type="bugfix"]')?.textContent).toBe('Bug fix');
  expect(toned(1)).toEqual([['building', ''], ['building', 'Running']]);
  // codes are numbers, not code; a row is a finger tall on a phone, and the group labels are overlines
  expect(document.querySelector('[role="listbox"] .font-mono')).toBeNull();
  expect(Array.from(options()[0]!.classList)).toEqual(expect.arrayContaining(['min-h-11', 'sm:min-h-9']));
  expect(document.querySelector('[role="group"] > div')?.className).toContain('relay-overline');

  composer.press('ArrowDown');
  composer.press('ArrowDown');
  composer.press('ArrowDown');
  expect(options()[0]!.getAttribute('aria-selected')).toBe('true'); // wraps from the last row
  composer.press('ArrowUp');
  composer.press('Tab');
  expect(composer.box.value).toBe('Look at @M36/02 ');
  expect(listbox()).toBeNull();
  expect(document.querySelector('mark[data-mention]')?.textContent).toBe('@M36/02');

  composer.type('Look at @M36/02 and @');
  await composer.settle();
  composer.press('Escape');
  expect(listbox()).toBeNull();
  composer.type('Look at @M36/02 and @M'); // closed for this @ until it is gone
  expect(listbox()).toBeNull();
  composer.press('Enter');
  await act(async () => {});
  expect(composer.onSend).toHaveBeenCalledWith('Look at @M36/02 and @M', [], false, [slice2]);
});

test('a failed search says so with Retry, and an empty one says what to try', async () => {
  vi.useFakeTimers();
  const search = vi.fn<(query: string) => Promise<readonly Mention[]>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
  const composer = mount(search);
  composer.type('@zz');
  await composer.settle();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t search the roadmap.');
  act(() => (document.querySelector('[role="alert"] button') as HTMLButtonElement).click());
  await composer.settle();
  expect(search).toHaveBeenCalledTimes(2);
  expect(document.querySelector('[role="status"]')?.textContent).toContain('No milestone or slice matches');
  composer.press('Enter'); // nothing to pick: Enter sends what is typed
  await act(async () => {});
  expect(composer.onSend).toHaveBeenCalledWith('@zz', [], false, []);
});

test('a /workflow brief runs with the mentions it still names, and carries their ids and titles; with none it is unchanged', async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => undefined);
  const composer = mount(async () => [milestone, slice1], { playbooks: [], run });
  composer.type('/workflow research Design @M36/01 and @');
  await composer.settle();
  composer.press('Enter'); // picks the first row: @M36
  composer.type('/workflow research Design @M36/01 and @M36 now');
  composer.press('Enter');
  await act(async () => {});
  expect(run).toHaveBeenCalledWith({ name: 'workflow', slug: 'research', objective: 'Design @M36/01 and @M36 now' }, [milestone]);

  expect(withReferences('Design it', [])).toBe('Design it');
  expect(withReferences('Design @M36 and @M36/01', [milestone, slice1])).toBe(
    `Design @M36 and @M36/01\n\nReferenced roadmap items:\n- milestone M36 "Lead Chat Power Tools": ${M36}\n- slice M36/01 "Slash commands": ${S01}`,
  );
});
