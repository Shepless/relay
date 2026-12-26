import type { SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { Store, useStore } from '../transport/store';
import type { RelaySocket } from '../transport/ws';
import type { Mention } from './composer-trigger';
import { draftChannel, heirOf } from './draft-transfer';

/** Text put back in the box: a queued message taken back (added after what is typed), or an unsent one (put ahead of it). */
export interface RewoundMessage {
  readonly text: string;
  readonly unsent?: boolean;
  readonly mentions?: readonly Mention[];
}

/** `added` on a new line after `current`, without stray blank lines. */
function appendText(current: string, added: string): string {
  if (current.trim() === '') return added;
  if (added.trim() === '') return current;
  return `${current}\n${added}`;
}

/**
 * An unsent message put ahead of what was typed since. A `current` that only begins the message is the draft saved
 * while it was being typed, so it is not repeated.
 */
export const mergeUnsent = (unsent: string, current: string): string => (unsent.startsWith(current) ? unsent : appendText(unsent, current));

/** What a box (or saved draft) holding `current` reads once `message` is put back in it. */
export const withReturned = (current: string, message: RewoundMessage): string =>
  message.unsent ? mergeUnsent(message.text, current) : appendText(current, message.text);

interface Returned {
  readonly chat: SessionId | null;
  readonly message: RewoundMessage;
}

/**
 * A project's returned texts, each kept until it is in its chat's box or saved draft. It outlives the screen, so one
 * that comes back (or fails to save) after the owner left Lead Chat is not lost.
 */
class ReturnedTexts {
  readonly waiting = new Store<readonly Returned[]>([]);
  /** Chats whose draft could not be saved: tried again on the next connection, not in a loop. */
  readonly failed = new Set<SessionId>();
  /** The one draft being read and rewritten; `reopened` once its box was shown meanwhile, which makes that read stale. */
  private saving: { readonly chat: SessionId; reopened: boolean } | null = null;
  /** Chats handed over, and the chat that took over. */
  private readonly moved = new Map<SessionId, SessionId>();

  add(chat: SessionId | null, message: RewoundMessage): void {
    const owner = chat === null ? null : heirOf(this.moved, chat);
    this.waiting.update((now) => [...now, { chat: owner, message }]);
  }

  /** Text waiting for chat `from`, now or later, goes to `to`. */
  move(from: SessionId, to: SessionId): void {
    this.moved.set(from, to);
    if (this.waiting.get().some(({ chat }) => chat === from)) this.waiting.update((now) => now.map((each) => (each.chat === from ? { ...each, chat: to } : each)));
  }

  remove(done: readonly Returned[]): void {
    this.waiting.update((now) => now.filter((each) => !done.includes(each)));
  }

  /** Chat `chat`'s box is shown, and may change the draft from here on. */
  opened(chat: SessionId | null): void {
    if (this.saving?.chat === chat) this.saving.reopened = true;
  }

  isSaving(chat: SessionId | null): boolean {
    return this.saving !== null && this.saving.chat === chat;
  }

  /** The next closed chat to save to: none while another is being saved, so no two saves read the same draft. */
  nextToSave(opened: SessionId | null): SessionId | undefined {
    if (this.saving !== null) return undefined;
    for (const { chat } of this.waiting.get()) if (chat !== null && chat !== opened && !this.failed.has(chat)) return chat;
    return undefined;
  }

  /** Adds everything waiting for closed chat `chat` to its saved draft, forgetting it only once that is saved. */
  async save(socket: RelaySocket, projectId: string, chat: SessionId): Promise<void> {
    const saving = { chat, reopened: false };
    this.saving = saving;
    let saved: readonly Returned[] = [];
    try {
      let batch: readonly Returned[] = [];
      await draftChannel(socket, projectId).append(chat, (draftText) => {
        if (saving.reopened) return null; // its box takes the text, or the draft is read afresh once it is closed again
        batch = this.waiting.get().filter((each) => each.chat === chat);
        return batch.reduce((draft, { message }) => withReturned(draft, message), draftText);
      });
      saved = batch;
    } catch (failure) {
      this.failed.add(chat);
      throw failure;
    } finally {
      this.saving = null;
      this.remove(saved); // also when none were saved: a new list tells the screen the next may go
    }
  }
}

/** Each connection's returned texts per project. */
const kept = new WeakMap<RelaySocket, Map<string, ReturnedTexts>>();
function returnedTexts(socket: RelaySocket, projectId: string): ReturnedTexts {
  let projects = kept.get(socket);
  if (projects === undefined) kept.set(socket, (projects = new Map()));
  let texts = projects.get(projectId);
  if (texts === undefined) {
    const created = new ReturnedTexts();
    projects.set(projectId, (texts = created));
    draftChannel(socket, projectId).watchReturning((chat) => created.waiting.get().some((each) => each.chat === chat));
  }
  return texts;
}

export function moveReturnedText(socket: RelaySocket, projectId: string, from: SessionId, to: SessionId): void {
  returnedTexts(socket, projectId).move(from, to);
}

const isOnline = (status: string): boolean => status === 'open';

/**
 * Gives text that came back after an RPC (a rewound or unsent message) to the chat it belongs to, whichever is open by
 * then: `deliver`ed to the box once that chat is open and its draft read (`hydrated`), else added to its saved draft
 * while online. A new chat not opened yet keeps no draft, so its text waits for it.
 */
export function useReturnedText(
  socket: RelaySocket,
  projectId: string,
  opened: SessionId | null,
  hydrated: boolean,
  deliver: (message: RewoundMessage) => void,
  fail: (failure: unknown) => void,
) {
  const texts = returnedTexts(socket, projectId);
  const online = useStore(socket.connection, isOnline);
  // mirrored in state, not read by `useStore`, so a text's removal and its delivery render together: the box takes one
  // text per render, and a removal drawn first would let the next text replace it
  const [waiting, setWaiting] = useState(texts.waiting.get);
  useEffect(() => {
    const sync = () => setWaiting(texts.waiting.get());
    sync();
    return texts.waiting.subscribe(sync);
  }, [texts]);
  useEffect(() => texts.opened(opened), [texts, opened]);
  useEffect(() => texts.failed.clear(), [texts, online]);
  useEffect(() => {
    const here = hydrated && !texts.isSaving(opened) ? waiting.find(({ chat }) => chat === opened) : undefined;
    if (here !== undefined) {
      if (!texts.waiting.get().includes(here)) return; // already taken: the render without it is on its way
      texts.remove([here]);
      deliver(here.message);
      return;
    }
    const chat = online ? texts.nextToSave(opened) : undefined;
    if (chat !== undefined) texts.save(socket, projectId, chat).catch(fail);
  }, [texts, waiting, opened, hydrated, online, socket, projectId, deliver, fail]);
  return useCallback((chat: SessionId | null, message: RewoundMessage) => texts.add(chat, message), [texts]);
}
