// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { LeadChat } from '../screens/LeadChat';
import { renderOnWire, unmountPages } from '../transport/fake-wire';

afterEach(() => {
  unmountPages();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('/new waits for queued messages, approvals, confirmation and the saved draft before handing over', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  const wire = renderOnWire(createElement(LeadChat, { projectId: 'p-a' }));
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const chat = { sessionId, title: 'Lead', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0, isPrimaryLead: true };
  const show = (blockedBy: 'queued' | 'needs_owner' | null) => {
    const health = {
      compactions: 0, manualCompactions: 0, autoCompactions: 0, turns: 2, createdAt: 0, freshAfter: 0,
      eligible: false, quietProject: true, suggest: false, blockedBy,
    };
    const handover = { phase: 'idle', requestId: null, reason: null, successorId: null, sourceMode: null, health };
    return wire.show('chats', { chats: [{ ...chat, handover }], folders: [], more: false });
  };
  await show('queued');
  await wire.answer('chat.item', { chat, options: {}, draftText: '', draftRevision: 3 });
  await wire.stream('chat', { items: [], more: false });
  const box = document.querySelector('textarea')!;
  const enter = () => act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const confirm = () => Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Start fresh');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '/new');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await enter();
  expect(confirm()).toBeUndefined();
  expect(box.value).toBe('/new');
  await show('needs_owner');
  await enter();
  expect(confirm()).toBeUndefined();
  expect(box.value).toBe('/new');
  await show(null);
  await enter();
  expect(wire.calls('chat.update')).toEqual([]);
  await act(async () => confirm()!.click());
  expect(wire.calls('chat.update')).toEqual([expect.objectContaining({ set: 'draft', sessionId, text: '' })]);
  await wire.answer('chat.update', { ok: true, draftRevision: 4 });
  expect(wire.calls('chat.update').at(-1)).toMatchObject({ set: 'handoverStart', sessionId, draftRevision: 4 });
  expect(wire.calls('chat.open')).toEqual([]);
  expect(wire.calls('chat.send')).toEqual([]);
});
