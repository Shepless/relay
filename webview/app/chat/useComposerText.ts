import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { Bridge } from '../bridge';
import type { useRecall } from './recall';

export interface Suggest {
  trigger: '@' | '#';
  /** Where the trigger character sits in the text. */
  at: number;
  query: string;
  choices: string[];
  index: number;
}

/**
 * The composer's draft: kept for its chat (`draftKey`), saved a moment after typing stops, and
 * flushed at once on blur, send, or a move to another chat.
 */
export function useComposerDraft(args: {
  draftKey?: string;
  initialDraft: string;
  onDraft(text: string): void;
  onDraftChange?(text: string): void;
  clearAttached(): void;
  setValue: Dispatch<SetStateAction<string>>;
}) {
  const { draftKey, setValue } = args;
  const searching = useRef(0);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraft = useRef<string | null>(null);
  const dirty = useRef(false);
  const committedKey = useRef(draftKey);
  const prevEffectKey = useRef(draftKey);
  const onDraftRef = useRef(args.onDraft);
  const onDraftChangeRef = useRef(args.onDraftChange);
  // Keep previous key's callbacks intact until the draftKey effect cleanup flushes any pending draft
  if (committedKey.current === draftKey) {
    onDraftRef.current = args.onDraft;
    onDraftChangeRef.current = args.onDraftChange;
  }
  const clearAttachedRef = useRef(args.clearAttached);
  clearAttachedRef.current = args.clearAttached;

  const flushDraft = (override?: string) => {
    if (draftTimer.current !== null) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    if (override !== undefined) {
      pendingDraft.current = null;
      onDraftChangeRef.current?.(override);
      onDraftRef.current(override);
    } else if (pendingDraft.current !== null) {
      const text = pendingDraft.current;
      pendingDraft.current = null;
      onDraftChangeRef.current?.(text);
      onDraftRef.current(text);
    }
  };
  const scheduleDraft = (text: string) => {
    pendingDraft.current = text;
    if (draftTimer.current !== null) {
      clearTimeout(draftTimer.current);
    }
    draftTimer.current = setTimeout(() => {
      draftTimer.current = null;
      if (pendingDraft.current !== null) {
        const latest = pendingDraft.current;
        pendingDraft.current = null;
        onDraftChangeRef.current?.(latest);
        onDraftRef.current(latest);
      }
    }, 350);
  };
  const updateDraft = (text: string) => {
    dirty.current = true;
    onDraftChangeRef.current?.(text);
    scheduleDraft(text);
  };
  useEffect(() => {
    if (prevEffectKey.current !== draftKey) {
      prevEffectKey.current = draftKey;
      clearAttachedRef.current();
    }
    committedKey.current = draftKey;
    onDraftRef.current = args.onDraft;
    onDraftChangeRef.current = args.onDraftChange;
    dirty.current = false;
    pendingDraft.current = null;
    return () => {
      flushDraft();
      if (searchTimer.current !== null) {
        clearTimeout(searchTimer.current);
        searchTimer.current = null;
      }
    };
  }, [draftKey]);

  // Hydrate delayed transcript drafts unless the user has already typed or sent in this draftKey
  useEffect(() => {
    if (!dirty.current) {
      setValue(args.initialDraft);
    }
  }, [args.initialDraft, draftKey]);

  return { flushDraft, updateDraft, dirty, searching, searchTimer };
}

/**
 * The composer's text: a message put back to be edited, `@` and `#` suggestions as it is typed,
 * a suggestion accepted, and the box growing with what is in it.
 */
export function useComposerText(args: {
  bridge: Bridge;
  cwd: string | null;
  put?: { text: string; at: number };
  value: string;
  setValue: Dispatch<SetStateAction<string>>;
  suggest: Suggest | undefined;
  setSuggest: Dispatch<SetStateAction<Suggest | undefined>>;
  input: RefObject<HTMLTextAreaElement | null>;
  recall: ReturnType<typeof useRecall>;
  updateDraft(text: string): void;
  searching: RefObject<number>;
  searchTimer: RefObject<ReturnType<typeof setTimeout> | null>;
}) {
  const { bridge, put, value, setValue, suggest, setSuggest, input, updateDraft, searching, searchTimer } = args;
  const [agents, setAgents] = useState<string[]>([]);

  // (a message taken back to be edited is in the box again, the caret at its end)
  useEffect(() => {
    if (!put) {
      return;
    }
    setValue(put.text);
    updateDraft(put.text);
    const area = input.current;
    area?.focus();
    area?.setSelectionRange(put.text.length, put.text.length);
  }, [put?.at]);

  useEffect(() => {
    let active = true;
    void bridge.request('agents.list', {}).then((answer) => active && answer.ok && setAgents(answer.value.map((agent) => agent.name)));
    return () => {
      active = false;
    };
  }, [bridge]);

  // Grows with its content, up to a third of the view
  useLayoutEffect(() => {
    const area = input.current;
    if (area) {
      area.style.height = 'auto';
      area.style.height = `${Math.min(area.scrollHeight, Math.max(120, window.innerHeight / 3))}px`;
    }
  }, [value]);

  const change = (next: string, caret: number) => {
    args.recall.typed();
    setValue(next);
    updateDraft(next);
    // A trigger counts at the start or after a space, and runs until the caret with no space in it
    const before = next.slice(0, caret);
    const match = /(^|\s)([@#])([^\s@#]*)$/.exec(before);
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    if (!match) {
      searching.current++;
      return setSuggest(undefined);
    }
    const trigger = match[2] as '@' | '#';
    const query = match[3];
    const at = caret - query.length - 1;
    if (trigger === '@') {
      const choices = agents.filter((name) => name.toLowerCase().includes(query.toLowerCase())).slice(0, 8);
      setSuggest(choices.length ? { trigger, at, query, choices, index: 0 } : undefined);
    } else {
      const asked = ++searching.current;
      searchTimer.current = setTimeout(() => {
        searchTimer.current = null;
        if (asked !== searching.current) {
          return;
        }
        void bridge.host('host.searchFiles', { query, cwd: args.cwd ?? undefined }).then((answer) => {
          // (an answer that arrives after the text moved on, or after the message was sent, is not shown)
          if (asked !== searching.current) {
            return;
          }
          const choices = answer.ok ? answer.value.paths.slice(0, 8) : [];
          setSuggest(choices.length ? { trigger, at, query, choices, index: 0 } : undefined);
        });
      }, 120);
    }
  };

  const accept = (choice: string) => {
    if (!suggest) {
      return;
    }
    const inserted = suggest.trigger === '@' ? `@${choice} ` : `${choice} `;
    const next = value.slice(0, suggest.at) + inserted + value.slice(suggest.at + 1 + suggest.query.length);
    setValue(next);
    updateDraft(next);
    setSuggest(undefined);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(suggest.at + inserted.length, suggest.at + inserted.length);
    });
  };

  return { change, accept };
}
