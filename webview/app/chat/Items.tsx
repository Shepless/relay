import { Button, IconButton } from '../Button';
import { TOUCHED_NOTICE } from '../../../src/shared/touched';
import { FileRow } from '../kit';
import { stepTitle } from '../../../src/shared/steps';
import { useState } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import { relativeInside } from '../../../src/shared/contracts/changes';
import type { LoopStory, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { UploadedFileRef } from '../../../src/shared/contracts/items';
import type { Item } from '../../../src/shared/contracts/journal';
import { Markdown } from '../Markdown';
import { Icon, RelayMark, STATE, elapsed, safeDecode, timing, useNow } from '../ui';
import { LOOP_SAYS, Mark as NextMark, statusOfLoop, statusOfWork } from '../next/status';
import { turnEndLabel, type TurnBlock } from './model';
import { hasMoved, isSameOutput, previewOf } from '../../../src/shared/blobRef';


/** What the items can ask of the view around them. */
export interface ItemActions {
  cwd: string | null;
  /** Active project id for chunked staged file uploads in web/remote mode. */
  projectId?: string;
  openLink(href: string): void;
  openFile(path: string, line?: number): void;
  openDiff(path: string): void;
  answer(questionId: string, answer: { optionId: string; files?: UploadedFileRef[] } | { text: string; files?: UploadedFileRef[] } | { cancel: true }): void;
  /** The owner's answers to several questions of the agent's own, given together (the deck's Send): each answered or skipped. */
  answers?(answers: { questionId: string; answer: { optionId: string; files?: UploadedFileRef[] } | { text: string; files?: UploadedFileRef[] } | { skip: true } }[]): void | Promise<boolean>;
  /** A button of one of Relay's notes in the project's chat: one of its own, by id, or `not_now`. */
  note?(id: string, action: string): void;
  /** Signs in to the chat's AI tool with one of the methods it offers. */
  signIn?(methodId: string): void;
  /** The workers this session started, by dispatch id. */
  workers?: Map<string, WorkerView>;
  openChat?(sessionId: string): void;
  /** This chat's agent, and the live picture of everyone helping it: by attempt, and each build, check and review. */
  agent?: string;
  /** An agent's icon, by its name. */
  iconOf?(agent: string): string | undefined;
  nodes?: Map<string, WorkNode>;
  loops?: Map<string, LoopStory>;
  /** Attempts drawn inside a build, check and review card, so not drawn again on their own. */
  inLoop?: Set<string>;
  stop?(sessionId: string): void;
  /** Shows an HTML file an agent made as a page. */
  preview?(path: string): void;
  openJob?(runId: string): void;
  /** One item whole (`session.item`): a step unfolded, whose long output the chat was given only the start of. */
  wholeItem?(itemId: string): Promise<Item | undefined>;
}

export interface WorkerView {
  dispatchId: string;
  title: string;
  agent: string;
  sessionId: string | null;
  dispatchState: string;
  sessionState: string | null;
  lastResult: string | null;
}

const text = (item: Item) => (typeof item.payload.text === 'string' ? item.payload.text : '');
const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/**
 * Long ids an agent quotes (a job's, a task's) mean nothing to a reader: they are cut to their first
 * part. An id inside a path or a link is left whole, so the path still opens.
 */
export function shortIds(value: string): string {
  return value.replace(/(?<![\w/.:-])([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w/.-])/gi, '$1…');
}

/** How a piece of work stands, as the mark on the chat's line: done, running, waiting for you, failed, or nothing to say. */
export function Mark({ tone }: { tone: string }) {
  return <span className={`tl-mark st-${tone}`} aria-hidden="true" />;
}

/** What can be looked at, not only read: web pages, PDFs, pictures and videos. */
const VIEWABLE = 'html?|pdf|png|jpe?g|gif|webp|svg|mp4|webm|mov';
const viewable = new RegExp(`\\.(${VIEWABLE})$`, 'i');

/** The viewable files a piece of text names, each once: what an agent made that can be looked at, not only read. */
export function pagesIn(text: string): string[] {
  // Where a link says where the file is ("[index.html](file:///…/calculator/index.html)"), that is the file,
  // not the short name shown for it
  const linked = [...text.matchAll(new RegExp(`\\]\\(\\s*(?:file:\\/\\/)?([^)\\s]+?\\.(?:${VIEWABLE}))(?:#[^)\\s]*)?\\s*\\)`, 'gi'))].map((match) => safeDecode(match[1]));
  // (names inside a link's address are already counted above)
  const named = [...text.replace(/\]\([^)]*\)/g, ']()').matchAll(new RegExp(`(?<![\\w/:.@-])(?:~?\\/)?(?:[\\w.@+-]+\\/)*[\\w.@+-]+\\.(?:${VIEWABLE})(?![\\w.-])`, 'gi'))].map((match) => match[0]);
  const all = [...new Set([...linked, ...named])].filter((page) => !/^[a-z]+:\/\//i.test(page));
  // (a short name that is only the end of a fuller path found too is the same file)
  return all.filter((page) => !all.some((other) => other !== page && other.endsWith(`/${page.replace(/^\.\//, '')}`)));
}

