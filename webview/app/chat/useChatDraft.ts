import type { MutableRefObject } from 'react';
import type { Bridge } from '../bridge';
import { chatCacheOf, touchDraft } from './chatCaches';

/**
 * A chat's draft: what is typed in its message box, kept per chat in the bridge's cache as it is typed (so it is
 * there again on coming back), saved to the engine when the box says so, and emptied when it is sent.
 */
export function useChatDraft({ bridge, sessionId, stick }: { bridge: Bridge; sessionId: string | undefined; stick: MutableRefObject<boolean> }) {
  return {
    /** The draft the message box starts with: the one typed here last, else the one the engine holds. */
    initialDraft: (saved: string) => (sessionId && chatCacheOf(bridge).drafts.has(sessionId) ? chatCacheOf(bridge).drafts.get(sessionId)! : saved),
    onDraftChange: (text: string) => {
      if (sessionId) {
        touchDraft(bridge, sessionId, text);
      }
    },
    onDraft: (text: string) => {
      if (sessionId) {
        touchDraft(bridge, sessionId, text);
        void bridge.request('session.setDraft', { sessionId, text });
      }
    },
    /** A message is on its way: the chat follows its end again, and the draft is empty. */
    sending: () => {
      stick.current = true;
      if (sessionId) {
        touchDraft(bridge, sessionId, '');
      }
    },
    /** The chat was deleted: its draft goes with it. */
    forget: (id: string) => chatCacheOf(bridge).drafts.delete(id),
  };
}
