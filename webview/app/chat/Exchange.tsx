import { Fragment, memo, useEffect, useRef, useState, type ReactNode } from 'react';
import type { LoopStory, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { QuestionUpload, UploadedFileRef } from '../../../src/shared/contracts/items';
import type { Item } from '../../../src/shared/contracts/journal';
import { noteOf } from '../../../src/shared/notes';
import { ownQuestion } from '../../../src/shared/questions';
import { LINKS_SHOWN, linksOf, type ReplyLink } from '../../../src/shared/touched';
import { hostCapabilities } from '../hostCapabilities';
import { Button, DidNote, IconButton, RelayNote, coded } from '../kit';
import { formatBytes, useFileUploads } from '../uploads';
import { Deck, hasOverlay } from './Deck';
import { UploadTray } from './UploadTray';
import { Markdown } from '../Markdown';
import { STATE, useNow } from '../ui';
import { shortIds, type ItemActions } from './Items';
import { folderOf, queuedSaid, replyText, took, withoutSummary, workCounts, type Exchange, type Step, type StepKind } from './model';

/**
 * One exchange of a chat, drawn as signed off (the owner, 2026-11-27, docs/design/mockups/chat.html): what was sent
 * in, then one reply. The reply is who answered (and on which tool, when not its usual one), its work as one folded
 * line, the helpers it sent, its answer, what it asks, and one line for anything that happened to it. Its questions'
 * answers are the only buttons; everything else that can be opened is a link.
 */
export interface ExchangeActions extends ItemActions {
  /** A slice opened by its plan's path, or by the job building it. */
  openSlice?(specPath: string): void;
  /** A slice started from this chat, as its card (drawn by Relay's window, which knows the plan); none in a chat's own tab. */
  sliceCard?(specPath: string): ReactNode;
  openSliceOfRun?(runId: string): void;
  /**
   * A link under a reply as Relay's window draws it now: its name, how it stands this minute (the one rule of each
   * thing), and what opening it does. Undefined when the thing is no longer there. None in a chat's own tab.
   */
  linkOf?(link: ReplyLink): LinkShown | undefined;
  /** A message of the owner's still waiting to be sent, taken back: to edit it in the message box, or not to send it at all. */
  takeBack?(turnId: string, edit: boolean): void;
}

/** One link under a reply, as it is drawn: its name, its live word and colour, and where it goes. */
export interface LinkShown {
  label: string;
  word?: string;
  tone?: 'done' | 'work' | 'needs' | 'bad' | 'quiet';
  open(): void;
}

const ICONS: Record<StepKind, ReactNode> = {
  run: <path d="M3 4l3.5 4L3 12M8 12h5" fill="none" stroke="currentColor" strokeWidth="1.3" />,
  read: <path d="M4 2.5h5l3 3v8H4z M9 2.5v3h3" fill="none" stroke="currentColor" strokeWidth="1.2" />,
  edit: <path d="M3 13h3l7-7-3-3-7 7zM9 4l3 3" fill="none" stroke="currentColor" strokeWidth="1.2" />,
  know: <path d="M3 3h4.5v10H3zM8.5 3H13v10H8.5z" fill="none" stroke="currentColor" strokeWidth="1.2" />,
  relay: <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeDasharray="2.4 1.6" />,
  // (reasoning: a thought bubble, so it is told apart from the steps at a glance)
  think: (
    <>
      <path d="M4.2 9.6a2.6 2.6 0 0 1 .4-5.1 3 3 0 0 1 5.6-.4 2.4 2.4 0 0 1 2.4 3.1 2.2 2.2 0 0 1-1.6 3.8H5.4a1.9 1.9 0 0 1-1.2-1.4z" fill="none" stroke="currentColor" strokeWidth="1.15" />
      <circle cx="4.6" cy="12.4" r="1" fill="currentColor" />
      <circle cx="2.8" cy="14.3" r=".65" fill="currentColor" />
    </>
  ),
};
const StepIcon = ({ kind }: { kind: StepKind }) => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    {ICONS[kind]}
  </svg>
);
const Chevron = () => (
  <svg className="k-chev" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const text = (item: Item) => (typeof item.payload.text === 'string' ? item.payload.text : '');

interface ExchangeProps {
  exchange: Exchange;
  actions: ExchangeActions;
  agent: string;
  /** The slices built in this chat, named once in their block: what comes after says only what is new. */
  loopTitles?: string[];
}

/**
 * Whether an exchange would be drawn the same again: it was made from the same items at the same revisions
 * (`Exchange.sig`), for the same agent in the same folder; and, only where it shows them, its helpers and builds
 * stand as they did and its slices' cards are the same. What `actions` does is not compared: the chat hands
 * `ExchangeView` actions that always do the latest thing (ChatView), so a reply that did not change is not drawn
 * again when another one grows.
 */
export function sameExchange(before: ExchangeProps, next: ExchangeProps): boolean {
  const a = before.exchange;
  const b = next.exchange;
  if (a.sig !== b.sig || a.key !== b.key || before.agent !== next.agent || before.actions.cwd !== next.actions.cwd) {
    return false;
  }
  if ((before.loopTitles ?? []).join('\u0000') !== (next.loopTitles ?? []).join('\u0000')) {
    return false;
  }
  if ((b.helpers.length || b.loops.length) && (before.actions.nodes !== next.actions.nodes || before.actions.loops !== next.actions.loops)) {
    return false;
  }
  // (a link's word is live: drawn again when what the window knows of the plan changed)
  if (b.touched.length && before.actions.linkOf !== next.actions.linkOf) {
    return false;
  }
  return !b.built.length || before.actions.sliceCard === next.actions.sliceCard;
}

export const ExchangeView = memo(function ExchangeView({ exchange, actions, agent, loopTitles = [] }: ExchangeProps) {
  const { opening, turn } = exchange;
  const running = turn?.state === 'running';
  const queued = turn?.state === 'queued';
  const replied = running || exchange.shown.length > 0 || exchange.built.length > 0 || exchange.steps.length > 0 || exchange.answer.length > 0 || exchange.helpers.length > 0 || exchange.loops.length > 0 || exchange.questions.length > 0 || !!exchange.failure || !!exchange.limit || exchange.results.length > 0 || exchange.notes.length > 0 || exchange.edits.length > 0 || turn?.state === 'stopped';
  const quiet = opening?.kind === 'report' || opening?.kind === 'kickoff' || opening?.kind === 'task';
  // Several questions of the agent's own, open at once, are one deck, answered together; a card that guards
  // something (a permission, a decision) is always by itself
  const own = exchange.questions.filter(ownQuestion);
  const deck = own.length > 1 ? own : [];
  // A note from Relay is the whole exchange: what it suggests, and its buttons (or what became of it)
  const note = exchange.note ? noteOf(exchange.note) : undefined;
  const answerBox = useRef<HTMLDivElement>(null);
  if (note) {
    return (
      <section className="k-ex">
        {note.lines ? (
          // (what Relay did, line by line: a project just added, add-project.html, step 5)
          <DidNote head={note.head ?? 'What Relay did'} when={clock(note.at)} lines={note.lines} action={note.state === 'open' ? note.actions[0] : undefined} hint={note.hint} chose={note.state === 'done' ? note.chose : undefined} onAct={(action) => actions.note?.(note.id, action)} />
        ) : (
          <RelayNote when={clock(note.at)} text={note.text} state={note.state} chose={note.chose} did={note.did} actions={note.actions} onAct={(action) => actions.note?.(note.id, action)} />
        )}
      </section>
    );
  }
  // Where the agent was started fresh: one quiet line across the thread, what came before still above it
  if (exchange.fresh) {
    const who = typeof exchange.fresh.payload.agent === 'string' ? exchange.fresh.payload.agent : agent;
    return exchange.fresh.payload.noticeKind === 'fresh_start' ? (
      <div className="k-fresh" role="separator">
        <span className="k-in k-in-relay">
          <i aria-hidden="true" />
          {/* (Relay's own line when it says more: started from its notes, or carried on on another AI tool) */}
          <span>{typeof exchange.fresh.payload.text === 'string' && exchange.fresh.payload.text ? exchange.fresh.payload.text : `${who} started fresh here. It was given a summary of this conversation and of the project.`}</span>
        </span>
      </div>
    ) : (
      <section className="k-ex">
        <div className="k-ev k-ev-bad">
          <i aria-hidden="true" />
          <span>
            {who} could not be started fresh: {text(exchange.fresh)} Nothing was closed, and the conversation carries on as it was.
          </span>
        </div>
      </section>
    );
  }
  return (
    <section className="k-ex" data-turn={turn?.id}>
      {opening ? <OpeningView opening={opening} queued={queued} turnId={turn?.id} actions={actions} agent={agent} loopTitles={loopTitles} /> : null}
      {/* (a message still waiting for its chat's agent to start has no reply yet: why the agent did not start, or the sign-in it needs, is said under it) */}
      {queued
        ? exchange.notes
            .filter((item) => item.kind === 'notice' && item.payload.unsent === true)
            .map((item) =>
              item.payload.noticeKind === 'sign_in_needed' ? (
                <NoteLine key={item.itemId} item={item} actions={actions} />
              ) : (
                <div key={item.itemId} className="k-ev k-ev-bad">
                  <i aria-hidden="true" />
                  <span>{noticeSaid(item)}</span>
                </div>
              ),
            )
        : null}
      {replied && !queued ? (
        <div className="k-reply">
          <div className="k-rhead">
            <span className="k-av" aria-hidden="true">
              {agent.charAt(0).toUpperCase()}
            </span>
            <b>{agent}</b>
            {exchange.route ? <span className="k-rroute">{routeSaid(exchange.route, agent)}</span> : null}
          </div>
          <Work exchange={exchange} />
          {/* (a slice started here: its card, where it stands, updated in place, while the reply goes on) */}
          {exchange.built.map((specPath) => <Fragment key={specPath}>{actions.sliceCard?.(specPath)}</Fragment>)}
          {/* (while it works, its answer is written as it comes, in the place it has when done: nothing moves when it ends) */}
          {running ? (
            exchange.answer.length ? (
              <div className="k-answer k-answer-live" ref={answerBox} aria-live="off">
                <Markdown streaming text={shortIds(withoutSummary(exchange.answer.map(text).join('\n\n')))} onLink={actions.openLink} fileLinks />
              </div>
            ) : null
          ) : (
            <>
              <Helpers exchange={exchange} actions={actions} />
              {exchange.shown.map((path) => (
                <a key={path} className="k-shown" href="#" title="Open it" onClick={(event) => (event.preventDefault(), actions.openFile(path))}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M4 2.5h5l3 3v8H4z M9 2.5v3h3" fill="none" stroke="currentColor" strokeWidth="1.2" />
                  </svg>
                  <span>
                    <b>
                      {agent} showed you {path.split(/[\\/]/).pop()}
                    </b>
                    <small>{folderOf(path, actions.cwd)}</small>
                  </span>
                  <em>Open</em>
                </a>
              ))}
              {exchange.answer.length ? (
                <div className="k-answer" ref={answerBox}>
                  <Markdown text={shortIds(withoutSummary(exchange.answer.map(text).join('\n\n')))} onLink={actions.openLink} fileLinks />
                </div>
              ) : null}
              {exchange.notes.map((item) => (
                <NoteLine key={item.itemId} item={item} actions={actions} />
              ))}
              {exchange.limit ? (
                <div className={`k-ev ${exchange.limit.moved ? 'k-ev-quiet' : 'k-ev-bad'}`}>
                  <i aria-hidden="true" />
                  <span>{exchange.limit.text}</span>
                </div>
              ) : exchange.failure ? (
                <details className="k-ev k-ev-bad">
                  <summary>
                    <i aria-hidden="true" />
                    <span>
                      This reply failed: {exchange.failure.cause}.
                    </span>
                  </summary>
                  {exchange.failure.raw ? <pre>{exchange.failure.raw}</pre> : null}
                </details>
              ) : turn?.state === 'stopped' ? (
                <div className="k-ev k-ev-quiet">
                  <i aria-hidden="true" />
                  <span>Stopped</span>
                </div>
              ) : null}
              {exchange.results.map((item) => (
                // (a failure a later job cleared, `retireSliceResults`: quiet, never red, never green)
                <a key={item.itemId} className={`k-ev k-ev-${item.payload.state === 'failed' ? 'bad' : item.payload.state === 'superseded' ? 'quiet' : 'done'}`} href="#" title="Open the slice" onClick={(event) => (event.preventDefault(), typeof item.payload.specPath === 'string' && actions.openSlice?.(item.payload.specPath))}>
                  <i aria-hidden="true" />
                  <span>{text(item)}</span>
                </a>
              ))}
              {exchange.questions
                .filter((item) => !deck.includes(item))
                .map((item) => (
                  // (1 to 9 answer a question only when it is the one question there: never several at once)
                  <Ask key={item.itemId} item={item} actions={actions} agent={agent} keys={exchange.questions.length === 1} />
                ))}
              {deck.length ? <Deck key={deck[0].itemId} questions={deck} agent={agent} projectId={actions.projectId} onSend={(answers) => actions.answers?.(answers)} /> : null}
              <Files exchange={exchange} actions={actions} />
              <ReplyFoot exchange={exchange} actions={actions} quiet={quiet} answer={answerBox} />
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}, sameExchange);

/**
 * Relay's notice of the move, said once, as the engine worded it (`pickRoute`), after the agent's name: "runs on
 * Antigravity · gemini-4-neon: Claude Code's weekly limit is used up until Fri 5 pm." beside "Coder".
 */
export function routeSaid(route: string, agent: string): string {
  return route.startsWith(`${agent} `) ? route.slice(agent.length + 1) : route;
}

function OpeningView({ opening, queued, turnId, actions, agent, loopTitles }: { opening: NonNullable<Exchange['opening']>; queued: boolean; turnId?: string; actions: ExchangeActions; agent: string; loopTitles: string[] }) {
  const [shown, setShown] = useState<number | null>(null);
  // (a report or Relay's request is one line; the whole of it opens under it)
  const [whole, setWhole] = useState(false);
  if (opening.kind !== 'you') {
    const slice = opening.kind === 'kickoff' && opening.specPath ? opening.specPath.split('/').pop()?.replace(/\.md$/, '') : undefined;
    const said = opening.kind === 'report' ? shortIds(unsaid(opening.text, loopTitles)) : slice ? `Relay asked ${agent} to build ${slice}` : opening.kind === 'task' ? `Its task: ${shortIds(opening.text)}` : shortIds(opening.text);
    const link = opening.kind === 'report' ? 'Read its report' : opening.kind === 'task' ? 'Read the task' : 'Read the request';
    return (
      <>
        <div className={`k-in${opening.kind === 'report' ? '' : ' k-in-relay'}`}>
          <i aria-hidden="true" />
          <span>{said}</span>
          {' · '}
          <a href="#" aria-expanded={whole} onClick={(event) => (event.preventDefault(), setWhole(!whole))}>
            {whole ? 'Hide it' : link}
          </a>
        </div>
        {whole ? (
          <div className="k-in-whole">
            <Markdown text={shortIds(text(opening.item).replace(/^\[\w+\][^\n]*\n(?:\w+: \S+\n)*\n*/, ''))} onLink={actions.openLink} fileLinks />
          </div>
        ) : null}
      </>
    );
  }
  const images = Array.isArray(opening.item.payload.images) ? (opening.item.payload.images as { mimeType: string; data: string }[]) : [];
  const files = Array.isArray(opening.item.payload.files) ? (opening.item.payload.files as { path: string; name: string }[]) : [];
  return (
    <div className={queued ? 'k-you k-you-queued' : 'k-you'}>
      {opening.answering ? (
        <span className="k-you-re" title={opening.answers && opening.answers.length > 1 ? `${agent}’s ${opening.answering}` : opening.answering}>
          ↩ Answering {agent}: {opening.answering}
        </span>
      ) : null}
      {/* (several questions answered together: one message, a line per answer) */}
      {opening.answers ? (
        <span className="k-answers">
          {opening.answers.map((entry, index) => (
            <span key={index} className="k-ans">
              <span className="k-ans-q">{entry.question}</span>
              <span className="k-ans-a">{entry.answer ?? 'Skipped'}</span>
            </span>
          ))}
        </span>
      ) : null}
      {opening.text}
      {images.length ? (
        <div className="k-you-pics">
          {images.map((image, index) => (
            <button key={index} type="button" title="See it full size" onClick={() => setShown(index)}>
              <img alt={`Picture ${index + 1}`} src={`data:${image.mimeType};base64,${image.data}`} />
            </button>
          ))}
        </div>
      ) : null}
      {files.length ? (
        <div className="k-you-att">
          {files.map((file: UploadedFileRef) => {
            const binaryExt = /\.(apk|so|dylib|dll|exe|bin|dmg|zip|tar|gz|tgz|7z|rar|db|sqlite|sqlite3|dump|wasm|jar|ipa)$/i.test(file.name);
            const metaTitle = [file.path, typeof file.size === 'number' ? formatBytes(file.size) : '', file.sha256 ? `sha256: ${file.sha256.slice(0, 12)}` : ''].filter(Boolean).join(' · ');
            return binaryExt && file.uploadId ? (
              <span key={file.path} className="rl-up-att" title={metaTitle}>
                {file.name}
                {typeof file.size === 'number' ? ` (${formatBytes(file.size)})` : ''}
              </span>
            ) : (
              <button key={file.path} type="button" title={metaTitle} onClick={() => actions.openFile(file.path)}>
                {file.name}
                {typeof file.size === 'number' ? ` (${formatBytes(file.size)})` : ''}
              </button>
            );
          })}
        </div>
      ) : null}
      {shown !== null && images[shown] ? <Lightbox images={images} at={shown} onAt={setShown} /> : null}
      {queued ? (
        // (waiting: not filled, a dashed edge, and what it waits for; Edit puts it back in the box, Cancel takes it back)
        <span className="k-you-t k-you-wait">
          <span className="codicon codicon-clock" aria-hidden="true" />
          {queuedSaid(agent)}
          {turnId && actions.takeBack ? (
            <>
              <Button variant="quiet" size="sm" onClick={() => actions.takeBack?.(turnId, true)}>
                Edit
              </Button>
              <Button variant="quiet" size="sm" onClick={() => actions.takeBack?.(turnId, false)}>
                Cancel
              </Button>
            </>
          ) : null}
        </span>
      ) : (
        <span className="k-you-t">{clock(opening.item.createdAt)}</span>
      )}
    </div>
  );
}

/**
 * The reply's work as one line: "Worked 2m 44s · 12 commands · 4 files read · 3 knowledge", opened to its steps and
 * reasoning in the order they came. While it works: "Working · 0:12", open, the step under way lit.
 */
function Work({ exchange }: { exchange: Exchange }) {
  const { turn, steps } = exchange;
  const running = turn?.state === 'running';
  const now = useNow(running);
  // (open while it works, folded once it ends, as the mock-up has it: what it thought is never left open above its
  // answer, where it read as the reply itself. Opened by the owner, it stays open)
  const [opened, setOpened] = useState(false);
  const open = running || opened;
  const actual = steps.filter((step) => step.kind !== 'think');
  if (!actual.length && !running) {
    return null;
  }
  const started = turn?.startedAt ?? null;
  const spent = started === null ? '' : took((running ? now : (turn?.endedAt ?? now)) - started);
  const last = steps.length - 1;
  return (
    <details className="k-work" open={open} onToggle={(event) => (running ? undefined : setOpened(event.currentTarget.open))}>
      <summary>
        {running ? <span className="k-wspin" aria-hidden="true" /> : <Chevron />}
        <span className={running ? 'k-wlive' : undefined}>{running ? `Working${spent ? ` · ${clockOf(spent)}` : ''}` : [`Worked${spent ? ` ${spent}` : ''}`, workCounts(steps)].filter(Boolean).join(' · ')}</span>
      </summary>
      {steps.length ? (
        <ol className="k-steps">
          {steps.map((step, index) => (
            <StepRow key={step.id} step={step} now={running && index === last} />
          ))}
        </ol>
      ) : null}
    </details>
  );
}

/** "2m 44s" as a running clock: "2:44". */
const clockOf = (spent: string) => {
  const match = /^(?:(\d+)m )?(\d+)s$/.exec(spent);
  return match ? `${match[1] ?? 0}:${match[2].padStart(2, '0')}` : spent;
};

function StepRow({ step, now }: { step: Step; now: boolean }) {
  const [open, setOpen] = useState(false);
  if (step.kind === 'think') {
    return (
      <li className={`k-step k-step-think${open ? ' k-step-open' : ''}`} onClick={() => setOpen(!open)}>
        <StepIcon kind="think" />
        <span>{step.text}</span>
      </li>
    );
  }
  return (
    <li className={`k-step${now ? ' k-step-now' : ''}`}>
      <StepIcon kind={step.kind} />
      <span>
        {step.text}
        {step.path ? (
          <>
            {' '}
            <code>{step.path}</code>
          </>
        ) : null}
      </span>
    </li>
  );
}

/** A slice being built names it once, in its heading: its helpers' rows and what comes after say only what is new. */
export const unsaid = (said: string, titles: string[]): string => {
  let left = said;
  for (const title of titles) {
    left = left.replace(title, '');
  }
  return left.replace(/:\s*$/, '').replace(/:\s*\(/, ', (').replace(/\(round (\d+)\)/, 'round $1').replace(/,\s*$/, '').trim();
};

/** Helpers a reply sent, a row each that opens its chat; under the slice they build, when they build one. */
function Helpers({ exchange, actions }: { exchange: Exchange; actions: ExchangeActions }) {
  const loop = exchange.loops[0];
  const story: LoopStory | undefined = loop ? actions.loops?.get(String(loop.payload.loopId)) : undefined;
  if (!exchange.helpers.length && !loop) {
    return null;
  }
  const titles = exchange.loops.map((item) => String(item.payload.title ?? '')).filter(Boolean);
  const head = loop ? (
    <a className="k-hh k-hh-loop" href="#" title="Open the slice" onClick={(event) => (event.preventDefault(), story ? actions.openSliceOfRun?.(story.runId) : undefined)}>
      <i aria-hidden="true" />
      Building {String(loop.payload.title ?? story?.title ?? '')}
    </a>
  ) : (
    <div className="k-hh">Sent to {exchange.helpers.length === 1 ? String(exchange.helpers[0].payload.agent ?? 'a helper') : `${exchange.helpers.length} helpers`}</div>
  );
  return (
    <div className="k-helpers">
      {head}
      {exchange.helpers.map((item) => {
        const node: WorkNode | undefined = actions.nodes?.get(String(item.payload.dispatchId));
        const word = node ? (node.word ?? STATE[node.state].word) : '';
        const tone = node ? (node.tone ?? STATE[node.state].tone) : 'idle';
        const sessionId = node?.sessionId ?? (typeof item.payload.workerSessionId === 'string' ? item.payload.workerSessionId : undefined);
        return <HelperRow key={item.itemId} agent={String(item.payload.agent ?? node?.agent ?? '')} title={unsaid(String(item.payload.title ?? node?.headline ?? ''), titles) || 'Build'} word={word} tone={tone} onOpen={sessionId ? () => actions.openChat?.(sessionId) : undefined} />;
      })}
    </div>
  );
}

/** One helper as a row: its agent, its title (one line, cut with "…") and its state word. It opens its chat. The "Sent to N helpers" card and the chat head's helpers pill both draw it. */
export function HelperRow({ agent, title, word, tone, onOpen, role }: { agent: string; title: string; word: string; tone: string; onOpen?(): void; role?: 'menuitem' }) {
  return (
    <a href="#" role={role} className={`k-helper k-helper-${tone}`} title={`Open ${agent || 'its'} chat`} onClick={(event) => (event.preventDefault(), onOpen?.())}>
      <i aria-hidden="true" />
      <b>{agent}</b>
      <span>{title}</span>
      <em>{word}</em>
    </a>
  );
}

/**
 * What the agent asks: at the end of its reply, in the question colour, each answer a full-width row (1 to 9 on the
 * keyboard answers too, while it is the one question there). An agent's own question also has a box for the owner's
 * own words, with Send. The only buttons in a chat.
 */
function Ask({ item, actions, agent, keys = true }: { item: Item; actions: ExchangeActions; agent: string; keys?: boolean }) {
  const options = Array.isArray(item.payload.options) ? (item.payload.options as { id: string; label: string; description?: string }[]) : [];
  const questionId = String(item.payload.questionId);
  const own = ownQuestion(item);
  const uploadSpec = own && item.payload.upload && typeof item.payload.upload === 'object' ? (item.payload.upload as QuestionUpload) : undefined;
  const canUpload = own && Boolean(actions.projectId) && hostCapabilities().usesBrowserFileUpload;
  const uploads = useFileUploads(canUpload ? actions.projectId : undefined);
  // 1 to 9 answer an agent's own question only — never a permission/guard card, never while uploading, and never behind an overlay
  const canKey = keys && own && !uploads.uploading;
  const [typed, setTyped] = useState('');
  const canSendOwn = Boolean(typed.trim()) || uploads.readyFiles.length > 0;
  const pickOption = (optionId: string) => {
    if (uploads.uploading) {
      return;
    }
    const files = uploads.readyFiles.length ? uploads.readyFiles : undefined;
    uploads.clearAfterSend();
    actions.answer(questionId, { optionId, ...(files ? { files } : {}) });
  };
  const send = () => {
    if (uploads.uploading || !canSendOwn) {
      return;
    }
    const files = uploads.readyFiles.length ? uploads.readyFiles : undefined;
    uploads.clearAfterSend();
    actions.answer(questionId, { text: typed.trim(), ...(files ? { files } : {}) });
  };
  useEffect(() => {
    if (!options.length || !canKey) {
      return;
    }
    const key = (event: KeyboardEvent) => {
      if (hasOverlay()) {
        return;
      }
      const typing = event.target instanceof HTMLElement && event.target.closest('textarea, input, select, [contenteditable="true"]') !== null;
      const index = Number(event.key) - 1;
      if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey && index >= 0 && index < Math.min(9, options.length)) {
        event.preventDefault();
        pickOption(options[index].id);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [questionId, options.length, canKey, uploads.readyFiles]);
  return (
    <div className="k-ask" role="group" aria-label={`${agent} asks`}>
      <div className="k-ask-head">{item.payload.questionKind === 'permission' ? 'Permission needed' : `${agent} asks`}</div>
      <div className="k-ask-q">{coded(String(item.payload.title ?? ''))}</div>
      {options.length ? (
        <div className="k-ask-opts">
          {options.map((option, index) => (
            <button key={option.id} type="button" className="k-ask-opt" disabled={uploads.uploading} onClick={() => pickOption(option.id)}>
              {canKey ? index < 9 ? <kbd>{index + 1}</kbd> : <span /> : null}
              <span>
                {option.label}
                {option.description ? <small>{option.description}</small> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {canUpload ? (
        <UploadTray
          entries={uploads.entries}
          notice={uploads.notice}
          upload={uploadSpec}
          mode={uploadSpec ? 'dropzone' : 'compact'}
          onAddFiles={uploads.addFiles}
          onRetry={uploads.retry}
          onRemove={(id) => uploads.remove(id, true)}
        />
      ) : null}
      {own ? (
        <div className="k-own">
          <input className="k-input k-ask-own" type="text" placeholder={options.length ? 'Something else…' : 'Your answer'} aria-label="Your own answer" value={typed} onChange={(event) => setTyped(event.target.value)} onKeyDown={(event) => (event.key === 'Enter' && !event.nativeEvent.isComposing ? (event.preventDefault(), send()) : undefined)} />
          <Button size="sm" disabled={uploads.uploading || !canSendOwn} onClick={send}>
            {uploads.uploading ? `Uploading… ${uploads.percent}%` : 'Send'}
          </Button>
        </div>
      ) : !options.length ? (
        <div className="k-ask-hint">Answer below.</div>
      ) : null}
    </div>
  );
}

/** Anything else that happened in a reply that the owner may need, as one quiet line (signing in has its buttons). */
function NoteLine({ item, actions }: { item: Item; actions: ExchangeActions }) {
  if (item.kind === 'user_message') {
    return <div className="k-you">{text(item)}</div>;
  }
  if (item.payload.noticeKind === 'sign_in_needed') {
    const methods = Array.isArray(item.payload.methods) ? (item.payload.methods as { id: string; name: string; description?: string }[]) : [];
    return (
      <div className="k-ask" role="group" aria-label="Sign in needed">
        <div className="k-ask-head">Sign in needed</div>
        <div className="k-ask-q">This agent's AI tool needs you to sign in before it can work.</div>
        <div className="k-ask-opts">
          {methods.map((method) => (
            <button key={method.id} type="button" className="k-ask-opt" title={method.description} onClick={() => actions.signIn?.(method.id)}>
              <span>{method.name}</span>
            </button>
          ))}
        </div>
        {!methods.length ? <div className="k-ask-hint">It offers no way to sign in from here. Sign in with its own command line tool, then say continue.</div> : null}
      </div>
    );
  }
  // (an agent about to start an installed app: said before macOS may ask about it; nothing to answer)
  if (item.payload.noticeKind === 'app_heads_up') {
    return (
      <div className="k-ask" role="status" aria-label="Heads-up">
        <div className="k-ask-head">Heads-up</div>
        <div className="k-ask-q">{text(item)}</div>
      </div>
    );
  }
  return (
    <div className="k-ev k-ev-quiet">
      <i aria-hidden="true" />
      <span>{noticeSaid(item)}</span>
    </div>
  );
}

const NOTICES: Record<string, string> = {
  turn_limited: 'This reply ended early',
  runner_exited: "The agent's AI tool stopped",
  runner_start_failed: "The agent's AI tool could not be started",
  resume_busy: 'This chat could not be continued yet',
  context_not_restored: 'The AI tool started afresh: it does not remember the conversation above',
};
const REASONS: Record<string, string> = {
  max_tokens: 'it reached the output limit',
  max_turn_requests: 'it reached the limit of steps for one reply',
  refusal: 'the model refused',
  runner_exited: 'its AI tool closed',
};
/** A notice in words: Relay's own, with its reason; one Relay has no words for, as it was written. */
export function noticeSaid(item: Item): string {
  const kind = String(item.payload.noticeKind ?? '');
  const reason = typeof item.payload.reason === 'string' ? REASONS[item.payload.reason] : undefined;
  const detail = text(item);
  if (kind === 'setting_unavailable' || kind === 'setting_refused') {
    return `Its AI tool does not offer ${String(item.payload.setting)} "${String(item.payload.wanted)}" here, so it runs on the tool's own choice`;
  }
  // A start that failed while the owner's message waited for it: what Relay tried, why, and that the message is kept
  if (item.payload.unsent === true && (kind === 'runner_start_failed' || kind === 'resume_busy')) {
    const why = kind === 'resume_busy' ? 'its earlier conversation is still in use by its AI tool' : detail;
    return `Relay tried ${item.payload.tried === 2 ? 'twice' : 'once'} to start this chat's AI tool and it did not start${why ? `: ${why.replace(/\.$/, '')}` : ''}. Your message is kept: it is sent when the chat's agent is started again.`;
  }
  const known = NOTICES[kind];
  return known ? `${known}${reason ? `: ${reason}` : detail ? `: ${detail}` : ''}` : detail || kind;
}

/**
 * The foot of a reply, one line that never wraps (the owner, 2026-11-30, docs/design/mockups/question-cards.html, C):
 * the links Relay adds from what the reply's Relay calls touched (`linksOf`; never a slice whose card is above; at most three, then "+N"), "Nothing
 * changed" when it changed nothing, and at its end "Copy reply", which copies the whole reply as it was written.
 */
function ReplyFoot({ exchange, actions, quiet, answer }: { exchange: Exchange; actions: ExchangeActions; quiet: boolean; answer: { current: HTMLDivElement | null } }) {
  // (a slice whose card the reply shows is not linked again: the card opens it)
  const links = actions.linkOf ? linksOf(exchange.touched, (link) => !!actions.linkOf?.(link), actions.sliceCard ? exchange.built : []).flatMap((link) => ((shown) => (shown ? [shown] : []))(actions.linkOf?.(link))) : [];
  // (a report or Relay's own request ends without one: it is not the owner's own question)
  const nothing = !exchange.edits.length && !quiet && !exchange.failure && !exchange.limit && exchange.turn?.state !== 'stopped';
  const words = replyText(exchange);
  if (!links.length && !nothing && !words) {
    return null;
  }
  const shown = links.slice(0, LINKS_SHOWN);
  return (
    <div className="c-foot">
      {links.length ? (
        <div className="c-links" aria-label="Where this is in Relay">
          {shown.map((link) => (
            <a key={link.label} href="#" className={`k-ev c-chip ${link.word ? `c-${link.tone ?? 'quiet'}` : 'c-go'}`} onClick={(event) => (event.preventDefault(), link.open())}>
              {link.word ? <i aria-hidden="true" /> : null}
              <span>{link.label}</span>
              {link.word ? <span className="c-st">{link.word}</span> : <span className="c-arrow" aria-hidden="true">→</span>}
            </a>
          ))}
          {links.length > shown.length ? <span className="k-ev c-chip c-more">+{links.length - shown.length}</span> : null}
        </div>
      ) : null}
      {nothing ? <span className="k-foot">Nothing changed</span> : null}
      <span className="k-grow" />
      {words ? <CopyReply text={words} answer={answer} /> : null}
    </div>
  );
}

/** How long "Copied" shows after a reply was copied. */
export const COPIED_MS = 2000;

/** Copies a reply's whole text; where writing to the clipboard is refused, its text is selected instead, to copy by hand. */
function CopyReply({ text, answer }: { text: string; answer: { current: HTMLDivElement | null } }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const select = () => {
    const box = answer.current;
    const selection = typeof window === 'undefined' ? null : window.getSelection();
    if (box && selection) {
      selection.selectAllChildren(box);
    }
  };
  const copy = () => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard?.writeText) {
      return select();
    }
    void clipboard.writeText(text).then(() => setCopied(true), select);
  };
  return <IconButton icon={copied ? 'check' : 'copy'} label="Copy reply" title={copied ? 'Copied' : 'Copy reply'} size="sm" className="c-copy" onClick={copy} />;
}

/** What the reply changed, one line opened to its files. */
function Files({ exchange, actions }: { exchange: Exchange; actions: ExchangeActions }) {
  const { edits } = exchange;
  if (!edits.length) {
    return null;
  }
  const added = edits.reduce((sum, file) => sum + (file.added ?? 0), 0);
  return (
    <details className="k-edited">
      <summary>
        <Chevron />
        <span>
          Changed {edits.length} file{edits.length === 1 ? '' : 's'}
          {added ? ` · +${added}` : ''}
        </span>
      </summary>
      <ul>
        {edits.map((file) => (
          <li key={file.path}>
            <a href="#" title="Open the change" onClick={(event) => (event.preventDefault(), file.status === 'deleted' ? actions.openDiff(file.path) : actions.openFile(file.path))}>
              {file.path}
            </a>
            <span>{file.added === null || file.removed === null ? 'binary' : `+${file.added}${file.removed ? ` −${file.removed}` : ''}`}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * A picture the owner sent, full size over the window (the owner, 2026-11-27): Escape, a click outside it or ✕
 * closes it; ← and → move between the pictures of the same message.
 */
export function Lightbox({ images, at, onAt }: { images: { mimeType: string; data: string }[]; at: number; onAt(index: number | null): void }) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onAt(null);
      } else if (event.key === 'ArrowRight' && at < images.length - 1) {
        onAt(at + 1);
      } else if (event.key === 'ArrowLeft' && at > 0) {
        onAt(at - 1);
      }
    };
    // (before anything else hears Escape: a panel under it stays open)
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [at, images.length]);
  const image = images[at];
  return (
    <div className="k-lightbox" role="dialog" aria-label={`Picture ${at + 1} of ${images.length}`} onClick={(event) => (event.target === event.currentTarget ? onAt(null) : undefined)}>
      <img alt={`Picture ${at + 1}`} src={`data:${image.mimeType};base64,${image.data}`} />
      <button type="button" className="k-lightbox-close" aria-label="Close" onClick={() => onAt(null)}>
        ✕
      </button>
      {images.length > 1 ? (
        <span className="k-lightbox-n">
          {at + 1} / {images.length}
        </span>
      ) : null}
    </div>
  );
}