/** A button per page an agent made: one click shows it as a page, beside the chat. */
export function Previews({ pages, actions }: { pages: string[]; actions: ItemActions }) {
  if (!pages.length || !actions.preview) {
    return null;
  }
  return (
    <div className="previews">
      {pages.map((page) => (
        <Button variant="soft" key={page} title={`Show ${page} as a page`} onClick={() => actions.preview?.(page)}>
          <Icon name="eye" /> Preview {page.split('/').slice(-2).join('/')}
        </Button>
      ))}
    </div>
  );
}

export { stepTitle };

/** The parts of a turn in order, with steps that follow each other gathered into one group. */
export function flowOf(entries: Item[]): ({ kind: 'steps'; items: Item[] } | { kind: 'item'; item: Item })[] {
  const flow: ReturnType<typeof flowOf> = [];
  for (const item of entries) {
    const last = flow.at(-1);
    if (item.kind === 'tool_call') {
      if (last?.kind === 'steps') {
        last.items.push(item);
      } else {
        flow.push({ kind: 'steps', items: [item] });
      }
    } else {
      flow.push({ kind: 'item', item });
    }
  }
  return flow;
}

/**
 * Steps an agent took one after another, as one quiet line: what it is doing now while it works,
 * how many steps it took once it is done. Opened, each step is a row with its result.
 */
export function Steps({ items, actions }: { items: Item[]; actions: ItemActions }) {
  const state = (item: Item) => String(item.payload.state ?? 'pending');
  const running = items.filter((item) => state(item) === 'running' || state(item) === 'pending').at(-1);
  const failed = items.filter((item) => state(item) === 'failed').length;
  const last = items.at(-1) as Item;
  return (
    <details className={`steps${running ? ' running' : ''}${failed ? ' has-failed' : ''}`}>
      <summary>
        {running ? <RelayMark /> : <Icon name={failed ? 'warning' : 'check'} />}
        <span className="steps-now">{running ? stepTitle(running) : items.length === 1 ? stepTitle(last) : `${items.length} steps`}</span>
        {!running && items.length > 1 ? <span className="steps-last">{stepTitle(last)}</span> : null}
        {failed ? <span className="steps-failed">{failed} did not work</span> : null}
      </summary>
      <div className="steps-list">
        {items.map((item) => (
          <ToolRow key={item.itemId} item={item} actions={actions} />
        ))}
      </div>
    </details>
  );
}

/** How long a reply took, or has taken so far. */
function Took({ block }: { block: TurnBlock }) {
  const started = block.turn?.startedAt ?? null;
  const running = block.turn?.state === 'running';
  const now = useNow(running && started !== null);
  if (started === null) {
    return null;
  }
  const end = block.turn?.endedAt ?? (running ? now : null);
  return end === null ? null : <span className="tl-time">{elapsed(started, end)}{running ? ' so far' : ''}</span>;
}

/**
 * One turn. What was sent in (by the user, by Relay, by another agent) is a message on the right.
 * What came back runs down one line on the left: the agent speaking, then each thing that happened.
 */
/** A part of a reply that asks the user something. */
const asks = (part: ReturnType<typeof flowOf>[number]) => part.kind === 'item' && part.item.kind === 'question';

export function TurnView({ block, actions }: { block: TurnBlock; actions: ItemActions }) {
  const ended = turnEndLabel(block.turn);
  const spoke = block.entries.some((item) => item.kind === 'assistant_message' || item.kind === 'tool_call' || item.kind === 'reasoning') || !!block.summary;
  const parts = flowOf(block.entries);
  const below = parts.length > 0 || !!block.summary || block.edits.length > 0 || (!!ended && block.turn?.state !== 'queued');
  return (
    <section className={`turn turn-${block.turn?.state ?? 'none'}`} data-turn={block.turn?.id}>
      {block.opening ? <Opening item={block.opening} queued={block.turn?.state === 'queued'} actions={actions} /> : null}
      {below ? (
        <div className="tl">
          {spoke && actions.agent ? (
            <div className="tl-row tl-say">
              <span className="tl-mark say" aria-hidden="true" data-i={actions.agent.charAt(0).toUpperCase()} />
              <span className="tl-name">{actions.agent}</span>
              <Took block={block} />
            </div>
          ) : null}
          {parts.filter((part) => !asks(part)).map((part) => (part.kind === 'steps' ? <Steps key={part.items[0].itemId} items={part.items} actions={actions} /> : <Entry key={part.item.itemId} item={part.item} actions={actions} />))}
          {block.summary ? (
            <div className="summary">
              <Checklist summary={text(block.summary)} actions={actions} />
              <Previews pages={pagesIn(text(block.summary))} actions={actions} />
            </div>
          ) : null}
          {block.edits.length ? <Edits files={block.edits} actions={actions} /> : null}
          {/* (what it asks the user is the last thing in its reply, after its summary: it is what there is to do next) */}
          {parts.filter(asks).map((part) => (part.kind === 'item' ? <Entry key={part.item.itemId} item={part.item} actions={actions} /> : null))}
          {ended && block.turn?.state !== 'queued' ? <div className={`turn-end turn-end-${block.turn?.state}`}>{ended}</div> : null}
        </div>
      ) : null}
    </section>
  );
}

