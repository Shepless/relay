// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import type { RelaySocket } from '../transport/ws';
import type { ChatItem, TurnMeta } from './chat-exchanges';
import { TAIL_ITEMS } from './chat-tail-cache';
import { evictChatTail, useChatItems } from './lead-chat-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A request that answers on the next microtask, as IndexedDB's do. */
function answered<T>(result: () => T) {
  const request = { result: undefined as T, error: null, onsuccess: null as (() => void) | null, onerror: null };
  queueMicrotask(() => ((request.result = result()), request.onsuccess?.()));
  return request;
}

/** The slice of IndexedDB the tail cache uses, over a Map, outliving any page that opens it. */
function memoryIndexedDb(): IDBFactory {
  const rows = new Map<string, { savedAt: number }>();
  const store = {
    get: (key: string) => answered(() => rows.get(key)),
    put: (value: { savedAt: number }, key: string) => answered(() => void rows.set(key, value)),
    delete: (key: string) => answered(() => void rows.delete(key)),
    count: () => answered(() => rows.size),
    createIndex: () => undefined,
    index: () => ({ openCursor: () => answered(() => null) }),
  };
  const db = { createObjectStore: () => store, transaction: () => ({ objectStore: () => store }) };
  const open = () => {
    const request = { result: db, onupgradeneeded: null as (() => void) | null, onsuccess: null as (() => void) | null, onerror: null, onblocked: null };
    queueMicrotask(() => (request.onupgradeneeded?.(), request.onsuccess?.()));
    return request;
  };
  return { open } as unknown as IDBFactory;
}

const owner = (id: number): ChatItem => ({ kind: 'user_message', id, ordinal: id, turnId: id, at: 0, streaming: false, text: `ask ${id}`, source: 'owner', attachments: [] });
const reply = (id: number): ChatItem => ({ kind: 'assistant_message', id, ordinal: id, turnId: id - 1, at: 0, streaming: false, text: `reply ${id}` });
/** What a turn ran on, as the stream carries it. */
const meta = (turnId: number) =>
  ({
    turnId, runner: 'claude', model: 'opus', effort: 'medium', state: 'done', startedAt: 0, endedAt: 0, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null,
  }) as TurnMeta;
const chat = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => ((from + index) % 2 === 1 ? owner(from + index) : reply(from + index)));

/** A socket per page load: what it subscribed, and a way to deliver a `chat` delta. */
function fakeSocket() {
  const subscribed: object[] = [];
  let deliver: (chunk: object) => void = () => undefined;
  const socket = {
    subscribeStream: (stream: object, handlers: { onChunks: (chunks: object[]) => void }) => {
      subscribed.push(stream);
      deliver = (chunk) => act(() => handlers.onChunks([{ stream: { name: 'chat', chunk } }]));
      return () => undefined;
    },
  } as unknown as RelaySocket;
  return { socket, subscribed, deliver: (chunk: object) => deliver(chunk) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

let shown: ReturnType<typeof useChatItems> | null = null;
/** Opens chat c1 on `socket`, as a page load would. */
async function visit(socket: RelaySocket) {
  const Probe = () => ((shown = useChatItems(socket, 'p-a', 'c1' as SessionId)), null);
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(<Probe />));
  return root;
}

test('a chat opens tail-first, and opened again after a reload paints its kept tail and its turns from IndexedDB before the stream answers, then resumes past it', async () => {
  vi.stubGlobal('indexedDB', memoryIndexedDb());

  // first visit: nothing kept, so only the newest page is asked for; its 300 items are trimmed to the tail kept
  const before = fakeSocket();
  const first = await visit(before.socket);
  expect(before.subscribed).toEqual([{ name: 'chat', projectId: 'p-a', sessionId: 'c1', tail: 100 }]);
  before.deliver({ items: chat(701, 1000), more: false, hasMoreBefore: true, turnMeta: [meta(999), meta(701)] });
  expect(shown!.items).toHaveLength(300);
  await act(async () => first.unmount()); // leaving writes the tail to IndexedDB

  // a reload: a new connection and an empty memory; the tail is read back and painted before any delta
  const after = fakeSocket();
  const again = await visit(after.socket);
  expect(shown).toMatchObject({ caughtUp: true, hasMoreBefore: true });
  expect(shown!.items).toEqual(chat(1000 - TAIL_ITEMS + 1, 1000));
  // the turns of the items kept come back with them; one whose items were cut is not kept
  expect([...shown!.turns.values()]).toEqual([meta(999)]);
  expect(after.subscribed).toEqual([{ name: 'chat', projectId: 'p-a', sessionId: 'c1', after: 1000 }]);
  after.deliver({ items: [owner(1001)], more: false });
  expect(shown!.items.at(-1)).toEqual(owner(1001));
  await act(async () => again.unmount());
});

test('where IndexedDB refuses to open (a private window), a chat still opens on its stream and keeps its tail in memory', async () => {
  vi.stubGlobal('indexedDB', {
    open: () => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    },
  });
  const page = fakeSocket();
  const first = await visit(page.socket);
  expect(page.subscribed).toEqual([{ name: 'chat', projectId: 'p-a', sessionId: 'c1', tail: 100 }]);
  page.deliver({ items: chat(1, 4), more: false });
  expect(shown).toMatchObject({ caughtUp: true, items: chat(1, 4) });
  await act(async () => first.unmount());

  // opened again on the same connection: the tail kept in memory paints at once and the stream resumes past it
  const again = await visit(page.socket);
  expect(shown!.items).toEqual(chat(1, 4));
  expect(page.subscribed.at(-1)).toEqual({ name: 'chat', projectId: 'p-a', sessionId: 'c1', after: 4 });
  await act(async () => again.unmount());
});

test('a deleted chat\'s kept tail is evicted from memory and IndexedDB, even while it is still shown, so neither the same connection nor a reload paints it', async () => {
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  const page = fakeSocket();
  const first = await visit(page.socket);
  page.deliver({ items: chat(1, 4), more: false }); // settled: written to IndexedDB at once

  // deleted while still open, as the rail does: leaving it afterwards must not write its tail back
  await act(async () => evictChatTail(page.socket, 'p-a', 'c1' as SessionId));
  await act(async () => first.unmount());
  const again = await visit(page.socket);
  expect(shown).toMatchObject({ caughtUp: false, items: [] });
  expect(page.subscribed.at(-1)).toEqual({ name: 'chat', projectId: 'p-a', sessionId: 'c1', tail: 100 });
  await act(async () => again.unmount());

  const reload = fakeSocket();
  const fresh = await visit(reload.socket);
  expect(reload.subscribed).toEqual([{ name: 'chat', projectId: 'p-a', sessionId: 'c1', tail: 100 }]);
  await act(async () => fresh.unmount());
});

test('a kept playbook card still running resumes the stream before it, so a settlement missed while away heals it on reopen', async () => {
  const page = fakeSocket();
  const card = (state: string): ChatItem => ({ kind: 'notice', id: 3, ordinal: 3, turnId: 1, at: 0, streaming: false, noticeKind: 'playbook_run', text: '{}', state });
  const first = await visit(page.socket);
  page.deliver({ items: [owner(1), reply(2), card('running'), reply(4)], more: false });
  await act(async () => first.unmount());

  const again = await visit(page.socket);
  expect(page.subscribed.at(-1)).toEqual({ name: 'chat', projectId: 'p-a', sessionId: 'c1', after: 2 });
  page.deliver({ items: [card('completed'), reply(4)], more: false });
  expect(shown!.items.find((item) => item.id === 3)).toEqual(card('completed'));
  await act(async () => again.unmount());
});
