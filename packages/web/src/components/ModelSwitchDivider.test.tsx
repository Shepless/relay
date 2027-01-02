// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import type { ModelSwitchItem } from './chat-exchanges';
import { ModelSwitchDivider } from './ModelSwitchDivider';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { document.body.innerHTML = ''; });
const HANDOFF = { beforeTokens: 48_000, carriedTokens: 1_200, droppedTurns: 1, droppedToolCalls: 5, attachedDocs: ['Global rules'], strategy: 'fresh_handoff' as const };
const item = (change: Partial<ModelSwitchItem> = {}): ModelSwitchItem => ({
  kind: 'model_switch', id: 7, ordinal: 7, turnId: null, at: 0, streaming: false, fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: 'gpt-5.5',
  reason: 'you_chose', status: 'switched', ...change,
});
function draw(row: ModelSwitchItem, loadItemBlob: (id: number) => Promise<string> = async () => '', openRecord: ((path: string) => void) | null = null) {
  const host = document.body.appendChild(document.createElement('div'));
  act(() => createRoot(host).render(<ModelSwitchDivider item={row} loadItemBlob={loadItemBlob} openRecord={openRecord} />));
  const open = () => act(() => host.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click());
  return { host, open };
}
test('a summary kept in a blob is read once on first open, shows its preview meanwhile, a failure retries, and a refold keeps it', async () => {
  let settle: { resolve: (text: string) => void; reject: (error: Error) => void } = { resolve: () => {}, reject: () => {} };
  const load = vi.fn(() => new Promise<string>((resolve, reject) => (settle = { resolve, reject })));
  const { host, open } = draw(item({ handoff: { ...HANDOFF, handoffBlobHash: 'a'.repeat(64), carriedSummary: 'preview…' } }), load);
  expect(load).not.toHaveBeenCalled();
  open();
  expect(load).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledWith(7);
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  await act(async () => settle.reject(new Error('gone')));
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  act(() => Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Try again')!.click());
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => settle.resolve('the whole summary'));
  open(); // fold
  open(); // and unfold: the summary is kept, never read again
  expect(load).toHaveBeenCalledTimes(2);
});

test('a compaction under way is a live pill with a spinner, which settles into a plain line', () => {
  const pending = draw(item({ reason: 'compacted', status: 'pending', streaming: true })).host;
  expect(pending.querySelector('[data-model-switch="pending"]')?.textContent).toBe('Compacting conversation…');
  expect(pending.querySelector('[class~="rounded-full"] [class~="motion-safe:animate-spin"]')).not.toBeNull();
  const done = draw(item({ reason: 'compacted' })).host;
  expect(done.textContent).toBe('Compacted');
  expect(done.querySelector('[class~="rounded-full"]')).toBeNull();
});

test.each([
  ['native_compact', 'Compacted by the model itself'],
  ['same_provider_switch', 'Same provider, context kept'],
  ['fresh_handoff', 'Fresh session with a handoff summary'],
] as const)('a %s handoff names its strategy', (strategy, words) => {
  const { host, open } = draw(item({ handoff: { ...HANDOFF, strategy, carriedSummary: 'x' } }));
  open();
  expect(host.textContent).toContain(words);
});
test('a read that outlives its row never settles into the next one, which reads its own blob', async () => {
  const pending = new Map<number, (text: string) => void>();
  const load = vi.fn((id: number) => new Promise<string>((resolve) => pending.set(id, resolve)));
  const row = (id: number) => item({ id, handoff: { ...HANDOFF, handoffBlobHash: String(id).repeat(64), carriedSummary: `preview ${id}` } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const show = (id: number) => act(() => root.render(<ModelSwitchDivider item={row(id)} loadItemBlob={load} />));
  const toggle = () => act(() => host.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click());
  show(1);
  toggle();
  show(2); // the row's key changes while row 1's blob is still loading
  await act(async () => pending.get(1)!('summary of 1'));
  expect(host.textContent).not.toContain('summary of 1');
  toggle(); // fold
  toggle(); // unfold: row 2 is still unread, so it reads its own blob
  expect(load.mock.calls).toEqual([[1], [2]]);
  await act(async () => pending.get(2)!('summary of 2'));
  expect(host.querySelector('[data-handoff-carried]')!.textContent).toContain('summary of 2');
});

test('a switch divider formats model names with raw slug tooltips', () => {
  const { host } = draw(item());
  expect(host.querySelector('[title="opus"]')?.textContent).toBe('Opus');
  expect(host.querySelector('[title="gpt-5.5"]')?.textContent).toBe('GPT-5.5');
  expect(host.textContent).toContain('Switched to GPT-5.5');
});

test('handoff docs open as records while rules stay plain labels', () => {
  const openRecord = vi.fn();
  const { host, open } = draw(item({ handoff: { ...HANDOFF, attachedDocs: ['Global rules', 'docs/house.md'] } }), undefined, openRecord);
  open();
  const docs = host.querySelector('[data-handoff-docs]');
  expect(docs?.querySelector('li')?.textContent).toBe('Global rules');
  const buttons = docs?.querySelectorAll('button');
  expect(buttons).toHaveLength(1);
  act(() => buttons?.[0]?.click());
  expect(openRecord).toHaveBeenCalledWith('docs/house.md');
});