/** How a message from another agent is introduced, by what kind of message it is. */
const MAIL_LEAD: Record<string, string> = {
  worker_done: 'reported back',
  answer: 'answered',
  question: 'has a question',
  status: 'sent a progress update',
  escalation: 'needs your attention',
  decision_gate: 'needs a decision',
  dispatch: 'gave it this task',
};

/** A message as agents send it to each other: "[kind] subject", a blank line, then the body. */
export function parseMail(raw: string): { kind: string | undefined; subject: string; body: string } {
  const match = /^\[(\w+)\] ?([^\n]*)\n*([\s\S]*)$/.exec(raw);
  return match ? { kind: match[1], subject: match[2].trim(), body: match[3].trim() } : { kind: undefined, subject: raw.split('\n')[0], body: raw.split('\n').slice(1).join('\n').trim() };
}

/**
 * What was sent in to open a turn, always on the right and always drawn the same way, whoever sent
 * it: the user, Relay on the user's behalf, or another agent. Only the name differs. A message
 * written for an agent shows its first line, with the whole of it one click away.
 */
function Opening({ item, queued, actions }: { item: Item; queued: boolean; actions: ItemActions }) {
  const from = typeof item.payload.from === 'string' ? item.payload.from : undefined;
  const source = typeof item.payload.source === 'string' ? item.payload.source : 'user';
  const images = Array.isArray(item.payload.images) ? (item.payload.images as { mimeType: string; data: string }[]) : [];
  const files = Array.isArray(item.payload.files) ? (item.payload.files as { path: string; name: string }[]) : [];
  const raw = text(item);
  const sent = source === 'mail' || source === 'dispatch';
  const mail = sent ? parseMail(raw) : undefined;
  const kind = source === 'dispatch' ? 'dispatch' : (mail?.kind ?? '');
  const who = source === 'user' ? 'You' : sent ? (from ?? 'Another agent') : 'Relay';
  // (a message for an agent: its first line here, the rest folded)
  const first = source === 'user' ? raw : mail ? mail.subject || mail.body.split('\n')[0] : raw.split('\n')[0].replace(/^\[\w+\]\s*/, '');
  const rest = source === 'user' ? '' : mail ? mail.body : raw.split('\n').slice(1).join('\n').trim();
  return (
    <div className={`opening opening-${source}${kind === 'escalation' ? ' alert' : ''}`}>
      <div className="in-head">
        <span className="in-name">{who}</span>
        {sent && MAIL_LEAD[kind] ? <span className="in-what">{MAIL_LEAD[kind]}</span> : null}
        {queued ? <span className="in-what">waiting to send</span> : null}
        <span className="tl-time">{clock(item.createdAt)}</span>
      </div>
      <div className="opening-text">{source === 'user' ? first : shortIds(first)}</div>
      {images.map((image, index) => (
        <img key={index} className="attachment" alt="Attached image" src={`data:${image.mimeType};base64,${image.data}`} />
      ))}
      {files.length ? (
        <div className="opening-files">
          {files.map((file) => (
            <button type="button" key={file.path} className="composer-file" title={file.path} onClick={() => actions.openFile(file.path)}>
              <Icon name="file" />
              <span className="name">{file.name}</span>
            </button>
          ))}
        </div>
      ) : null}
      {rest ? (
        <details className="k-fold in-more">
          <summary>
            <b>The full message</b>
          </summary>
          <div className="in-body">
            <Markdown text={rest} onLink={actions.openLink} />
          </div>
        </details>
      ) : null}
      <Previews pages={pagesIn(raw)} actions={actions} />
    </div>
  );
}

