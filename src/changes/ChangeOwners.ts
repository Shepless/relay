/** Which chat made a change: shown as the group a pending change sits under. */
export interface ChangeOwner {
  /** Stable group key (a chat id, else the agent session's root). */
  key: string;
  label: string;
  /** The Relay chat, to open it from the group. */
  chatId?: string;
  /** The folder the chat works in, when not the open workspace. */
  folder?: string;
}

let resolver: ((sessionId: string) => ChangeOwner | undefined) | undefined;

/** Set how an agent session maps to its chat (hand-offs map to the chat that started the work). */
export function setChangeOwnerResolver(fn: (sessionId: string) => ChangeOwner | undefined): void {
  resolver = fn;
}

/** The chat behind an agent session, if known. */
export function changeOwner(sessionId: string | undefined): ChangeOwner | undefined {
  return sessionId && resolver ? resolver(sessionId) : undefined;
}
