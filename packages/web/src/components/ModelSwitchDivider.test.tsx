// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import type { ModelSwitchItem } from './chat-exchanges';
import { ModelSwitchDivider } from './ModelSwitchDivider';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

const HANDOFF = { beforeTokens: 48_000, carriedTokens: 1_200, droppedTurns: 1, droppedToolCalls: 5, attachedDocs: ['Global rules'], strategy: 'fresh_handoff' as const };
const item = (change: Partial<ModelSwitchItem> = {}): ModelSwitchItem => ({
  kind: 'model_switch', id: 7, ordinal: 7, turnId: null, at: 0, streaming: false, fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: 'gpt-5.5',
  reason: 'you_chose', status: 'switched', ...change,
});

function draw(row: ModelSwitchItem, loadItemBlob: (id: number) => Promise<string> = async () => '') {
  const host = document.body.appendChild(document.createElement('div'));
  act(() => createRoot(host).render(<ModelSwitchDivider item={row} loadItemBlob={loadItemBlob} />));
  const open = () => act(() => host.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click());
  return { host, open };
}

test('an inline summary shows on open without any blob read, with its docs and what was left behind', () => {
  const load = vi.fn(async () => '');
  const { host, open } = draw(item({ handoff: { ...HANDOFF, carriedSummary: 'We were fixing the parser.' } }), load);
  expect(host.querySelector('[data-handoff-carried]')).toBeNull();
  open();
  expect(host.querySelector('[data-handoff-carried]')!.textContent).toContain('We were fixing the parser.');
  expect(host.querySelector('[data-handoff-docs]')!.textContent).toBe('Global rules');
  expect(host.querySelector('[data-handoff-dropped]')!.textContent).toBe('Condensed · left behind1 turn and 5 tool calls · 48k tokens before');
  expect(load).not.toHaveBeenCalled();
});

test('a summary kept in a blob is read once on first open, shows its preview meanwhile, a failure retries, and a refold keeps it', async () => {
  let settle: { resolve: (text: string) => void; reject: (error: Error) => void } = { resolve: () => {}, reject: () => {} };
  const load = vi.fn(() => new Promise<string>((resolve, reject) => (settle = { resolve, reject })));
  const { host, open } = draw(item({ handoff: { ...HANDOFF, handoffBlobHash: 'a'.repeat(64), carriedSummary: 'preview…' } }), load);
  expect(load).not.toHaveBeenCalled();
  open();
  expect(load).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledWith(7);
  expect(host.textContent).toContain('preview…');
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  await act(async () => settle.reject(new Error('gone')));
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  act(() => Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Retry')!.click());
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => settle.resolve('the whole summary'));
  expect(host.querySelector('[data-handoff-carried]')!.textContent).toContain('the whole summary');
  expect(host.textContent).not.toContain('preview…');
  open(); // fold
  open(); // and unfold: the summary is kept, never read again
  expect(host.querySelector('[data-handoff-carried]')!.textContent).toContain('the whole summary');
  expect(load).toHaveBeenCalledTimes(2);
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

test('pending and legacy rows are a plain divider with nothing to open', () => {
  expect(draw(item({ status: 'pending', handoff: { ...HANDOFF, carriedSummary: 'x' } })).host.querySelector('[data-slot="collapsible-trigger"]')).toBeNull();
  const legacy = draw(item());
  expect(legacy.host.querySelector('[data-slot="collapsible-trigger"]')).toBeNull();
  expect(legacy.host.textContent).toBe('opus→gpt-5.5· Switched to gpt-5.5· you chose');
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
