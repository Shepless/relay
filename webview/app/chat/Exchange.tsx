import { Fragment, memo, useRef, useState, type ReactNode } from 'react';
import type { UploadedFileRef } from '../../../src/shared/contracts/items';
import { noteOf } from '../../../src/shared/notes';
import { ownQuestion } from '../../../src/shared/questions';
import type { ReplyLink } from '../../../src/shared/touched';
import { Button, DidNote, RelayNote } from '../kit';
import { formatBytes } from '../uploads';
import { Deck } from './Deck';
import { Markdown } from '../Markdown';
import { shortIds, type ItemActions } from './Items';
import { folderOf, queuedSaid, withoutSummary, type Exchange } from './model';
import { Ask, Helpers, NoteLine, Work, unsaid } from './exchangeWork';
import { Files, Lightbox, ReplyFoot, noticeSaid, text } from './exchangeFoot';

export { HelperRow, unsaid } from './exchangeWork';
export { COPIED_MS, Lightbox, noticeSaid } from './exchangeFoot';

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

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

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