function Entry({ item, actions }: { item: Item; actions: ItemActions }) {
  switch (item.kind) {
    case 'assistant_message':
      return (
        <div className="message">
          <Markdown text={shortIds(text(item))} onLink={actions.openLink} />
        </div>
      );
    case 'reasoning':
      return (
        <details className="reasoning">
          <summary>Thinking</summary>
          <div className="reasoning-text">{text(item)}</div>
        </details>
      );
    case 'tool_call':
      return <ToolRow item={item} actions={actions} />;
    case 'question':
      return (
        <div className="tl-row ev">
          <Mark tone={item.payload.state === 'open' ? 'waiting' : 'done'} />
          <QuestionCard item={item} actions={actions} />
        </div>
      );
    case 'notice':
      if (item.payload.noticeKind === 'sign_in_needed') {
        const methods = Array.isArray(item.payload.methods) ? (item.payload.methods as { id: string; name: string; description?: string }[]) : [];
        return (
          <div className="question question-open" role="alert">
            <div className="k-label">Sign in needed</div>
            <div className="question-title">This agent's AI tool needs you to sign in before it can work.</div>
            <div className="question-actions">
              {methods.map((method) => (
                <Button variant="primary" size="lg" key={method.id} title={method.description} onClick={() => actions.signIn?.(method.id)}>
                  {method.name}
                </Button>
              ))}
            </div>
            {!methods.length ? <div className="question-result">It offers no way to sign in from here. Sign in with its own command line tool, then press Continue.</div> : null}
          </div>
        );
      }
      if (item.payload.noticeKind === 'slice_result') {
        // A slice's end, in one line: done and where it was merged, or failed and why; a failure a later job cleared
        // (`retireSliceResults`) is quiet and says what became of it
        const failed = item.payload.state === 'failed';
        const later = item.payload.state === 'superseded';
        return (
          <div className={`slice-result${failed ? ' sr-failed' : ''}`}>
            <NextMark of={failed ? 'prob' : later ? 'skip' : 'done'} title={later ? 'Built again' : undefined} />
            <span className="sr-text">
              <b>{String(item.payload.title ?? 'Slice')}:</b> {String(item.payload.text ?? '')}
            </span>
            <span className={`k-chip${failed ? ' k-chip-bad' : later ? '' : ' k-chip-done'}`}>{failed ? 'Failed' : later ? 'Built again' : 'Done'}</span>
          </div>
        );
      }
      if (item.payload.noticeKind === 'loop') {
        const story = actions.loops?.get(String(item.payload.loopId));
        return story ? <JobCard story={story} actions={actions} /> : null;
      }
      if (item.payload.noticeKind === 'worker') {
        const dispatchId = String(item.payload.dispatchId);
        if (actions.inLoop?.has(dispatchId)) {
          return null;
        }
        const node = actions.nodes?.get(dispatchId);
        return node ? (
          <div className={`k-card jc jc-single jc-${statusOfWork(node.state)}`}>
            <HandoverLine node={node} actions={actions} />
          </div>
        ) : (
          <WorkerCard item={item} actions={actions} />
        );
      }
      return <Notice item={item} />;
    case 'user_message':
      // A message that arrived after the turn had begun
      return <Opening item={item} queued={false} actions={actions} />;
    default:
      return null;
  }
}

const TOOL_STATE_LABEL: Record<string, string> = { pending: 'Waiting', running: 'Running', completed: 'Done', failed: 'Failed' };

export function ToolRow({ item, actions }: { item: Item; actions: ItemActions }) {
  const [open, setOpen] = useState(false);
  // (a step whose output is kept in a file comes with its start only: read whole when it is unfolded, and only then)
  const [whole, setWhole] = useState<Item | undefined>(undefined);
  const state = typeof item.payload.state === 'string' ? item.payload.state : 'pending';
  const title = stepTitle(item);
  const locations = Array.isArray(item.payload.locations) ? (item.payload.locations as { path?: unknown; line?: unknown }[]).filter((location) => typeof location.path === 'string') : [];
  const shown = whole && whole.revision === item.revision ? whole : item;
  const detail = toolDetail(shown);
  const unfold = () => {
    if (!open && shown === item && hasMoved(item.payload) && actions.wholeItem) {
      void actions.wholeItem(item.itemId).then((read) => (read ? setWhole(read) : undefined));
    }
    setOpen(!open);
  };
  return (
    <div className={`tool tool-${state}`} data-call={String(item.payload.callId ?? '')}>
      <button type="button" className="tool-head" aria-expanded={open} disabled={!detail} onClick={unfold}>
        <span className={`dot dot-${state}`} aria-hidden="true" />
        <span className="tool-title">{title.split('\n')[0]}</span>
        <span className="tool-state">{TOOL_STATE_LABEL[state] ?? state}</span>
      </button>
      {locations.length ? (
        <div className="tool-files">
          {locations.map((location, index) => (
            <FileRef key={index} path={location.path as string} line={typeof location.line === 'number' ? location.line : undefined} actions={actions} />
          ))}
        </div>
      ) : null}
      {open && detail ? <pre className="tool-detail">{detail}</pre> : null}
    </div>
  );
}

/** The text of a tool call's result, cut to a size a transcript can hold. */
function toolDetail(item: Item): string {
  const parts: string[] = [];
  for (const piece of Array.isArray(item.payload.content) ? (item.payload.content as any[]) : []) {
    if (piece?.type === 'content' && piece.content?.type === 'text') {
      parts.push(String(previewOf(piece.content.text)));
    } else if (piece?.type === 'diff' && typeof piece.path === 'string') {
      parts.push(`Changed ${piece.path}`);
    }
  }
  const raw = previewOf(item.payload.rawOutput);
  if (!parts.length && raw !== undefined && !isSameOutput(raw)) {
    parts.push(typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2));
  }
  const joined = parts.join('\n');
  return joined.length > 20000 ? `${joined.slice(0, 20000)}\n… (${joined.length - 20000} more characters)` : joined;
}

/**
 * A path an agent mentioned. Inside the session's folder it opens in the editor; outside it is a
 * plain reference with its full path, never something to keep or undo.
 */
export function FileRef({ path, line, actions }: { path: string; line?: number; actions: ItemActions }) {
  const inside = actions.cwd ? relativeInside(actions.cwd, path) : undefined;
  if (!inside) {
    return (
      <span className="file-ref file-ref-outside" title="Outside this chat's folder">
        {path}
      </span>
    );
  }
  return (
    <button type="button" className="file-ref" onClick={() => actions.openFile(inside, line)}>
      {inside}
      {line ? `:${line}` : ''}
    </button>
  );
}

