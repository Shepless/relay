import { useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { useRecall } from './recall';
import type { Suggest } from './useComposerText';
import type { Attachment, useAttachments } from './useAttachments';

type Image = { mimeType: string; data: string };

/**
 * The composer's actions: send (or queue, or steer) what was typed and attached, putting it back when
 * it is refused; and resume, start fresh, or move to another AI tool, each shown as under way until done.
 */
export function useComposerSend(args: {
  onSend(text: string, images: Image[], files: Attachment[]): void | Promise<boolean>;
  onInterrupt?(text: string, images: Image[], files: Attachment[]): void | Promise<boolean>;
  onResume(): void | Promise<unknown>;
  onFresh?(): void | Promise<unknown>;
  onTool?(runner: string, model: string | undefined): void | Promise<unknown>;
  value: string;
  setValue: Dispatch<SetStateAction<string>>;
  images: Image[];
  setImages: Dispatch<SetStateAction<Image[]>>;
  attached: ReturnType<typeof useAttachments>;
  setSuggest: Dispatch<SetStateAction<Suggest | undefined>>;
  recall: ReturnType<typeof useRecall>;
  flushDraft(override?: string): void;
  dirty: RefObject<boolean>;
  searching: RefObject<number>;
  searchTimer: RefObject<ReturnType<typeof setTimeout> | null>;
}) {
  const { value, setValue, images, setImages, attached, setSuggest, flushDraft, dirty, searching, searchTimer } = args;
  const { files, setFiles } = attached;
  const [resuming, setResuming] = useState(false);
  const [movingTool, setMovingTool] = useState(false);
  const [freshing, setFreshing] = useState(false);

  const send = (now = false) => {
    const text = value.trim();
    // (an attachment still being read goes with this message: it waits for it)
    if ((!text && !images.length && !files.length) || attached.busy) {
      return;
    }
    const kept = { value, images, files };
    args.recall.sent(text);
    searching.current++;
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    const sent = now && args.onInterrupt ? args.onInterrupt(text, images, files) : args.onSend(text, images, files);
    // Refused (the agent could not be reached, or could not be interrupted): nothing typed is lost
    void Promise.resolve(sent)
      .catch(() => false)
      .then((ok) => {
        if (ok === false) {
          // (anything typed or attached since is kept too: the refused message goes back in front of it)
          dirty.current = true;
          setValue((current) => {
            const merged = current.trim() ? `${kept.value}\n${current}` : kept.value;
            flushDraft(merged);
            return merged;
          });
          setImages((current) => [...kept.images, ...current]);
          setFiles((current) => [...kept.files, ...current.filter((file) => !kept.files.some((other) => other.path === file.path))]);
        }
      });
    dirty.current = true;
    setValue('');
    setImages([]);
    attached.clear();
    setSuggest(undefined);
    flushDraft('');
  };

  const runFresh = args.onFresh
    ? () => {
        if (freshing) {
          return;
        }
        const out = args.onFresh?.();
        if (out && typeof (out as Promise<unknown>).then === 'function') {
          setFreshing(true);
          void (out as Promise<unknown>).finally(() => setFreshing(false));
        }
        return out;
      }
    : undefined;
  const runResume = () => {
    if (resuming) {
      return;
    }
    const out = args.onResume();
    if (out && typeof (out as Promise<unknown>).then === 'function') {
      setResuming(true);
      void (out as Promise<unknown>).finally(() => setResuming(false));
    }
  };
  const runTool = args.onTool
    ? (runner: string, chosenModel: string | undefined) => {
        if (movingTool) {
          return;
        }
        const out = args.onTool?.(runner, chosenModel);
        if (out && typeof (out as Promise<unknown>).then === 'function') {
          setMovingTool(true);
          void (out as Promise<unknown>).finally(() => setMovingTool(false));
        }
      }
    : undefined;

  return { send, runFresh, runResume, runTool, resuming, movingTool, freshing };
}
