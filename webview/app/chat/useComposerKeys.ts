import { useRef, type ClipboardEvent, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react';
import { hasOverlay } from './Deck';
import type { useRecall } from './recall';
import type { useAttachments } from './useAttachments';
import type { Suggest } from './useComposerText';

/**
 * The composer's keys: arrows, Enter, Tab and Escape in the suggestions; Up and Down through what was
 * said before; Enter to send (or ⌘/Ctrl+Enter to steer); Escape to stop; ⇧⌘V to paste without folding.
 */
export function useComposerKeys(args: {
  suggest: Suggest | undefined;
  setSuggest: Dispatch<SetStateAction<Suggest | undefined>>;
  accept(choice: string): void;
  recall: ReturnType<typeof useRecall>;
  send(now?: boolean): void;
  busy: boolean;
  optionsOpen: boolean;
  onStop(): void;
  attached: ReturnType<typeof useAttachments>;
}) {
  const { suggest, setSuggest } = args;
  const rawPasteNext = useRef(false);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key.toLowerCase() === 'v' && (event.metaKey || event.ctrlKey) && event.shiftKey) {
      rawPasteNext.current = true;
    }
    if (suggest) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        return setSuggest({ ...suggest, index: (suggest.index + step + suggest.choices.length) % suggest.choices.length });
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        return args.accept(suggest.choices[suggest.index]);
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        return setSuggest(undefined);
      }
    }
    if (args.recall.onKey(event)) {
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      // On touch/mobile keyboards (pointer: coarse), bare Enter inserts a newline; tap Send or press ⌘/Ctrl+Enter to send
      const coarsePointer = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
      if (coarsePointer && !event.metaKey && !event.ctrlKey) {
        return;
      }
      event.preventDefault();
      // (Enter sends, or queues while the agent works; ⌘ or Ctrl and Enter gives it the message now)
      args.send(args.busy && (event.metaKey || event.ctrlKey));
    } else if (event.key === 'Escape' && args.busy && !args.optionsOpen && !hasOverlay()) {
      args.onStop();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const raw = rawPasteNext.current;
    rawPasteNext.current = false;
    args.attached.onPaste(event, raw);
  };

  return { onKeyDown, onPaste };
}