export function QuestionCard({ item, actions }: { item: Item; actions: ItemActions }) {
  const state = String(item.payload.state ?? 'open');
  const options = Array.isArray(item.payload.options) ? (item.payload.options as { id: string; label: string; kind?: string }[]) : [];
  const chosen = options.find((option) => option.id === item.payload.answer);
  const questionId = String(item.payload.questionId);
  // An agent's own question can be set aside; a card that guards something is settled by its buttons only
  const own = item.payload.origin === 'runtime' && !item.payload.consent && !item.payload.changeReview && !item.payload.upkeep && typeof item.payload.gateId !== 'string';
  const [typed, setTyped] = useState('');
  const send = () => typed.trim() && actions.answer(questionId, { text: typed.trim() });
  // What Relay allowed by itself was never asked of the user: no card. The step it allowed is in the chat already.
  // (What Relay refused stays, so it is seen that a read-only agent tried to change a file.)
  if (item.payload.questionKind === 'permission' && state === 'answered' && item.payload.automatic === true && !item.payload.refused) {
    return null;
  }
  return (
    <div className={`question question-${state}`} role={state === 'open' ? 'alert' : undefined}>
      <div className="question-head">
        <div className="k-label">{item.payload.questionKind === 'permission' ? 'Permission needed' : 'Question'}</div>
        {state === 'open' && own ? (
          <IconButton icon="close" label="Dismiss this question" onClick={() => actions.answer(questionId, { cancel: true })} />
        ) : null}
      </div>
      <div className="question-title">{String(item.payload.title ?? '')}</div>
      {state === 'open' ? (
        <div className="question-actions">
          {/* (one main answer, the first; a row of equally loud buttons reads as no recommendation at all) */}
          {options.map((option, index) => (
            <Button key={option.id} variant={index === 0 && !option.kind?.startsWith('reject') ? 'primary' : 'secondary'} size="lg" onClick={() => actions.answer(questionId, { optionId: option.id })}>
              {option.label}
            </Button>
          ))}
          {!options.length ? (
            <>
              <textarea
                className="question-input"
                rows={2}
                placeholder="Type your answer"
                aria-label="Your answer"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    send();
                  }
                }}
              />
              <Button variant="primary" size="lg" disabled={!typed.trim()} onClick={send}>
                Answer
              </Button>
            </>
          ) : null}
          {own ? <span className="hint">{options.length ? 'Or reply in the chat below to set this aside.' : 'Or just reply in the chat below.'}</span> : null}
        </div>
      ) : (
        <div className="question-result">
          {state === 'answered' && item.payload.refused === 'read_only' ? 'Refused by Relay: this agent is read only, so it may not change files.' : state === 'answered' && item.payload.automatic ? `Allowed by Relay: ${chosen?.label ?? 'allowed'}` : state === 'answered' ? (item.payload.inChat ? 'Answered in the chat' : `Answered: ${chosen?.label ?? String(item.payload.answer ?? '')}`) : item.payload.inChat ? 'Set aside: you replied in the chat instead' : 'No longer needed'}
        </div>
      )}
    </div>
  );
}

const NOTICES: Record<string, string> = {
  turn_failed: 'This reply failed',
  turn_limited: 'This reply ended early',
  runner_exited: 'The agent\'s AI tool stopped',
  runner_start_failed: 'The agent\'s AI tool could not be started',
  resume_busy: 'This chat could not be continued yet',
  continued_after_restart: 'Cut off when the window closed. Relay continued this chat by itself',
  context_not_restored: 'The AI tool started afresh: the agent does not remember the conversation above',
};
const REASONS: Record<string, string> = {
  max_tokens: 'it reached the output limit',
  max_turn_requests: 'it reached the limit of steps for one reply',
  refusal: 'the model refused',
  runner_exited: 'its AI tool closed',
};

const WORKER_STATE: Record<string, string> = {
  starting: 'Starting',
  ready: 'Working',
  succeeded: 'Done',
  failed: 'Failed',
  stopping: 'Stopping',
  stopped: 'Stopped',
  abandoned: 'Cut off',
  start_unknown: 'Lost track: was starting when the window closed',
  stop_unknown: 'Lost track: could not be seen to stop',
};

/**
 * A worker, nested under the turn that started it: who, on what, its state, and its last result.
 * Folded by default; its whole conversation opens in a tab of its own.
 */
export function WorkerCard({ item, actions }: { item: Item; actions: ItemActions }) {
  const worker = actions.workers?.get(String(item.payload.dispatchId));
  const state = worker?.dispatchState ?? 'starting';
  const needsUser = worker?.sessionState === 'needs_user';
  const sessionId = worker?.sessionId ?? (typeof item.payload.workerSessionId === 'string' ? item.payload.workerSessionId : null);
  return (
    <details className={`worker worker-${state}${needsUser ? ' worker-needs-user' : ''}`}>
      <summary>
        <span className={`dot dot-${state === 'ready' ? 'running' : state === 'succeeded' ? 'completed' : state === 'failed' ? 'failed' : 'pending'}`} aria-hidden="true" />
        <span className="worker-agent">{worker?.agent ?? String(item.payload.agent ?? '')}</span>
        <span className="worker-title">{worker?.title ?? String(item.payload.title ?? '')}</span>
        <span className="tool-state">{needsUser ? 'Needs you' : (WORKER_STATE[state] ?? state)}</span>
      </summary>
      <div className="worker-body">
        {worker?.lastResult ? <Markdown text={worker.lastResult} onLink={actions.openLink} /> : <span className="hint">No result yet.</span>}
        {sessionId && actions.openChat ? (
          <Button variant="link" onClick={() => actions.openChat?.(sessionId)}>
            Open its chat
          </Button>
        ) : null}
      </div>
    </details>
  );
}

