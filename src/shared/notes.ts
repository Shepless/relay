import type { Item } from './contracts/journal';

/**
 * A note from Relay in the project's chat (the owner, 2026-11-29): a suggestion about setting the project up, with
 * the buttons that do it and "Not now". It is an item of the chat (a notice of this kind), written once per
 * suggestion by the engine (`ProjectChats.post`); it starts no reply and is no message to the agent.
 */
export const NOTE_KIND = 'relay_note';

export interface NoteAction {
  id: string;
  label: string;
}

export interface Note {
  id: string;
  /** What Relay says, as written; what is in `backticks` is code. */
  text: string;
  actions: NoteAction[];
  /** Waiting for the owner; they chose a button; they put it off; or what it was about went away by itself. */
  state: 'open' | 'done' | 'not_now' | 'gone';
  /** The button the owner chose, by its words. */
  chose?: string;
  /** What Relay did then, or how things stand now, in a sentence. */
  did?: string;
  at: number;
}

/** A chat's item read as a note, or undefined when it is not one. */
export function noteOf(item: Pick<Item, 'kind' | 'payload' | 'createdAt'>): Note | undefined {
  const { payload } = item;
  if (item.kind !== 'notice' || payload.noticeKind !== NOTE_KIND || typeof payload.noteId !== 'string') {
    return undefined;
  }
  const state = payload.state === 'done' || payload.state === 'not_now' || payload.state === 'gone' ? payload.state : 'open';
  const actions = Array.isArray(payload.actions) ? (payload.actions as NoteAction[]).filter((action) => typeof action?.id === 'string' && typeof action?.label === 'string') : [];
  return { id: payload.noteId, text: typeof payload.text === 'string' ? payload.text : '', actions, state, ...(typeof payload.chose === 'string' ? { chose: payload.chose } : {}), ...(typeof payload.did === 'string' ? { did: payload.did } : {}), at: item.createdAt };
}
