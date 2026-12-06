import { Button } from '../Button';
import { MemoryRing, SlideOver } from '../kit';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FRESH_PERCENT, fullnessTone } from '../../../src/shared/limits';
import type { Bridge } from '../bridge';
import { useWantModels } from '../views';
import type { ChatStatus } from './model';
import { useRecall } from './recall';
import { attachHint, AttachedFiles, useAttachments, type Attachment } from './useAttachments';
import { OptionsPanel, type ToolChoices } from './OptionsPanel';
import { useComposerDraft, useComposerText, type Suggest } from './useComposerText';
import { useComposerSend } from './useComposerSend';
import { useComposerKeys } from './useComposerKeys';

// (moved to files of their own; re-exported so every import of them from here still works)
export { AttachButton, AttachedFiles, PASTE_FOLD_CHARS, PASTE_FOLD_LINES, shouldFoldPaste, useAttachments, type Attachment } from './useAttachments';
export { toolChoices, type ToolChoices } from './OptionsPanel';

/** The choices kept in reach beside the message box, with the icon that says what each is. */

export interface RunnerOptionView {
  id: string;
  category: string;
  label: string;
  current: string | null;
  values: { id: string; label: string }[];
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
  const { files, dragging, dragHandlers } = attached;
  const [suggest, setSuggest] = useState<Suggest | undefined>();
  // (the arrow beside Queue: queue it, or steer)
  const [ways, setWays] = useState(false);
  const [whoOpen, setWhoOpen] = useState(Boolean(props.startOptionsOpen));
  const input = useRef<HTMLTextAreaElement>(null);
  const { flushDraft, updateDraft, dirty, searching, searchTimer } = useComposerDraft({ ...props, clearAttached: attached.clear, setValue });

  if (props.draftKey !== prevDraftKey) {
    setPrevDraftKey(props.draftKey);
    setValue(props.initialDraft);
    setImages([]);
    setSuggest(undefined);
    setWays(false);
    setWhoOpen(false);
  }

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

  const { change, accept } = useComposerText({ ...props, value, setValue, suggest, setSuggest, input, recall, updateDraft, searching, searchTimer });
  const { send, runFresh, runResume, runTool, resuming, movingTool, freshing } = useComposerSend({ ...props, value, setValue, images, setImages, attached, setSuggest, recall, flushDraft, dirty, searching, searchTimer });
  const { onKeyDown, onPaste } = useComposerKeys({ suggest, setSuggest, accept, recall, send, busy: status.busy, optionsOpen: whoOpen && hasPanel, onStop: props.onStop, attached });

  const isOnOff = (option: RunnerOptionView) => option.values.length === 2 && option.values.every((choice) => /^(on|off|true|false)$/i.test(choice.id));
  const agent = props.agent ?? 'the agent';
  const model = props.options.find((option) => option.category === 'model');
  const effortOption = props.options.find((option) => option.category === 'effort' || (option.category === 'thought_level' && !isOnOff(option)));
  const modelSaid = model ? (model.values.find((choice) => choice.id === model.current)?.label ?? model.current) : undefined;
  const effortSaid = effortOption ? (effortOption.values.find((choice) => choice.id === effortOption.current)?.label ?? effortOption.current) : undefined;
  const primaryModel = modelSaid ?? (movingTool ? 'Switching…' : props.tool) ?? agent;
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