/** What a helper's state is called on its line: what it did when it is done, what it is doing while it works. */
function wordOf(node: WorkNode): string {
  // (said by the engine, the same as on the job's graph; an agent nobody handed work to has only its state)
  return node.word ?? STATE[node.state].word;
}

/**
 * Work handed to a helper, as one line on the chat's line: who to whom, what, how it stands and how
 * long it took. Opened: what it is doing or what it reported, why it runs as it does, and its chat.
 */
export function HandoverLine({ node, actions, open = false }: { node: WorkNode; actions: ItemActions; open?: boolean }) {
  const now = useNow(timing(node));
  const tone = node.tone ?? STATE[node.state].tone;
  const end = node.endedAt ?? (timing(node) ? now : null);
  const live = node.state === 'working' || node.state === 'starting' || node.state === 'waiting';
  return (
    <details className={`tl-row ev handover-line tone-${tone}`} open={open}>
      <summary>
        <Mark tone={tone} />
        <span className="ev-who">
          {actions.agent ? `${actions.agent} → ` : ''}
          {node.agent}
        </span>
        <span className="ev-what">{node.headline}</span>
        <span className={`k-chip tone-${tone}`}>{wordOf(node)}</span>
        {node.startedAt !== null && end !== null ? <span className="tl-time">{elapsed(node.startedAt, end)}</span> : null}
      </summary>
      <div className="ev-more">
        {live && node.activity ? <div className="ev-now">Right now: {node.activity}</div> : null}
        {node.result ? <Markdown text={shortIds(node.result)} onLink={actions.openLink} /> : !live ? <span className="hint">It reported nothing.</span> : null}
        {node.reasons.length ? (
          <div className="tags">
            {node.reasons.map((reason) => (
              <span key={reason} className="k-chip">
                {reason}
              </span>
            ))}
          </div>
        ) : null}
        <div className="ev-actions">
          {actions.openChat ? (
            <Button onClick={() => actions.openChat?.(node.sessionId)}>
              <Icon name="comment" /> Open {node.agent}'s chat
            </Button>
          ) : null}
          {live && actions.stop ? (
            <Button onClick={() => actions.stop?.(node.sessionId)}>
              <Icon name="debug-stop" /> Stop
            </Button>
          ) : null}
        </div>
      </div>
    </details>
  );
}

/**
 * A build, check and review as one card that updates in place: its status, title, who is on it and which
 * try, and how it went as one word. Open while it runs; its steps inside.
 */

export function JobCard({ story, actions }: { story: LoopStory; actions: ItemActions }) {
  const nodes = [...new Map(story.dispatchIds.map((id) => actions.nodes?.get(id)).filter((node): node is WorkNode => !!node).map((node) => [node.sessionId, node])).values()];
  const status = statusOfLoop(story);
  const now = useNow(story.state === 'running');
  return (
    <details className={`k-card jc jc-${status}`} open={story.state === 'running' || story.state === 'changes_needed' || story.state === 'failed'}>
      <summary>
        <NextMark of={status} />
        <span className="jc-titles">
          <span className="jc-title">{story.title}</span>
          <span className="jc-sub">
            {nodes.map((node) => node.agent).join(' · ') || 'Starting'}
            {story.maxTries > 1 ? ` · try ${story.tries} of ${story.maxTries}` : ''} · {elapsed(story.startedAt, story.endedAt ?? now)}
          </span>
        </span>
        {/* (how it went as one word, the same chip as everywhere) */}
        <span className={`k-chip${status === 'idle' ? '' : ` k-chip-${status === 'prob' ? 'bad' : status}`}`}>
          {story.state === 'running' ? <span className="k-spin" aria-hidden="true" /> : null}
          {LOOP_SAYS[story.state].word}
        </span>
      </summary>
      <div className="jc-body">
        <LoopLines story={story} actions={actions} />
      </div>
    </details>
  );
}

/**
 * An agent's closing "Requested → Done" as a checklist: each thing asked for with its mark (done, or a
 * problem when it says it failed or was blocked; what is left open needs you). The summary as written is
 * one click away. A summary in any other shape is shown as written.
 */
export function Checklist({ summary, actions }: { summary: string; actions: ItemActions }) {
  const rows = checklistOf(summary);
  if (!rows.length) {
    return <Markdown text={shortIds(summary)} onLink={actions.openLink} />;
  }
  return (
    <section className="k-box k-box-tight checklist">
      <div className="k-label">
        <span>What you asked for, and where it stands</span>
      </div>
      {rows.map((row, index) => (
        <div key={index} className="cl-row">
          <NextMark of={row.status} />
          <span className="cl-text">
            <Markdown text={shortIds(row.text)} onLink={actions.openLink} />
          </span>
        </div>
      ))}
      <details className="k-fold">
        <summary>
          <b>The summary as written</b>
        </summary>
        <Markdown text={shortIds(summary)} onLink={actions.openLink} />
      </details>
    </section>
  );
}

