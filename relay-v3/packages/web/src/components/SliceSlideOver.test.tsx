// @vitest-environment jsdom
import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { SliceSlideOver } from './SliceSlideOver';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
type Detail = RpcOutput<'pipeline.slice'>;

const SLICE = '11111111-1111-4111-8111-111111111111' as SliceId;
const REVERTED = '22222222-2222-4222-8222-222222222222' as SliceId;
const PLAN = [
  '## Outcome', '', 'Gates resolve from the slide-over.', '',
  '## Acceptance', '', '- [ ] The gate resolves (proof: tests | id: gate-check)', '',
  '## Tasks', '', '- [ ] Build the card', '- [x] Write the test',
].join('\r\n');

const detail = (over: Partial<Detail> = {}): Detail => ({
  sliceId: SLICE, state: 'active', holdKind: null, holdReason: null, workflowSlug: 'delivery', currentStep: 'build',
  steps: [], checks: [], evidence: [], revisions: [], tasksDone: [1], events: [], more: false, ...over,
});

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** The slide-over open on a fake wire, its plan answered: `show` pushes the slice view, `answer`/`fail` settle a call. */
async function open() {
  const sent: Sent[] = [];
  const opened: SliceId[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <SliceSlideOver projectId="p1" sliceId={SLICE} onClose={() => undefined} onOpenSlice={(id) => void opened.push(id)} />
    </TransportProvider>,
  ));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  let rev = 0;
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const screen = {
    opened,
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    show: (value: Detail) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'slice')?.subId, rev: (rev += 1), view: { name: 'slice', value } }),
  };
  await screen.answer('roadmap.item', { title: 'Gate cards', plan: PLAN });
  return screen;
}

