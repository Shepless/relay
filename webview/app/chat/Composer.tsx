import { Button, IconButton } from '../Button';
import { Bar, Disclosure, MemoryRing, SegControl, Select, SlideOver, Switch } from '../kit';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type Dispatch, type DragEvent, type KeyboardEvent, type SetStateAction } from 'react';
import { createPortal } from 'react-dom';
import type { UploadedFileRef } from '../../../src/shared/contracts/items';
import { FRESH_PERCENT, fullnessTone } from '../../../src/shared/limits';
import type { Bridge } from '../bridge';
import { useWantModels } from '../views';
import type { ChatStatus } from './model';
import { Icon } from '../ui';
import { droppedPaths } from '../links';
import { useRecall } from './recall';
import { hostCapabilities } from '../hostCapabilities';
import { extractDroppedFiles, formatBytes, useFileUploads } from '../uploads';
import { hasOverlay } from './Deck';

/** The choices kept in reach beside the message box, with the icon that says what each is. */

export interface RunnerOptionView {
  id: string;
  category: string;
  label: string;
  current: string | null;
  values: { id: string; label: string }[];
}

interface Suggest {
  trigger: '@' | '#';
  /** Where the trigger character sits in the text. */
  at: number;
  query: string;
  choices: string[];
  index: number;
}

/**
 * The composer: multi-line input, send or queue, stop while a turn runs, `@` for agents and `#` for
 * files, pasted images, and the runner's own options (model, effort, permission mode).
 */
