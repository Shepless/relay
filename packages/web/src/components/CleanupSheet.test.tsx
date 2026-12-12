// @vitest-environment jsdom
import type { RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { CleanupSheet } from './CleanupSheet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view

type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };

const PREVIEW: RpcOutput<'files.cleanup'> = {
  buckets: {
    unlinkedScreenshots: { count: 42, bytes: 3_984_588 },
    unlinkedUploads14d: { count: 19, bytes: 2_202_009 },
    unlinkedReportsDesigns: { count: 12, bytes: 419_430 },
    archivedMilestoneFiles: { count: 8, bytes: 1_258_291 },
  },
  retentionDays: 30,
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

function renderSheet() {
  const sent: Sent[] = [];
  const onClose = vi.fn();
  const onCleaned = vi.fn();
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><CleanupSheet projectId="p1" onClose={onClose} onCleaned={onCleaned} /></TooltipProvider></TransportProvider>));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return {
    onClose,
    onCleaned,
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
  };
}

const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const buttonIn = (text: string) => {
  const found = Array.from(sheet().querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(text));
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string) => act(() => buttonIn(text).click());
const boxes = () => Array.from(sheet().querySelectorAll<HTMLElement>('[role="checkbox"]'));
const ticked = () => boxes().map((box) => box.getAttribute('aria-checked') === 'true');
const deleteLabel = () => sheet().querySelector('footer button:last-child')?.textContent;
const pickWindow = (text: string) => {
  const select = sheet().querySelector<HTMLElement>('[role="combobox"][aria-label="Auto-clean after"]') as HTMLElement;
  act(() => void select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === text) as HTMLElement).click());
};

test('it counts each bucket, starts with the throwaway ones chosen, totals the choice on Delete and says what is protected', async () => {
  const screen = renderSheet();
  expect(screen.calls('files.cleanup')).toEqual([{ op: 'preview' }]);
  expect(sheet().querySelector('[role="status"]')).not.toBeNull();
  await screen.answer('files.cleanup', PREVIEW);
  expect(sheet().textContent).toContain('Unlinked QA screenshots42 files · 3.8 MB');
  expect(sheet().textContent).toContain('Unlinked uploads older than 14 days19 files · 2.1 MB');
  expect(sheet().textContent).toContain('Unlinked reports & designs12 files · 410 KB');
  expect(sheet().textContent).toContain('Files from archived milestones8 files · 1.2 MB');
  expect(sheet().textContent).toContain('Living Docs and files attached to active milestones or slices are never included.');
  expect(ticked()).toEqual([true, true, false, false]);
  expect(deleteLabel()).toBe('Delete selected · 61 files · 5.9 MB');

  act(() => boxes()[3]?.click());
  expect(deleteLabel()).toBe('Delete selected · 69 files · 7.1 MB');
  act(() => boxes().forEach((box) => box.getAttribute('aria-checked') === 'true' && box.click()));
  expect((buttonIn('Delete selected') as HTMLButtonElement).disabled).toBe(true);
});

test('a bucket with nothing in it starts unchosen; a failed read says why and Retry reads again', async () => {
  const screen = renderSheet();
  await screen.fail('files.cleanup', 'engine asleep');
  expect(sheet().querySelector('[role="alert"]')?.textContent).toContain('Could not read: engine asleep');
  click('Retry');
  expect(screen.calls('files.cleanup')).toEqual([{ op: 'preview' }, { op: 'preview' }]);
  await screen.answer('files.cleanup', { ...PREVIEW, buckets: { ...PREVIEW.buckets, unlinkedScreenshots: { count: 0, bytes: 0 } } });
  expect(ticked()).toEqual([false, true, false, false]);
  expect(sheet().textContent).toContain('0 files · 0 B');
});

test('Delete runs only the chosen buckets, then reloads the files and closes; a refusal says why and keeps the sheet', async () => {
  const screen = renderSheet();
  await screen.answer('files.cleanup', PREVIEW);
  act(() => boxes()[2]?.click());
  click('Delete selected');
  expect(screen.calls('files.cleanup').at(-1)).toEqual({ op: 'run', buckets: ['unlinkedScreenshots', 'unlinkedUploads14d', 'unlinkedReportsDesigns'] });
  await screen.fail('files.cleanup', 'disk busy');
  expect(sheet().querySelector('[role="alert"]')?.textContent).toBe('Not deleted: disk busy');
  expect(screen.onCleaned).not.toHaveBeenCalled();

  click('Delete selected');
  await screen.answer('files.cleanup', { ...PREVIEW, deleted: 73, freedBytes: 6_605_827 });
  expect(screen.onCleaned).toHaveBeenCalledTimes(1);
  expect(screen.onClose).toHaveBeenCalledTimes(1);
});

test('Auto-clean shows the saved window and saves each choice at once, Never as off; a refusal keeps the saved one', async () => {
  const screen = renderSheet();
  await screen.answer('files.cleanup', PREVIEW);
  expect(sheet().querySelector('[aria-label="Auto-clean after"]')?.textContent).toBe('30 days');
  pickWindow('90 days');
  expect(screen.calls('files.settings')).toEqual([{ op: 'set', retentionDays: 90 }]);
  await screen.answer('files.settings', { retentionDays: 90 });
  expect(sheet().querySelector('[aria-label="Auto-clean after"]')?.textContent).toBe('90 days');

  pickWindow('Never');
  await screen.fail('files.settings', 'locked');
  expect(sheet().textContent).toContain('Not saved: locked');
  expect(sheet().querySelector('[aria-label="Auto-clean after"]')?.textContent).toBe('90 days');
  pickWindow('Never');
  expect(screen.calls('files.settings').at(-1)).toEqual({ op: 'set', retentionDays: null });
});