/** The items of a "Requested → Done" summary: its top-level points, each with how it came out. */
export function checklistOf(summary: string): { status: 'done' | 'prob' | 'needs' | 'skip'; text: string }[] {
  if (!/requested\s*(→|->)\s*done/i.test(summary)) {
    return [];
  }
  // A top-level point, and what is indented under it (its own sub-points), which stay with it
  const items: { head: string; under: string[] }[] = [];
  for (const line of summary.split('\n')) {
    if (/^[-*] /.test(line)) {
      items.push({ head: line.replace(/^[-*] /, '').trim(), under: [] });
    } else if (items.length && /^\s+\S/.test(line)) {
      items[items.length - 1].under.push(line);
    } else if (items.length && line.trim()) {
      // (a paragraph after the list ends the last point)
      items.push({ head: '', under: [] });
    }
  }
  return items
    .filter((item) => item.head)
    .slice(0, 12)
    .map(({ head, under }) => {
      const indent = Math.min(...under.map((line) => line.match(/^\s*/)?.[0].length ?? 0));
      const below = under.map((line) => line.slice(indent)).join('\n');
      // ("Still open:" with nothing after it says so, rather than trailing off)
      const said = !below && /^\**(left open|still open|open|next|to do)\b[^a-z0-9]*$/i.test(head) ? `${head} nothing` : head;
      const text = below ? `${said}\n${below}` : said;
      return { text, status: statusOfPoint(head, below) };
    });
}

/**
 * How one point came out. What is left open needs the user, unless nothing is left ("Still open:"
 * with nothing under it, or "none"). A problem word counts only when it is not denied or zero:
 * "0 failed", "no errors", "did not fail" and "without failures" are good news.
 */