export function Composer(props: {
  bridge: Bridge;
  cwd: string | null;
  projectId?: string;
  draftKey?: string;
  status: ChatStatus;
  options: RunnerOptionView[];
  initialDraft: string;
  onDraft(text: string): void;
  /** Called synchronously on every local edit, flush, or clear so an in-memory cache stays current across fast navigation. */
  onDraftChange?(text: string): void;
  /** Resolves false when the message could not be sent: what was typed is then put back. */
  onSend(text: string, images: { mimeType: string; data: string }[], files: Attachment[]): void | Promise<boolean>;
  onStop(): void;
  /** Stops the reply under way and gives the agent this message next: it carries on with its work, redirected. */
  onInterrupt?(text: string, images: { mimeType: string; data: string }[], files: Attachment[]): void | Promise<boolean>;
  onContinue(): void;
  onResume(): void | Promise<unknown>;
  /** The chat's agent, and the helpers it is waiting for: a closed chat with helpers at work wakes by itself. */
  agent?: string;
  /** The AI tool it answers on ("Claude Code"), for the chip beside the message box. */
  tool?: string;
  /** Its AI tool takes a message into the reply it is on (steering), so Steer does not stop it. */
  steers?: boolean;
  waitingOn?: string[];
  onOption(optionId: string, value: string): void;
  /** The AI tools the chat can move to (`toolChoices`), and the one it is on: a pick moves the same chat there. */
  tools?: ToolChoices;
  onTool?(runner: string, model: string | undefined): void | Promise<unknown>;
  /** How full the agent's memory is, in percent, when its AI tool says: the meter after who answers. */
  memory?: number;
  /** "Start fresh": the agent starts again with a summary of the conversation and the project. */
  onFresh?(): void | Promise<unknown>;
  /** Text put back in the box ("Edit" on a message still waiting to be sent), each time `at` changes. */
  put?: { text: string; at: number };
  /** Narrow mobile viewport (<900px): opens Model, effort and memory as a bottom sheet instead of a floating popover. */
  narrow?: boolean;
  /** Initial open state of the Model, effort and memory popover/sheet (used in tests/previews). */
  startOptionsOpen?: boolean;
}) {
  const { status } = props;
  const [value, setValue] = useState(props.initialDraft);
  const [prevDraftKey, setPrevDraftKey] = useState(props.draftKey);
  const [images, setImages] = useState<{ mimeType: string; data: string }[]>([]);
  // Files attached by the button or by dropping them here: each goes to the agent as a file to read
  const attached = useAttachments(props.bridge, setImages, images.length, props.projectId);
  const { files, setFiles, dragging, dragHandlers } = attached;
  const [suggest, setSuggest] = useState<Suggest | undefined>();
  // (the arrow beside Queue: queue it, or steer)
  const [ways, setWays] = useState(false);
  const [whoOpen, setWhoOpen] = useState(Boolean(props.startOptionsOpen));
  const [agents, setAgents] = useState<string[]>([]);
  const [resuming, setResuming] = useState(false);
  const [movingTool, setMovingTool] = useState(false);
  const [freshing, setFreshing] = useState(false);
  const rawPasteNext = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const searching = useRef(0);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraft = useRef<string | null>(null);
  const dirty = useRef(false);
  const committedKey = useRef(props.draftKey);
  const prevEffectKey = useRef(props.draftKey);
  const onDraftRef = useRef(props.onDraft);
  const onDraftChangeRef = useRef(props.onDraftChange);
  // Keep previous key's callbacks intact until the draftKey effect cleanup flushes any pending draft
  if (committedKey.current === props.draftKey) {
    onDraftRef.current = props.onDraft;
    onDraftChangeRef.current = props.onDraftChange;
  }
  const clearAttachedRef = useRef(attached.clear);
  clearAttachedRef.current = attached.clear;

  if (props.draftKey !== prevDraftKey) {
    setPrevDraftKey(props.draftKey);
    setValue(props.initialDraft);
    setImages([]);
    setSuggest(undefined);
    setWays(false);
    setWhoOpen(false);
  }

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
    if (prevEffectKey.current !== props.draftKey) {
      prevEffectKey.current = props.draftKey;
      clearAttachedRef.current();
    }
    committedKey.current = props.draftKey;
    onDraftRef.current = props.onDraft;
    onDraftChangeRef.current = props.onDraftChange;
    dirty.current = false;
    pendingDraft.current = null;
    return () => {
      flushDraft();
      if (searchTimer.current !== null) {
        clearTimeout(searchTimer.current);
        searchTimer.current = null;
      }
    };
  }, [props.draftKey]);

  // Hydrate delayed transcript drafts unless the user has already typed or sent in this draftKey
  useEffect(() => {
    if (!dirty.current) {
      setValue(props.initialDraft);
    }
  }, [props.initialDraft, props.draftKey]);

  // Up and Down go back through what the owner said before, as a terminal does
  const recall = useRecall(props.bridge, value, (text) => (setValue(text), updateDraft(text), setSuggest(undefined)));

  // (the options close on a click anywhere else, or Escape: the owner, 2026-11-27)
  const whoPopRef = useRef<HTMLDivElement>(null);
  const whoRowRef = useRef<HTMLDivElement>(null);
  const hasPanel = props.options.length > 0 || (props.tools?.choices.length ?? 0) > 1 || props.memory !== undefined;
  const [viewportNarrow, setViewportNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 900 || (typeof document !== 'undefined' && !!document.querySelector('.sf-mobile')) : false));
  useEffect(() => {
    if (props.narrow !== undefined || typeof window === 'undefined') {
      return;
    }
    const update = () => setViewportNarrow(window.innerWidth < 900 || (typeof document !== 'undefined' && !!document.querySelector('.sf-mobile')));
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [props.narrow]);
  const isMobile = props.narrow ?? viewportNarrow;
  // (its picker opened: the models it offers are read if the last reading is old)
  useWantModels(props.bridge, whoOpen && hasPanel);
  useEffect(() => {
    if (!whoOpen || !hasPanel || isMobile) {
      return;
    }
    const away = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (whoPopRef.current?.contains(target) || whoRowRef.current?.contains(target)) {
        return;
      }
      if (target instanceof Element && target.closest('.k-select-list')) {
        return;
      }
      setWhoOpen(false);
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      if (document.querySelector('.cmd-wrap, .k-dialog, .k-fmodal, .k-lightbox, .k-select-list:not([hidden])')) {
        return;
      }
      event.stopPropagation();
      setWhoOpen(false);
    };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', key, true);
    return () => (window.removeEventListener('pointerdown', away, true), window.removeEventListener('keydown', key, true));
  }, [whoOpen, hasPanel, isMobile]);

  // (a message taken back to be edited is in the box again, the caret at its end)
  useEffect(() => {
    if (!props.put) {
      return;
    }
    setValue(props.put.text);
    updateDraft(props.put.text);
    const area = input.current;
    area?.focus();
    area?.setSelectionRange(props.put.text.length, props.put.text.length);
  }, [props.put?.at]);

  useEffect(() => {
    let active = true;
    void props.bridge.request('agents.list', {}).then((answer) => active && answer.ok && setAgents(answer.value.map((agent) => agent.name)));
    return () => {
      active = false;
    };
  }, [props.bridge]);

  // Grows with its content, up to a third of the view
  useLayoutEffect(() => {
    const area = input.current;
    if (area) {
      area.style.height = 'auto';
      area.style.height = `${Math.min(area.scrollHeight, Math.max(120, window.innerHeight / 3))}px`;
    }
  }, [value]);

  const change = (next: string, caret: number) => {
    recall.typed();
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
        void props.bridge.host('host.searchFiles', { query, cwd: props.cwd ?? undefined }).then((answer) => {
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

  const send = (now = false) => {
    const text = value.trim();
    // (an attachment still being read goes with this message: it waits for it)
    if ((!text && !images.length && !files.length) || attached.busy) {
      return;
    }
    const kept = { value, images, files };
    recall.sent(text);
    searching.current++;
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    const sent = now && props.onInterrupt ? props.onInterrupt(text, images, files) : props.onSend(text, images, files);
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
        return accept(suggest.choices[suggest.index]);
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        return setSuggest(undefined);
      }
    }
    if (recall.onKey(event)) {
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
      send(status.busy && (event.metaKey || event.ctrlKey));
    } else if (event.key === 'Escape' && status.busy && !(whoOpen && hasPanel) && !hasOverlay()) {
      props.onStop();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const raw = rawPasteNext.current;
    rawPasteNext.current = false;
    attached.onPaste(event, raw);
  };

  const isOnOff = (option: RunnerOptionView) => option.values.length === 2 && option.values.every((choice) => /^(on|off|true|false)$/i.test(choice.id));
  const agent = props.agent ?? 'the agent';
  const model = props.options.find((option) => option.category === 'model');
  const effortOption = props.options.find((option) => option.category === 'effort' || (option.category === 'thought_level' && !isOnOff(option)));
  const modelSaid = model ? (model.values.find((choice) => choice.id === model.current)?.label ?? model.current) : undefined;
  const effortSaid = effortOption ? (effortOption.values.find((choice) => choice.id === effortOption.current)?.label ?? effortOption.current) : undefined;
  const primaryModel = modelSaid ?? (movingTool ? 'Switching…' : props.tool) ?? agent;
  const runFresh = props.onFresh
    ? () => {
        if (freshing) {
          return;
        }
        const out = props.onFresh?.();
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
    const out = props.onResume();
    if (out && typeof (out as Promise<unknown>).then === 'function') {
      setResuming(true);
      void (out as Promise<unknown>).finally(() => setResuming(false));
    }
  };
  const runTool = props.onTool
    ? (runner: string, chosenModel: string | undefined) => {
        if (movingTool) {
          return;
        }
        const out = props.onTool?.(runner, chosenModel);
        if (out && typeof (out as Promise<unknown>).then === 'function') {
          setMovingTool(true);
          void (out as Promise<unknown>).finally(() => setMovingTool(false));
        }
      }
    : undefined;
  const memTone = props.memory !== undefined ? fullnessTone(props.memory) : '';

  const modelPickerTrigger = hasPanel ? (
    <button
      type="button"
      className="k-cp-model"
      aria-haspopup="dialog"
      aria-expanded={whoOpen && hasPanel}
      title="Model, effort and memory"
      onClick={() => setWhoOpen((was) => !was)}
    >
      <span className="k-cpm-n">{primaryModel}</span>
      {effortSaid ? <span className="k-cpm-e">· {effortSaid}</span> : null}
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  ) : (
    <span className="k-cp-model who-label">
      <span className="k-cpm-n">{primaryModel}</span>
      {effortSaid ? <span className="k-cpm-e">· {effortSaid}</span> : null}
    </span>
  );

  const panelBody = (
    <OptionsPanel
      agent={agent}
      tool={props.tool}
      options={props.options}
      onOption={props.onOption}
      tools={props.tools}
      onTool={runTool}
      moving={movingTool}
      memory={props.memory}
      onFresh={runFresh}
      busy={status.busy}
      freshing={freshing}
    />
  );

  if (status.closed && props.waitingOn?.length) {
    return (
      <div className="k-cbox k-cbox-held">
        <span>
          {props.agent ?? 'This agent'} is resting while {props.waitingOn.join(' and ')} work{props.waitingOn.length === 1 ? 's' : ''}. It starts again by itself when the report arrives.
        </span>
        <Button size="lg" disabled={resuming} title="Starts it now, so you can talk to it while it waits" onClick={runResume}>
          {resuming ? 'Starting…' : 'Start it now'}
        </Button>
      </div>
    );
  }

  const empty = (!value.trim() && !images.length && !files.length) || attached.busy;
  return (
    <div className={`k-cbox${dragging ? ' k-cbox-drop' : ''}`} {...dragHandlers}>
      {dragging ? <div className="k-cbox-dropnote">Drop to attach</div> : null}
      {status.needsResume ? (
        <div className="k-cbox-note">
          <span>This chat's agent is not running. Type a message to restart it, or resume now.</span>
          {runFresh ? (
            <Button size="sm" variant="quiet" disabled={resuming || freshing} title={`${agent} starts again with a summary of this conversation and the project as it stands. Nothing is lost from the thread.`} onClick={() => void runFresh()}>
              {freshing ? 'Starting fresh…' : 'Start fresh'}
            </Button>
          ) : null}
          <Button size="sm" variant="primary" disabled={resuming || movingTool || freshing} onClick={runResume}>
            {resuming ? 'Resuming…' : 'Resume'}
          </Button>
        </div>
      ) : null}
      {status.held ? (
        <div className="k-cbox-note">
          <span>
            {status.queued} queued message{status.queued === 1 ? ' is' : 's are'} waiting.
          </span>
          <Button size="sm" onClick={props.onContinue}>
            Continue
          </Button>
        </div>
      ) : null}
      {suggest ? (
        <ul className="suggest" role="listbox">
          {suggest.choices.map((choice, index) => (
            <li key={choice} role="option" aria-selected={index === suggest.index} className={index === suggest.index ? 'active' : ''} onMouseDown={(event) => (event.preventDefault(), accept(choice))}>
              {suggest.trigger === '@' ? `@${choice}` : choice}
            </li>
          ))}
        </ul>
      ) : null}
      {images.length ? (
        <div className="composer-images">
          {images.map((image, index) => (
            <button type="button" key={index} className="composer-image" title="Remove this image" onClick={() => setImages(images.filter((_, other) => other !== index))}>
              <img alt="Pasted image" src={`data:${image.mimeType};base64,${image.data}`} />
            </button>
          ))}
        </div>
      ) : null}
      <AttachedFiles attached={attached} />
      <textarea
        ref={input}
        rows={1}
        value={value}
        placeholder={status.needsResume ? `Message ${agent}: restarts it and sends` : status.busy ? `Message ${agent}: sent when it finishes` : `Message ${agent}`}
        aria-label="Message"
        onChange={(event) => change(event.target.value, event.target.selectionStart ?? event.target.value.length)}
        onBlur={() => flushDraft()}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
      {whoOpen && hasPanel && isMobile ? (
        <SlideOver label="Model, effort and memory" auto sheet onClose={() => setWhoOpen(false)}>
          {(slots) => (
            <>
              {slots.title ? createPortal(<h2>Model, effort and memory</h2>, slots.title) : null}
              {panelBody}
            </>
          )}
        </SlideOver>
      ) : null}
      {whoOpen && hasPanel && !isMobile ? (
        <div ref={whoPopRef} className="k-pop k-mpop" role="dialog" aria-label="Model, effort and memory">
          {panelBody}
        </div>
      ) : null}
      <div className="k-cbox-row" ref={whoRowRef}>
        <button type="button" className="k-ghost k-cp-ic" aria-label="Attach files" title={attachHint()} onClick={attached.pick}>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10.5 4.5 5.8 9.2a1.4 1.4 0 0 0 2 2l5-5a2.8 2.8 0 0 0-4-4l-5 5a4.2 4.2 0 0 0 6 6l4.2-4.2" fill="none" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
        {modelPickerTrigger}
        {/* (the agent's memory ring: only where its AI tool says how full it is; clicking opens Model, effort and memory) */}
        {props.memory !== undefined ? (
          <button
            type="button"
            className={`k-cp-mem${memTone === 'bad' ? ' k-cp-mem-bad' : memTone ? ' k-cp-mem-warn' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={whoOpen && hasPanel}
            title={`How much of what ${agent} can hold at once is in use (${props.memory}%). Relay starts a fresh ${agent} at about ${FRESH_PERCENT}%, once ${agent} has finished what it is saying.`}
            onClick={() => setWhoOpen((was) => !was)}
          >
            <MemoryRing percent={props.memory} label={`${agent}’s memory: ${props.memory}% used`} />
            <span className="k-cp-mem-l">{props.memory}%</span>
          </button>
        ) : null}
        <span className="k-grow" />
        {status.busy ? (
          <button type="button" className="k-stop" aria-label={`Stop ${agent}`} title={`Stop ${agent} (Esc)`} onClick={props.onStop}>
            <i aria-hidden="true" />
          </button>
        ) : null}
        {status.busy && props.onInterrupt ? (
          // While it works: Queue, and beside it an arrow with the other way, steering (signed off 2026-11-28)
          <span className="k-menu k-split" onBlur={(event) => (event.currentTarget.contains(event.relatedTarget as Node | null) ? undefined : setWays(false))}>
            <Button variant="primary" onClick={() => send()} disabled={empty} title={`Sent when ${agent} finishes`}>
              Queue
            </Button>
            <button type="button" className="k-btn k-btn-primary k-split-arrow" aria-label="Queue or steer" aria-haspopup="menu" aria-expanded={ways} disabled={empty} onClick={() => setWays(!ways)}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.6" />
              </svg>
            </button>
            <span className="k-menu-list k-ways" role="menu" hidden={!ways}>
              {[
                { name: 'Queue', says: `Sent when ${agent} finishes`, keys: '↵', now: false },
                { name: 'Steer', says: props.steers ? `${agent} reads this now, without stopping` : `${agent} stops what it is doing and reads this now`, keys: '⌘↵', now: true },
              ].map((way) => (
                <button
                  type="button"
                  key={way.name}
                  role="menuitem"
                  className="k-menu-item"
                  onClick={() => {
                    setWays(false);
                    send(way.now);
                  }}
                >
                  <b>{way.name}</b>
                  <kbd>{way.keys}</kbd>
                  <span>{way.says}</span>
                </button>
              ))}
            </span>
          </span>
        ) : status.busy ? (
          <Button variant="primary" onClick={() => send()} disabled={empty} title={`Sent when ${agent} finishes`}>
            Queue
          </Button>
        ) : (
          <button type="button" className="k-cp-send" onClick={() => send()} disabled={empty} aria-label="Send" title="Send (Enter)">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 12.5V3.5M4 7.5 8 3.5l4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}

/** A file attached to a message: where it is, its name, and optional staged upload metadata. */
export type Attachment = UploadedFileRef;

/** Browser images at or under 2 MiB go inline as base64; larger images and all other files stream via chunked upload. */
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;


/** A file's contents, as base64. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}

const attachHint = () =>
  typeof window !== 'undefined' && 'relayApp' in window
    ? 'Attach files or pictures (or drag them onto the message box)'
    : 'Attach files or pictures (or drag them onto the message box; from Finder, hold Shift while dropping)';

/** Huge pastes (>400 lines or >40 KB) fold into an attached text file so long logs never freeze the composer. */
export const PASTE_FOLD_LINES = 400;
export const PASTE_FOLD_CHARS = 40_000;

export function shouldFoldPaste(text: string): { fold: boolean; lines: number } {
  if (!text) {
    return { fold: false, lines: 0 };
  }
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      lines++;
    } else if (c === 13) {
      lines++;
      if (text.charCodeAt(i + 1) === 10) {
        i++;
      }
    }
  }
  return { fold: text.length > PASTE_FOLD_CHARS || lines > PASTE_FOLD_LINES, lines };
}

function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Attaching files to a message, shared by the message box and the new-chat screen: the button's
 * dialog, files dragged in from VS Code's file list or from elsewhere, and the list of what is attached.
 * Pictures go to `addImages`, to be shown to the agent; everything else is a file it is given to read.
 */
export function useAttachments(
  bridge: Bridge,
  addImages: (update: (current: { mimeType: string; data: string }[]) => { mimeType: string; data: string }[]) => void,
  pictures = 0,
  projectId?: string,
) {
  const canStream = hostCapabilities().usesBrowserFileUpload && Boolean(projectId);
  const chunked = useFileUploads(canStream ? projectId : undefined);
  const [localFiles, setLocalFiles] = useState<Attachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [note, setNote] = useState<string | undefined>();
  // (attachments being read: sending waits for them, so none arrives after its message has gone)
  const [reading, setReading] = useState(0);
  const files = useMemo(() => [...localFiles, ...chunked.readyFiles], [localFiles, chunked.readyFiles]);
  const filesNow = useRef<Attachment[]>([]);
  filesNow.current = files;
  const localFilesNow = useRef<Attachment[]>([]);
  localFilesNow.current = localFiles;
  const chunkedCountNow = useRef(0);
  chunkedCountNow.current = chunked.entries.length;
  // (the pictures on the message now, counted between renders as more are added)
  const imagesNow = useRef(pictures);
  imagesNow.current = pictures;
  const pasteSeq = useRef(0);
  const filePicker = useRef<HTMLInputElement | null>(null);
  useEffect(
    () => () => {
      filePicker.current?.remove();
      filePicker.current = null;
    },
    [],
  );
  const setFiles: Dispatch<SetStateAction<Attachment[]>> = (update) => {
    const next = typeof update === 'function' ? update(filesNow.current) : update;
    const nextLocal = next.filter((file) => !file.uploadId);
    const nextStaged = next.filter((file) => Boolean(file.uploadId));
    setLocalFiles(nextLocal);
    if (canStream) {
      chunked.syncReady(nextStaged);
    }
  };
  const count = () => localFilesNow.current.length + chunkedCountNow.current + imagesNow.current;
  const take = (answer: { ok: true; value: { images: { mimeType: string; data: string }[]; files: Attachment[]; skipped: string[] } } | { ok: false }, successNote?: string) => {
    setReading((busy) => Math.max(0, busy - 1));
    if (!answer.ok) {
      setNote('Those files could not be attached.');
      return;
    }
    // (a message carries at most 20 attachments)
    const room = Math.max(0, MAX_ATTACHED - count());
    const newFiles = answer.value.files.filter((file) => !localFilesNow.current.some((other) => other.path === file.path));
    const images = answer.value.images.slice(0, room);
    const fileRoom = Math.max(0, room - images.length);
    const over = [...answer.value.images.slice(room).map(() => 'a picture'), ...newFiles.slice(fileRoom).map((file) => file.name)];
    imagesNow.current += images.length;
    addImages((current) => [...current, ...images.map(({ mimeType, data }) => ({ mimeType, data }))]);
    setLocalFiles((current) => [...current, ...newFiles.slice(0, fileRoom)]);
    const skipped = [...answer.value.skipped, ...(over.length ? [`${over.join(', ')} (a message can carry ${MAX_ATTACHED} at most)`] : [])];
    setNote(skipped.length ? `Not attached: ${skipped.join(', ')}.` : successNote);
  };
  const ask = (params: { pick?: boolean; paths?: string[]; data?: { name: string; data: string }[] }, successNote?: string) => {
    setReading((busy) => busy + 1);
    void bridge.host('host.attach', params).then((answer) => take(answer, successNote), () => take({ ok: false }));
  };
  const handleBrowserFiles = (incoming: File[], skippedDirs = 0) => {
    if (!canStream) {
      const chosen = incoming.slice(0, MAX_ATTACHED);
      if (!chosen.length) {
        return;
      }
      setReading((busy) => busy + 1);
      void Promise.all(chosen.map((file) => readBase64(file).then((data) => ({ name: file.name || 'attachment', data })))).then((data) => {
        setReading((busy) => Math.max(0, busy - 1));
        ask({ data });
      });
      return;
    }
    const room = Math.max(0, MAX_ATTACHED - count());
    if (room === 0 && incoming.length > 0) {
      setNote(`Not attached: a message can carry ${MAX_ATTACHED} at most.`);
      return;
    }
    const accepted = incoming.slice(0, room);
    const smallImages = accepted.filter((file) => file.type.startsWith('image/') && file.size > 0 && file.size <= MAX_INLINE_IMAGE_BYTES);
    const streamFiles = accepted.filter((file) => !(file.type.startsWith('image/') && file.size > 0 && file.size <= MAX_INLINE_IMAGE_BYTES));
    if (smallImages.length) {
      setReading((busy) => busy + 1);
      void Promise.all(smallImages.map((file) => readBase64(file).then((data) => ({ name: file.name || 'image', data })))).then((data) => {
        setReading((busy) => Math.max(0, busy - 1));
        ask({ data });
      });
    }
    if (streamFiles.length || skippedDirs > 0) {
      chunked.addFiles(streamFiles, skippedDirs);
    }
    if (incoming.length > room) {
      setNote(`Only the first ${room} file${room === 1 ? '' : 's'} were attached (a message can carry ${MAX_ATTACHED} at most).`);
    }
  };
  const pick = () => {
    if (hostCapabilities().usesBrowserFileUpload) {
      filePicker.current?.remove();
      const el = document.createElement('input');
      el.type = 'file';
      el.multiple = true;
      el.style.display = 'none';
      const cleanup = () => {
        el.remove();
        if (filePicker.current === el) {
          filePicker.current = null;
        }
      };
      el.onchange = () => {
        const chosen = Array.from(el.files ?? []);
        cleanup();
        if (!chosen.length) {
          return;
        }
        handleBrowserFiles(chosen, 0);
      };
      el.addEventListener('cancel', cleanup);
      document.body.appendChild(el);
      filePicker.current = el;
      el.click();
      return;
    }
    ask({ pick: true });
  };
  /** Files in a drag: from VS Code's file list (where they are) or from elsewhere (their contents). Plain text is not ours to take. */
  const hasFiles = (types: readonly string[]) => types.includes('Files') || types.includes('application/vnd.code.uri-list');
  const onDrop = (event: DragEvent<HTMLElement>) => {
    setDragging(false);
    const paths = droppedPaths(event.dataTransfer.getData('application/vnd.code.uri-list') || event.dataTransfer.getData('text/uri-list'));
    if (paths.length) {
      event.preventDefault();
      ask({ paths: paths.slice(0, MAX_ATTACHED) });
      return;
    }
    if (canStream) {
      const { files: droppedFiles, skippedDirs } = extractDroppedFiles(event.dataTransfer);
      if (!droppedFiles.length && skippedDirs === 0) {
        return; // (text dropped into the box is typed there as usual)
      }
      event.preventDefault();
      handleBrowserFiles(droppedFiles, skippedDirs);
      return;
    }
    const dropped = Array.from(event.dataTransfer.files).slice(0, MAX_ATTACHED);
    if (!dropped.length) {
      return; // (text dropped into the box is typed there as usual)
    }
    event.preventDefault();
    setReading((busy) => busy + 1);
    void Promise.all(dropped.map((file) => readBase64(file).then((data) => ({ name: file.name, data })))).then((data) => {
      setReading((busy) => busy - 1);
      ask({ data });
    });
  };
  const dragHandlers = {
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (hasFiles(Array.from(event.dataTransfer.types))) {
        event.preventDefault();
        setDragging(true);
      }
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        setDragging(false);
      }
    },
    onDrop,
  };
  /** A picture pasted into the box is attached; a huge text paste folds into a `.txt` attachment unless `raw` (⌘⇧V). */
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>, raw = false) => {
    const pictures = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'));
    if (pictures.length) {
      event.preventDefault();
      for (const file of pictures) {
        if (count() >= MAX_ATTACHED) {
          setNote(`Not attached: a picture (a message can carry ${MAX_ATTACHED} at most).`);
          break;
        }
        imagesNow.current += 1;
        setReading((busy) => busy + 1);
        void readBase64(file).then((data) => {
          setReading((busy) => busy - 1);
          addImages((current) => [...current, { mimeType: file.type, data }]);
        });
      }
      return;
    }
    if (raw) {
      return;
    }
    const text = event.clipboardData.getData('text/plain');
    const check = shouldFoldPaste(text);
    if (!check.fold) {
      return;
    }
    event.preventDefault();
    if (count() >= MAX_ATTACHED) {
      setNote(`Not attached: pasted text (a message can carry ${MAX_ATTACHED} at most).`);
      return;
    }
    let n = pasteSeq.current + 1;
    while (filesNow.current.some((other) => other.name === `pasted-${n}.txt`)) {
      n++;
    }
    pasteSeq.current = n;
    const name = `pasted-${n}.txt`;
    const foldedMsg = `Folded ${check.lines} pasted lines into ${name} (⌘⇧V pastes inline).`;
    setNote(foldedMsg);
    ask({ data: [{ name, data: utf8Base64(text) }] }, foldedMsg);
  };
  return {
    localFiles,
    files,
    setFiles,
    dragging,
    dragHandlers,
    note: note ?? chunked.notice ?? undefined,
    pick,
    onPaste,
    busy: reading > 0 || chunked.uploading,
    uploadEntries: chunked.entries,
    retryUpload: chunked.retry,
    removeUpload: chunked.remove,
    /** After a message is sent: nothing attached, nothing to say (staged files stay on server for the agent). */
    clear: () => {
      pasteSeq.current = 0;
      setLocalFiles([]);
      chunked.clearAfterSend();
      setNote(undefined);
    },
  };
}

/** The most a message carries: what the runtime takes. */
const MAX_ATTACHED = 20;

/** The files attached so far, each with a way to take it off; plus live chunked upload progress and notices. */
export function AttachedFiles({
  attached,
}: {
  attached: Pick<ReturnType<typeof useAttachments>, 'files' | 'setFiles' | 'note'> &
    Partial<Pick<ReturnType<typeof useAttachments>, 'localFiles' | 'uploadEntries' | 'retryUpload' | 'removeUpload'>>;
}) {
  const entries = attached.uploadEntries ?? [];
  const local = attached.uploadEntries ? (attached.localFiles ?? attached.files.filter((file) => !file.uploadId)) : attached.files;
  return (
    <>
      {local.length ? (
        <div className="composer-files">
          {local.map((file) => (
            <span key={file.path} className="composer-file" title={file.path}>
              <Icon name="file" />
              <span className="name">{file.name}</span>
              <IconButton icon="close" label={`Remove ${file.name}`} onClick={() => attached.setFiles(attached.files.filter((other) => other.path !== file.path))} />
            </span>
          ))}
        </div>
      ) : null}
      {entries.length > 0 ? (
        <ul className="rl-up-list" aria-label="Uploaded files">
          {entries.map((entry) => {
            const pct = entry.size > 0 ? Math.min(100, Math.round((entry.loaded / entry.size) * 100)) : entry.status === 'ready' ? 100 : 0;
            return (
              <li key={entry.localId} className="rl-up-row">
                <div className="rl-up-head">
                  <span
                    className={`codicon ${entry.status === 'ready' ? 'codicon-check' : entry.status === 'error' ? 'codicon-warning' : 'codicon-cloud-upload'}`}
                    aria-hidden="true"
                  />
                  <span className="rl-up-name" title={entry.name}>
                    {entry.name}
                  </span>
                  <span className="rl-muted rl-up-size">{formatBytes(entry.size)}</span>
                  <span className="k-grow" />
                  {entry.status === 'uploading' || entry.status === 'queued' ? (
                    <span className="rl-muted rl-up-pct">{entry.status === 'queued' ? 'Queued' : `${pct}%`}</span>
                  ) : null}
                  {entry.status === 'error' && attached.retryUpload ? (
                    <Button variant="quiet" size="sm" onClick={() => attached.retryUpload?.(entry.localId)}>
                      Retry
                    </Button>
                  ) : null}
                  {attached.removeUpload ? (
                    <Button
                      variant="quiet"
                      size="sm"
                      title={entry.status === 'uploading' ? 'Cancel upload' : 'Remove file'}
                      aria-label={entry.status === 'uploading' ? `Cancel ${entry.name}` : `Remove ${entry.name}`}
                      onClick={() => attached.removeUpload?.(entry.localId)}
                    >
                      <span className="codicon codicon-close" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
                {entry.status === 'uploading' || entry.status === 'queued' ? (
                  <Bar value={entry.loaded} of={Math.max(1, entry.size)} says={`Uploading ${entry.name}: ${pct}%`} />
                ) : null}
                {entry.status === 'error' && entry.error ? <span className="rl-up-err">{entry.error}</span> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {attached.note ? <div className="composer-note">{attached.note}</div> : null}
    </>
  );
}

/** The button that attaches files. */
export function AttachButton({ onPick }: { onPick(): void }) {
  return (
    <IconButton icon="attach" label="Attach files" className="composer-attach" title={attachHint()} onClick={onPick} />
  );
}

/**
 * Unified "Model, effort and memory" panel: agent + tool context, model radio rows, full-width Effort segmented control,
 * Thinking toggle (when supported), other runner options, memory bar, and Start fresh disclosure + action.
 */
function OptionsPanel({
  agent,
  tool,
  options,
  onOption,
  tools,
  onTool,
  moving,
  memory,
  onFresh,
  busy,
  freshing,
}: {
  agent: string;
  tool?: string;
  options: RunnerOptionView[];
  onOption(optionId: string, value: string): void;
  tools?: ToolChoices;
  onTool?(runner: string, model: string | undefined): void;
  moving?: boolean;
  memory?: number;
  onFresh?(): void;
  busy?: boolean;
  freshing?: boolean;
}) {
  const onOff = (option: RunnerOptionView) => option.values.length === 2 && option.values.every((choice) => /^(on|off|true|false)$/i.test(choice.id));
  const isThinkingOption = (option: RunnerOptionView) => option.category === 'thought_level' || /thinking/i.test(option.label);
  const modelOption = options.find((option) => option.category === 'model');
  const effortOption = options.find((option) => option.category === 'effort' || (option.category === 'thought_level' && !onOff(option)));
  const restOptions = options.filter((option) => option !== modelOption && option !== effortOption);
  const memTone = memory !== undefined ? fullnessTone(memory) : '';
  return (
    <div className="k-mp">
      <div className="k-opts-head">
        <span className="k-av" aria-hidden="true">
          {agent.charAt(0).toUpperCase()}
        </span>
        <b>{agent}</b>
        {moving ? <span>switching…</span> : tool ? <span>on {tool}</span> : null}
      </div>
      {/* (another AI tool: the same chat carries on there, from Relay's notes of it; its models are then in Model) */}
      {tools && tools.choices.length > 1 && onTool ? (
        <div className="k-opt">
          <span className="k-opt-name">AI tool</span>
          <Select
            label="AI tool"
            value={tools.current}
            disabled={moving}
            onChange={(runner) => (runner === tools.current ? undefined : onTool(runner, tools.choices.find((choice) => choice.runner === runner)?.model))}
            options={tools.choices.map((choice) => ({ value: choice.runner, label: choice.label }))}
          />
        </div>
      ) : null}
      {modelOption ? (
        <>
          <div className="k-mp-lbl">Model</div>
          <div className="k-mp-list" role="radiogroup" aria-label="Model">
            {modelOption.values.map((choice) => {
              const selected = choice.id === modelOption.current;
              return (
                <button
                  key={choice.id}
                  type="button"
                  className="k-mrow"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => (selected ? undefined : onOption(modelOption.id, choice.id))}
                >
                  <span className="k-rad" aria-hidden="true" />
                  <span className="k-mrow-t">
                    <b>{choice.label}</b>
                  </span>
                </button>
              );
            })}
          </div>
        </>
      ) : null}
      {effortOption ? (
        <>
          <div className="k-mp-lbl">Effort</div>
          <SegControl
            label={effortOption.label || 'Effort'}
            full
            value={effortOption.current ?? ''}
            options={effortOption.values.map((choice) => ({ value: choice.id, label: choice.label }))}
            onChange={(value) => (value === effortOption.current ? undefined : onOption(effortOption.id, value))}
          />
        </>
      ) : null}
      {restOptions.map((option) => {
        const thinking = isThinkingOption(option);
        const label = thinking ? 'Thinking' : option.label;
        if (onOff(option)) {
          const on = /^(on|true)$/i.test(option.current ?? '');
          const to = option.values.find((choice) => /^(on|true)$/i.test(choice.id) !== on)?.id ?? (on ? 'off' : 'on');
          return (
            <div key={option.id} className="k-mp-trow">
              <span className="k-mp-tt">
                <b>{label}</b>
                {thinking ? <span>{agent} thinks before it answers</span> : null}
              </span>
              <Switch on={on} label={label} onChange={() => onOption(option.id, to)} />
            </div>
          );
        }
        return (
          <div key={option.id} className="k-opt">
            <span className="k-opt-name">{label}</span>
            <Select label={label} value={option.current ?? ''} onChange={(value) => onOption(option.id, value)} options={option.values.map((choice) => ({ value: choice.id, label: choice.label }))} />
          </div>
        );
      })}
      {memory !== undefined ? (
        <>
          <div className="k-mp-lbl">Memory</div>
          <div className="k-mp-mem">
            <span className={`k-bar${memTone ? ` k-bar-${memTone}` : ''}`} role="img" aria-label={`${agent}’s memory: ${memory}% used`}>
              <i style={{ width: `${memory}%` }} />
            </span>
            <span className="k-mp-pct">{memory}%</span>
          </div>
          <Disclosure label="What happens when it fills">
            <p className="k-mp-explain">{agent} writes a hand-over note and carries on in a fresh conversation. Nothing you said is lost: it stays under Earlier chats.</p>
          </Disclosure>
          {onFresh ? (
            <div className="k-mp-actions">
              <Button size="sm" disabled={busy || freshing} title={`${agent} starts again with a summary of this conversation and the project as it stands. Nothing is lost from the thread.`} onClick={() => onFresh()}>
                {freshing ? 'Starting fresh…' : 'Start fresh'}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** The AI tools a chat can move to in its picker, and the one it is on. */
export interface ToolChoices {
  current: string;
  choices: { runner: string; model?: string; label: string }[];
}

/**
 * What a chat's picker offers to move it to: the AI tool it is on, then its agent's fallback list in its order, then
 * every other AI tool set up (on Subscriptions). One entry per tool, with the model its list names for it first.
 */
export function toolChoices(team: { runners: string[]; agents: { name: string; runsOn: string; model: string | null; fallbacks: string[] }[] } | undefined, agentName: string, current: string | undefined): ToolChoices | undefined {
  const agent = team?.agents.find((candidate) => candidate.name === agentName);
  if (!team || !agent) {
    return undefined;
  }
  const on = current || agent.runsOn;
  const listed = [{ runner: agent.runsOn, model: agent.model ?? undefined }, ...agent.fallbacks.map((entry) => (entry.includes('/') ? { runner: entry.slice(0, entry.indexOf('/')), model: entry.slice(entry.indexOf('/') + 1) || undefined } : { runner: agent.runsOn, model: entry }))];
  const choices: ToolChoices['choices'] = [];
  for (const route of [{ runner: on, model: undefined }, ...listed, ...team.runners.map((runner) => ({ runner, model: undefined }))]) {
    if (team.runners.includes(route.runner) && !choices.some((choice) => choice.runner === route.runner)) {
      // (the tool it is on is named alone: its models are in Model)
      const model = route.runner === on ? undefined : (route.model ?? listed.find((other) => other.runner === route.runner)?.model);
      choices.push({ runner: route.runner, model, label: model ? `${route.runner} · ${model}` : route.runner });
    }
  }
  return { current: on, choices };
}
