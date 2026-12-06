import { useEffect, useRef, type UIEvent } from 'react';
import type { Bridge } from '../bridge';
import { chatCacheOf, touchLru } from './chatCaches';
import type { Kept } from './transcript';

/**
 * Where a chat is scrolled to: it stays at its end while a reply streams in, unless the user has scrolled up to read,
 * and comes back where it was left when it is opened again. `stick` says whether it follows the end.
 */
export function useChatScroll({ bridge, sessionId, data, liveAt }: { bridge: Bridge; sessionId: string | undefined; data: Kept | undefined; liveAt: number }) {
  const cachedScroll = sessionId ? chatCacheOf(bridge).scrolls.get(sessionId) : undefined;
  const scroller = useRef<HTMLDivElement>(null);
  /** The chat that was last put at its end on being opened. */
  const shownFor = useRef<string | undefined>(undefined);
  const stick = useRef(cachedScroll ? cachedScroll.stick : true);
  const lastSessionRef = useRef(sessionId);
  if (lastSessionRef.current !== sessionId) {
    lastSessionRef.current = sessionId;
    shownFor.current = undefined;
    stick.current = cachedScroll ? cachedScroll.stick : true;
  }

  // Follows the newest content unless the user has scrolled up to read (restores remembered scrollTop on tab return)
  useEffect(() => {
    const view = scroller.current;
    if (!view) {
      return;
    }
    if (!stick.current) {
      if (data && shownFor.current !== sessionId) {
        shownFor.current = sessionId;
        const saved = sessionId ? chatCacheOf(bridge).scrolls.get(sessionId) : undefined;
        if (saved && saved.top > 0) {
          view.scrollTop = saved.top;
        }
      }
      return;
    }
    const down = () => (stick.current && scroller.current ? ((scroller.current.scrollTop = scroller.current.scrollHeight), undefined) : undefined);
    down();
    // A chat that has just been opened is shown from its end. Its height is only an estimate until its replies are
    // laid out, so it is put at the end again once they are, and once more after pictures and long replies settle
    if (data && shownFor.current !== sessionId) {
      shownFor.current = sessionId;
      const frame = requestAnimationFrame(() => requestAnimationFrame(down));
      const later = [setTimeout(down, 120), setTimeout(down, 400)];
      return () => (cancelAnimationFrame(frame), later.forEach(clearTimeout));
    }
    return undefined;
    // (and as a reply's live words come in)
  }, [bridge, data, sessionId, liveAt]);

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const view = event.currentTarget;
    const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
    stick.current = atBottom;
    if (sessionId) {
      touchLru(chatCacheOf(bridge).scrolls, sessionId, { top: view.scrollTop, stick: atBottom });
    }
  };
  /** Brings one exchange into view, from the outline. */
  const jumpTo = (turnId: string) => scroller.current?.querySelector(`[data-turn="${turnId}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  return { scroller, stick, onScroll, jumpTo };
}
