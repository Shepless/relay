import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import type { Bridge } from '../bridge';
import type { ChatStatus } from './model';
import { Icon } from '../ui';

/** The choices kept in reach beside the message box, with the icon that says what each is. */
const MAIN_OPTIONS: Record<string, string> = { model: 'sparkle', effort: 'dashboard' };

export interface RunnerOptionView {
  id: string;
  category: string;
  label: string;
  current: string | null;
  values: { id: string; label: string }[];
}

interface Suggest {
  trigger: '@' | '#' | '/';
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
  status: ChatStatus;
  options: RunnerOptionView[];
  initialDraft: string;
  onDraft(text: string): void;
  /** Resolves false when the message could not be sent: what was typed is then put back. */
  onSend(text: string, images: { mimeType: string; data: string }[], files: Attachment[]): void | Promise<boolean>;
  onStop(): void;
  /** Stops the reply under way and gives the agent this message next: it carries on with its work, redirected. */
  onInterrupt?(text: string, images: { mimeType: string; data: string }[], files: Attachment[]): void | Promise<boolean>;
  /** What can be started from this chat with /command: the user's workflows. */
  commands?: { command: string; name: string; description: string }[];
  onContinue(): void;
  onResume(): void;
  /** The chat's agent, and the helpers it is waiting for: a closed chat with helpers at work wakes by itself. */
  agent?: string;
  waitingOn?: string[];
  onOption(optionId: string, value: string): void;
}) {
  const { status } = props;
  const [value, setValue] = useState(props.initialDraft);
  const [images, setImages] = useState<{ mimeType: string; data: string }[]>([]);
  // Files attached by the button or by dropping them here: each goes to the agent as a file to read
  const attached = useAttachments(props.bridge, setImages);
  const { files, setFiles, dragging, dragHandlers } = attached;
  const [suggest, setSuggest] = useState<Suggest | undefined>();
  const [agents, setAgents] = useState<string[]>([]);
  const input = useRef<HTMLTextAreaElement>(null);
  const searching = useRef(0);

  useEffect(() => {
    void props.bridge.request('agents.list', {}).then((answer) => answer.ok && setAgents(answer.value.map((agent) => agent.name)));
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
    setValue(next);
    props.onDraft(next);
    // A trigger counts at the start or after a space, and runs until the caret with no space in it
    const before = next.slice(0, caret);
    // A command is the first thing in the message: "/" and then its name
    const command = /^\/([\w-]*)$/.exec(before);
    if (command && props.commands?.length) {
      const choices = props.commands.map((entry) => entry.command).filter((name) => name.toLowerCase().startsWith(command[1].toLowerCase())).slice(0, 8);
      return setSuggest(choices.length ? { trigger: '/', at: 0, query: command[1], choices, index: 0 } : undefined);
    }
    const match = /(^|\s)([@#])([^\s@#]*)$/.exec(before);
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
      void props.bridge.host('host.searchFiles', { query, cwd: props.cwd ?? undefined }).then((answer) => {
        // (an answer that arrives after the text moved on, or after the message was sent, is not shown)
        if (asked !== searching.current) {
          return;
        }
        const choices = answer.ok ? answer.value.paths.slice(0, 8) : [];
        setSuggest(choices.length ? { trigger, at, query, choices, index: 0 } : undefined);
      });
    }
  };

  const accept = (choice: string) => {
    if (!suggest) {
      return;
    }
    const inserted = suggest.trigger === '@' ? `@${choice} ` : suggest.trigger === '/' ? `/${choice} ` : `${choice} `;
    const next = value.slice(0, suggest.at) + inserted + value.slice(suggest.at + 1 + suggest.query.length);
    setValue(next);
    props.onDraft(next);
    setSuggest(undefined);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(suggest.at + inserted.length, suggest.at + inserted.length);
    });
  };

  const send = (now = false) => {
    const text = value.trim();
    if (!text && !images.length && !files.length) {
      return;
    }
    const kept = { value, images, files };
    searching.current++;
    const sent = now && props.onInterrupt ? props.onInterrupt(text, images, files) : props.onSend(text, images, files);
    // Refused (the agent could not be reached, or could not be interrupted): nothing typed is lost
    void Promise.resolve(sent).then((ok) => {
      if (ok === false) {
        setValue((current) => current || kept.value);
        setImages((current) => (current.length ? current : kept.images));
        setFiles((current) => (current.length ? current : kept.files));
        props.onDraft(kept.value);
      }
    });
    setValue('');
    setImages([]);
    setFiles([]);
    setSuggest(undefined);
    props.onDraft('');
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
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
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    } else if (event.key === 'Escape' && status.busy) {
      props.onStop();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    for (const file of Array.from(event.clipboardData.files)) {
      if (file.type.startsWith('image/')) {
        event.preventDefault();
        const reader = new FileReader();
        reader.onload = () => {
          const data = String(reader.result).split(',')[1] ?? '';
          setImages((current) => [...current, { mimeType: file.type, data }]);
        };
        reader.readAsDataURL(file);
      }
    }
  };

  if (status.needsResume || (status.closed && props.waitingOn?.length)) {
    return (
      <div className="composer composer-resume">
        {props.waitingOn?.length ? (
          <>
            <span>
              {props.agent ?? 'This agent'} is resting while {props.waitingOn.join(' and ')} work{props.waitingOn.length === 1 ? 's' : ''}. It starts again by itself when the report arrives.
            </span>
            <button type="button" className="secondary" title="Starts it now, so you can talk to it while it waits" onClick={props.onResume}>
              Start it now
            </button>
          </>
        ) : (
          <>
            <span>This chat's agent is not running.</span>
            <button type="button" className="primary" onClick={props.onResume}>
              Resume
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className={`composer${dragging ? ' dragging' : ''}`} {...dragHandlers}>
      {dragging ? <div className="composer-drop">Drop to attach</div> : null}
      {status.held ? (
        <div className="composer-held">
          <span>
            {status.queued} queued message{status.queued === 1 ? ' is' : 's are'} waiting.
          </span>
          <button type="button" className="secondary" onClick={props.onContinue}>
            Continue
          </button>
        </div>
      ) : null}
      {suggest ? (
        <ul className="suggest" role="listbox">
          {suggest.choices.map((choice, index) => (
            <li key={choice} role="option" aria-selected={index === suggest.index} className={index === suggest.index ? 'active' : ''} onMouseDown={(event) => (event.preventDefault(), accept(choice))}>
              {suggest.trigger === '@' ? `@${choice}` : suggest.trigger === '/' ? `/${choice}` : choice}
              {suggest.trigger === '/' ? <span className="suggest-note">{props.commands?.find((entry) => entry.command === choice)?.description || props.commands?.find((entry) => entry.command === choice)?.name}</span> : null}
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
        placeholder={status.busy ? 'Type your next message: sent when this reply ends, or interrupt to send it now…' : props.commands?.length ? 'Message the agent (@ for agents, # for files, / for workflows)' : 'Message the agent (@ for agents, # for files)'}
        aria-label="Message"
        onChange={(event) => change(event.target.value, event.target.selectionStart ?? event.target.value.length)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
      <div className="composer-bar">
        <button type="button" className="icon-btn composer-attach" title={ATTACH_HINT} aria-label="Attach files" onClick={attached.pick}>
          <Icon name="attach" />
        </button>
        <div className="composer-options">
          {/* What matters for the next message is in reach; the tool's other switches are one click away, with their names */}
          {props.options
            .filter((option) => MAIN_OPTIONS[option.category] || option.id === 'relay:careful')
            .map((option) => (
              <label key={option.id} className="opt" title={option.label}>
                <span className={`codicon codicon-${option.id === 'relay:careful' ? 'shield' : MAIN_OPTIONS[option.category]}`} aria-hidden="true" />
                <select aria-label={option.label} value={option.current ?? ''} onChange={(event) => props.onOption(option.id, event.target.value)}>
                  {option.values.map((choice) => (
                    <option key={choice.id} value={choice.id}>
                      {choice.label}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          {props.options.some((option) => !MAIN_OPTIONS[option.category] && option.id !== 'relay:careful') ? (
            <details className="opt-more">
              <summary title="More settings of this AI tool">
                <span className="codicon codicon-settings" aria-hidden="true" /> More
              </summary>
              <div className="opt-more-panel">
                {props.options
                  .filter((option) => !MAIN_OPTIONS[option.category] && option.id !== 'relay:careful')
                  .map((option) => (
                    <label key={option.id} className="opt-row">
                      <span>{option.category === 'permission_mode' ? 'Mode' : option.label}</span>
                      <select aria-label={option.label} value={option.current ?? ''} onChange={(event) => props.onOption(option.id, event.target.value)}>
                        {option.values.map((choice) => (
                          <option key={choice.id} value={choice.id}>
                            {choice.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
              </div>
            </details>
          ) : null}
        </div>
        {status.busy ? (
          <button type="button" className="secondary" onClick={props.onStop} title="Stop the running turn (Esc)">
            Stop
          </button>
        ) : null}
        {status.busy && props.onInterrupt ? (
          <button type="button" className="secondary" disabled={!value.trim() && !images.length && !files.length} title="Stops the reply where it is and gives the agent this message now. It keeps its work and carries on from there." onClick={() => send(true)}>
            Interrupt
          </button>
        ) : null}
        <button type="button" className="primary" onClick={() => send()} disabled={!value.trim() && !images.length && !files.length} title={status.busy ? 'Sent when the reply under way ends' : undefined}>
          {status.busy ? 'Send next' : 'Send'}
        </button>
      </div>
    </div>
  );
}

/** A file attached to a message: where it is, and its name. */
export interface Attachment {
  path: string;
  name: string;
}

/** The files in a dropped list of addresses (one per line, `file://…`). */
export function droppedPaths(list: string): string[] {
  return list
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^file:\/\//i.test(line))
    .map((line) => {
      try {
        return decodeURIComponent(new URL(line).pathname).replace(/^\/([a-zA-Z]:\/)/, '$1');
      } catch {
        return '';
      }
    })
    .filter(Boolean);
}

/** A file's contents, as base64. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}

const ATTACH_HINT = 'Attach files or pictures (or drag them onto the message box; from Finder, hold Shift while dropping)';

/**
 * Attaching files to a message, shared by the message box and the new-chat screen: the button's
 * dialog, files dragged in from VS Code's file list or from elsewhere, and the list of what is attached.
 * Pictures go to `addImages`, to be shown to the agent; everything else is a file it is given to read.
 */
export function useAttachments(bridge: Bridge, addImages: (update: (current: { mimeType: string; data: string }[]) => { mimeType: string; data: string }[]) => void) {
  const [files, setFiles] = useState<Attachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [note, setNote] = useState<string | undefined>();
  const take = (answer: { ok: true; value: { images: { mimeType: string; data: string }[]; files: Attachment[]; skipped: string[] } } | { ok: false }) => {
    if (!answer.ok) {
      setNote('Those files could not be attached.');
      return;
    }
    addImages((current) => [...current, ...answer.value.images.map(({ mimeType, data }) => ({ mimeType, data }))]);
    setFiles((current) => [...current, ...answer.value.files.filter((file) => !current.some((other) => other.path === file.path))]);
    setNote(answer.value.skipped.length ? `Not attached: ${answer.value.skipped.join(', ')}.` : undefined);
  };
  const pick = () => void bridge.host('host.attach', { pick: true }).then(take);
  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    // From VS Code's own file list: where the files are
    const paths = droppedPaths(event.dataTransfer.getData('application/vnd.code.uri-list') || event.dataTransfer.getData('text/uri-list'));
    if (paths.length) {
      void bridge.host('host.attach', { paths: paths.slice(0, 20) }).then(take);
      return;
    }
    // From elsewhere (Finder, a browser): their contents, which Relay keeps for the agent to read
    const dropped = Array.from(event.dataTransfer.files).slice(0, 20);
    if (dropped.length) {
      void Promise.all(dropped.map((file) => readBase64(file).then((data) => ({ name: file.name, data })))).then((data) => bridge.host('host.attach', { data }).then(take));
    }
  };
  const dragHandlers = {
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (Array.from(event.dataTransfer.types).some((type) => type === 'Files' || type === 'text/uri-list' || type === 'application/vnd.code.uri-list')) {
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
  return { files, setFiles, dragging, dragHandlers, note, pick, clear: () => (setFiles([]), setNote(undefined)) };
}

/** The files attached so far, each with a way to take it off; and what could not be attached. */
export function AttachedFiles({ attached }: { attached: Pick<ReturnType<typeof useAttachments>, 'files' | 'setFiles' | 'note'> }) {
  return (
    <>
      {attached.files.length ? (
        <div className="composer-files">
          {attached.files.map((file) => (
            <span key={file.path} className="composer-file" title={file.path}>
              <Icon name="file" />
              <span className="name">{file.name}</span>
              <button type="button" className="icon-btn" title={`Remove ${file.name}`} aria-label={`Remove ${file.name}`} onClick={() => attached.setFiles(attached.files.filter((other) => other.path !== file.path))}>
                <Icon name="close" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {attached.note ? <div className="composer-note">{attached.note}</div> : null}
    </>
  );
}

/** The button that attaches files. */
export function AttachButton({ onPick }: { onPick(): void }) {
  return (
    <button type="button" className="icon-btn composer-attach" title={ATTACH_HINT} aria-label="Attach files" onClick={onPick}>
      <Icon name="attach" />
    </button>
  );
}
