import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Bridge } from '../bridge';

/** Where the message box is in what the owner said before: at one of those messages, or (null) at what they are typing now, which is kept while they look back. */
export interface Recall {
  at: number | null;
  draft: string;
}
export const NOT_RECALLING: Recall = { at: null, draft: '' };

/**
 * Up and Down in a message box go through what the owner said before, as a terminal does: Up on the first
 * line shows the message before, Down on the last line the one after, and past the newest comes back what was
 * being typed. Returns the text to show and where that leaves it, or undefined when the key is not for this
 * (the caret is inside a longer text, text is selected, or there is nothing further that way).
 */
export function recallStep(key: 'ArrowUp' | 'ArrowDown', state: Recall, said: string[], value: string, caret: { start: number; end: number }): { state: Recall; text: string } | undefined {
  if (caret.start !== caret.end) {
    return undefined;
  }
  if (key === 'ArrowUp') {
    if (value.slice(0, caret.start).includes('\n')) {
      return undefined;
    }
    const at = (state.at ?? said.length) - 1;
    return at < 0 ? undefined : { state: { at, draft: state.at === null ? value : state.draft }, text: said[at] };
  }
  if (state.at === null || value.slice(caret.end).includes('\n')) {
    return undefined;
  }
  const at = state.at + 1;
  return at >= said.length ? { state: NOT_RECALLING, text: state.draft } : { state: { ...state, at }, text: said[at] };
}

/**
 * What the owner said before in this project, for a message box to go back through: read once, added to as
 * they send. `onKey` handles Up and Down (true when it took the key); `typed` is called when they type, which
 * makes what is shown their own again; `sent` records a message.
 */
export function useRecall(bridge: Bridge, value: string, show: (text: string) => void): { onKey(event: KeyboardEvent<HTMLTextAreaElement>): boolean; typed(): void; sent(text: string): void } {
  const [said, setSaid] = useState<string[]>([]);
  const state = useRef<Recall>(NOT_RECALLING);
  useEffect(() => {
    void bridge.host('host.said.get', {}).then((answer) => answer.ok && setSaid(answer.value.messages));
  }, [bridge]);
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if ((event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) {
      return false;
    }
    const area = event.currentTarget;
    const step = recallStep(event.key, state.current, said, value, { start: area.selectionStart ?? 0, end: area.selectionEnd ?? 0 });
    if (!step) {
      return false;
    }
    event.preventDefault();
    state.current = step.state;
    show(step.text);
    // (the caret goes to the end, so Down carries on from there and Up again goes further back)
    requestAnimationFrame(() => area.setSelectionRange(step.text.length, step.text.length));
    return true;
  };
  const typed = useCallback(() => {
    state.current = NOT_RECALLING;
  }, []);
  const sent = useCallback(
    (text: string) => {
      state.current = NOT_RECALLING;
      const message = text.trim();
      if (!message) {
        return;
      }
      setSaid((current) => (current.at(-1) === message ? current : [...current, message]));
      void bridge.host('host.said.add', { text: message });
    },
    [bridge],
  );
  return { onKey, typed, sent };
}