const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).map((each) => each.textContent?.trim() ?? '');
const button = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string) => act(() => button(text).click());
const type = (label: string, text: string) =>
  act(() => {
    const input = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`) as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const actionsOf = () => buttons().filter((text) => ['Build', 'Unqueue', 'Stop', 'Retry', 'Put back', 'Revert'].includes(text));

test('the header offers only what the state allows, and Revert opens the slice it made', async () => {
  const screen = await open();
  expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('Gate cards');
  const shown: [Partial<Detail>, string[]][] = [
    [{ state: 'planned' }, ['Build']],
    [{ state: 'queued' }, ['Unqueue', 'Put back']],
    [{ state: 'active' }, ['Stop', 'Put back']],
    [{ state: 'active', holdKind: 'stopped' }, ['Retry', 'Put back']],
    [{ state: 'completed' }, ['Revert']],
  ];
  const seen: string[][] = [];
  for (const [over] of shown) {
    await screen.show(detail(over));
    seen.push(actionsOf());
  }
  expect(seen).toEqual(shown.map(([, labels]) => labels));

  click('Revert');
  await screen.answer('pipeline.revert', { sliceId: REVERTED });
  expect(screen.calls('pipeline.revert')).toEqual([{ sliceId: SLICE }]);
  expect(screen.opened).toEqual([REVERTED]);

  await screen.show(detail({ state: 'queued' }));
  click('Unqueue');
  expect(screen.calls('pipeline.stop')).toEqual([{ target: 'slice', sliceId: SLICE, unqueue: true }]);
  await screen.fail('pipeline.stop', 'Already running');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Already running');
});

test('a gate needs a note to send back, and each owner hold resolves through its own card without repeating the header', async () => {
  const screen = await open();
  await screen.show(detail({ state: 'awaiting_gate', holdKind: null })); // the runner enters a gate with no hold
  click('Changes needed');
  expect(document.querySelector('textarea[aria-label="Note"]')?.getAttribute('aria-invalid')).toBe('true');
  expect(screen.calls('pipeline.resolve')).toEqual([]);
  type('Note', 'Split the card');
  click('Changes needed');
  await screen.answer('pipeline.resolve', { ok: true });
  click('Approve');
  expect(screen.calls('pipeline.resolve')).toEqual([
    { sliceId: SLICE, of: 'gate', approve: false, note: 'Split the card' },
    { sliceId: SLICE, of: 'gate', approve: true, note: 'Split the card' },
  ]);
  await screen.answer('pipeline.resolve', { ok: true });

  await screen.show(detail({ holdKind: 'owner', holdReason: { code: 'needs_decision', dispatchId: '33333333-3333-4333-8333-333333333333' as never, summary: 'Review disagrees', findings: ['No test'] } }));
  expect(buttons().filter((text) => text === 'Put back')).toHaveLength(1); // the card's settle, not the header's too
  click('Accept as is');
  expect(screen.calls('pipeline.resolve').at(-1)).toEqual({ sliceId: SLICE, of: 'failure', settle: 'accept' });

  await screen.show(detail({
    holdKind: 'owner',
    holdReason: { code: 'no_available_model', workflowSlug: 'delivery', stepName: 'review', stepType: 'review', missingSlots: [{ runner: 'codex', model: 'gpt-5.5', reason: 'signed_out' }] },
  }));
  expect(document.querySelector('section[aria-label="No model is available for review"]')?.textContent).toContain('gpt-5.5');
  expect(document.querySelector('a[href="#/subscriptions"]')).not.toBeNull();
  await screen.answer('pipeline.resolve', { ok: true });
  click('Resume');
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  await screen.answer('pipeline.retry', { ok: true });

  await screen.show(detail({ holdKind: 'owner', holdReason: { code: 'no_cross_family_reviewer', workflowSlug: 'delivery', stepName: 'review', builderFamily: 'claude', configuredCount: 2 } }));
  expect(document.querySelector('section[aria-label="No reviewer outside the claude family for review"]')?.textContent).toContain('2 configured');
  expect(document.querySelector('a[href="#/workflows"]')).not.toBeNull();
});

test('the plan shows check rulings, and a task ticks at once and unticks when the tick is refused', async () => {
  const screen = await open();
  await screen.show(detail({ checks: [{ checkId: 'gate-check', n: 1, status: 'not-met', reason: 'No test yet', evidence: [], ruledBy: 'review', ruledAt: 1 }] }));
  expect(document.querySelector('[data-check="gate-check"]')?.textContent).toBe('The gate resolvesNo test yet');
  const box = (task: string) => document.querySelector(`[role="checkbox"][aria-label="${task}"]`)?.getAttribute('aria-checked');
  expect([box('Build the card'), box('Write the test')]).toEqual(['false', 'true']);

  act(() => (document.querySelector('[aria-label="Build the card"]') as HTMLElement).click());
  expect(box('Build the card')).toBe('true');
  expect(screen.calls('roadmap.tick')).toEqual([{ sliceId: SLICE, task: 0, done: true }]);
  await screen.fail('roadmap.tick', 'Slice has no task 0');
  expect(box('Build the card')).toBe('false');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Slice has no task 0');
});

test('runs and evidence are read when their tab opens, and events page older from the oldest shown, one page at a time', async () => {
  const screen = await open();
  await screen.show(detail({
    steps: [{ name: 'build', type: 'agent', status: 'running' }],
    revisions: [{ n: 1, commit: 'abcdef1234', at: 1, met: 1, total: 2, current: true, outcome: 'changes', outcomeText: null }],
    evidence: [{ id: 1, checkId: 'gate-check', kind: 'tests', result: 'passed', text: 'Gate test passes', files: ['gate.test.ts'], by: 'tests', at: 1, current: true }],
    events: [{ at: 300, kind: 'step', detail: 'build started' }], more: true,
  }));
  expect(screen.calls('pipeline.runs')).toEqual([]);
  click('Runs & Evidence');
  expect(screen.calls('pipeline.runs')).toEqual([{ scope: 'list', sliceId: SLICE }]);
  await screen.answer('pipeline.runs', { runs: [{ runId: '44444444-4444-4444-8444-444444444444', sliceId: SLICE, sessionId: null, step: 'build', status: 'running', startedAt: 1, endedAt: null }], more: false });
  const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? '';
  expect(document.querySelector('[aria-label="Steps"] [data-status="running"]')?.textContent).toBe('build');
  expect(dialog()).toContain('running');
  expect(dialog()).toContain('rev 1 · abcdef1 · 1/2');
  expect(dialog()).toContain('Gate test passes');

  click('Events');
  click('Load older');
  expect(button('Load older').disabled).toBe(true);
  expect(screen.calls('pipeline.slice')).toEqual([{ sliceId: SLICE, before: 300 }]);
  await screen.fail('pipeline.slice', 'Engine away');
  expect(dialog()).toContain('Engine away');
  click('Load older');
  await screen.answer('pipeline.slice', detail({ events: [{ at: 200, kind: 'step', detail: 'queued' }], more: true }));
  expect(dialog()).not.toContain('Engine away');
  click('Load older');
  expect(screen.calls('pipeline.slice').at(-1)).toEqual({ sliceId: SLICE, before: 200 });
  await screen.answer('pipeline.slice', detail({ events: [{ at: 100, kind: 'step', detail: 'planned' }], more: false }));
  expect(Array.from(document.querySelectorAll('[role="dialog"] ol li')).length).toBe(3);
  expect(dialog().indexOf('build started') < dialog().indexOf('queued') && dialog().indexOf('queued') < dialog().indexOf('planned')).toBe(true);
  expect(buttons()).not.toContain('Load older');
});