function statusOfPoint(head: string, below: string): 'done' | 'prob' | 'needs' | 'skip' {
  const open = /^\**(left open|still open|open|next|to do)\b\**:?\**\s*(.*)$/i.exec(head);
  if (open) {
    const rest = `${open[2]} ${below}`.replace(/\*/g, '').trim();
    return !rest || /^(none|nothing|n\/a|no|-)\.?$/i.test(rest) ? 'done' : 'needs';
  }
  const text = `${head}\n${below}`;
  const denied = (match: RegExpMatchArray) => /(\b0|\bno|\bzero|\bnone|\bwithout|\bnot|\bnever|n't|\bnothing)\s+(\w+\s+)?$/.test(text.slice(Math.max(0, (match.index ?? 0) - 24), match.index).toLowerCase());
  const problem = /\b(fail(ed|s|ures?|ing)?|blocked|could not|couldn't|not done|errors?|broke(n)?)\b/gi;
  if ([...text.matchAll(problem)].some((match) => !denied(match))) {
    return 'prob';
  }
  // Left to the user, however the line starts ("nobody verified it; that is yours to do"): it needs them
  if (/\b(yours to (do|check|verify|decide)|(is|are|left) (for|up to) you\b|nobody (has )?(verified|checked|tested)|not (yet )?(verified|checked) (by|in)|needs? (you|your)\b|you (still )?(need|have) to|waiting (on|for) you)\b/i.test(text)) {
    return 'needs';
  }
  // Left out on purpose is neither done nor a problem: it has a mark of its own
  const skipped = /\b(skipped|not (run|needed|applicable)|n\/a)\b/gi;
  return [...text.matchAll(skipped)].some((match) => !denied(match)) ? 'skip' : 'done';
}

const LOOP_END: Record<string, string> = { approved: 'Approved', changes_needed: 'Still needs changes', failed: 'Failed', stopped: 'Stopped', interrupted: 'Cut off when the window closed' };

/**
 * A build, check and review, told down the chat's line. A try that did not pass is one red line
 * that says why. The try under way (or the last one) follows under its own small heading, each
 * agent on it a line of its own, so live work is never buried under a failed try.
 */
export function LoopLines({ story, actions }: { story: LoopStory; actions: ItemActions }) {
  // One line per agent: an agent given a second try is the same chat, on its latest attempt
  const nodes = [...new Map(story.dispatchIds.map((id) => actions.nodes?.get(id)).filter((node): node is WorkNode => !!node).map((node) => [node.sessionId, node])).values()];
  const earlier = story.lines.filter((line) => line.attempt < story.tries);
  const current = story.lines.find((line) => line.attempt === story.tries);
  // (the colour of the job, read from the one table for it: next/status.tsx)
  const tone = ({ work: 'working', done: 'done', idle: 'idle', prob: 'failed', needs: 'waiting', skip: 'idle' } as const)[statusOfLoop(story)];
  return (
    <>
      {earlier.map((line) => (
        <div key={line.attempt} className="tl-row ev tone-failed loop-try">
          <Mark tone="failed" />
          <span className="ev-who">Try {line.attempt}</span>
          <span className="ev-what">{line.text}</span>
        </div>
      ))}
      <div className="tl-sep">
        <span>
          {story.title}
          {story.maxTries > 1 ? ` · try ${story.tries} of ${story.maxTries}` : ''}
        </span>
        {current ? <span className="tl-sep-note">{current.text}</span> : null}
      </div>
      {nodes.map((node) => (
        <HandoverLine key={node.sessionId} node={node} actions={actions} />
      ))}
      {story.state !== 'running' ? (
        <div className={`tl-row ev tone-${tone} loop-end`}>
          <Mark tone={tone} />
          <span className="ev-who">{LOOP_END[story.state] ?? story.state}</span>
          <span className="ev-what">{story.state === 'approved' ? (story.tries > 1 ? `on try ${story.tries}` : '') : `after ${story.tries} ${story.tries === 1 ? 'try' : 'tries'}`}</span>
          {story.reportPath ? (
            <Button variant="link" onClick={() => actions.openFile(story.reportPath as string)}>
              Report
            </Button>
          ) : null}
          {actions.openJob ? (
            <Button variant="link" onClick={() => actions.openJob?.(story.runId)}>
              Open the job
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function Notice({ item }: { item: Item }) {
  const kind = String(item.payload.noticeKind ?? '');
  // (what Relay's own tools touched is the links under a reply, never a line of its own)
  if (kind === TOUCHED_NOTICE) {
    return null;
  }
  if (kind === 'plan') {
    const entries = Array.isArray(item.payload.entries) ? (item.payload.entries as { content?: unknown; status?: unknown }[]) : [];
    return (
      <ul className="plan">
        {entries.map((entry, index) => (
          <li key={index} className={`plan-${String(entry.status ?? 'pending')}`}>
            {String(entry.content ?? '')}
          </li>
        ))}
      </ul>
    );
  }
  if (kind === 'setting_unavailable' || kind === 'setting_refused') {
    const offered = Array.isArray(item.payload.offered) ? (item.payload.offered as string[]) : [];
    return (
      <div className="notice">
        This agent asks for {String(item.payload.setting)} "{String(item.payload.wanted)}", which its AI tool does not offer here, so it is running on the tool's own choice.
        {offered.length ? ` Offered: ${offered.join(', ')}.` : ''}
      </div>
    );
  }
  if (kind === 'outside_copy') {
    const files = Array.isArray(item.payload.files) ? (item.payload.files as string[]) : [];
    return (
      <div className="notice warn">
        It wrote {files.join(', ')} in your project folder instead of its own copy. Relay moved {files.length === 1 ? 'it' : 'them'} into its copy (added with the rest of its work) and put your project back as it was.
      </div>
    );
  }
  if (kind === 'read_only_put_back') {
    const files = Array.isArray(item.payload.files) ? (item.payload.files as string[]) : [];
    return (
      <div className="notice notice-turn_failed" role="status">
        This agent is read only, and it changed {files.length} file{files.length === 1 ? '' : 's'}: {files.join(', ')}. Relay put {files.length === 1 ? 'it' : 'them'} back as {files.length === 1 ? 'it was' : 'they were'}.
      </div>
    );
  }
  if (kind === 'read_only_broken') {
    const files = Array.isArray(item.payload.files) ? (item.payload.files as string[]) : [];
    return (
      <div className="notice notice-turn_failed" role="alert">
        This agent is read only, and it changed {files.length} file{files.length === 1 ? '' : 's'}: {files.join(', ')}. Undo the change below if you did not want it.
      </div>
    );
  }
  if (kind === 'route') {
    return <div className="notice notice-route">{text(item)}</div>;
  }
  const reason = typeof item.payload.reason === 'string' ? REASONS[item.payload.reason] : undefined;
  const detail = text(item);
  const known = NOTICES[kind];
  return (
    <div className={`notice notice-${kind}`}>
      {/* A notice Relay has no wording of its own for is shown as it was written, never as its internal name */}
      {known ?? (detail || kind)}
      {known && reason ? `: ${reason}` : ''}
      {known && detail && !reason ? `: ${detail}` : ''}
    </div>
  );
}

/** A markdown file an agent wrote or changed is read as the page it makes; code opens as its diff. (Keeping or undoing a change still shows the diff.) */
export const opensAsPage = (file: Pick<FileChange, 'path' | 'status'>): boolean => file.status !== 'deleted' && /\.(md|markdown)$/i.test(file.path);

export function Edits({ files, actions }: { files: FileChange[]; actions: ItemActions }) {
  return (
    <div className="edits">
      <div className="k-label">
        {files.length} file{files.length === 1 ? '' : 's'} changed
      </div>
      <div className="k-files">
        {files.map((file) => (
          <FileRow key={file.path} path={file.path} added={file.added} removed={file.removed} status={file.status} onClick={() => (file.status === 'deleted' ? actions.openDiff(file.path) : actions.openFile(file.path))} title={file.status === 'deleted' ? 'What it was' : 'Open it in the Viewer (its changes are a button there)'} />
        ))}
      </div>
      <Previews pages={files.filter((file) => file.status !== 'deleted' && viewable.test(file.path)).map((file) => file.path)} actions={actions} />
    </div>
  );
}
