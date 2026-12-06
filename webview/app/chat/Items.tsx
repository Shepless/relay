import { Button } from '../Button';
import { stepTitle } from '../../../src/shared/steps';
import type { LoopStory, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { UploadedFileRef } from '../../../src/shared/contracts/items';
import type { Item } from '../../../src/shared/contracts/journal';
import { Markdown } from '../Markdown';
import { Icon, RelayMark, elapsed, safeDecode, useNow } from '../ui';
import { Mark as NextMark, statusOfWork } from '../next/status';
import { turnEndLabel, type TurnBlock } from './model';
import { Checklist, HandoverLine, JobCard, Mark, QuestionCard, WorkerCard, shortIds } from './itemCards';
import { Edits, Notice, Previews, VIEWABLE, text } from './itemNotices';
import { ToolRow } from './itemTools';

export { Checklist, HandoverLine, JobCard, LoopLines, Mark, QuestionCard, WorkerCard, checklistOf, shortIds } from './itemCards';
export { Edits, Notice, Previews, opensAsPage } from './itemNotices';
export { FileRef, ToolRow } from './itemTools';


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

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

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

