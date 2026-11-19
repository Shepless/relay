import { useState } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import { relativeInside } from '../../../src/shared/contracts/changes';
import type { LoopStory, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item } from '../../../src/shared/contracts/journal';
import { Markdown } from '../Markdown';
import { AgentNode, Icon, LoopCard, RelayMark, timing, useNow } from '../ui';
import { changeCounts, turnEndLabel, type TurnBlock } from './model';

/** What the items can ask of the view around them. */
export interface ItemActions {
  cwd: string | null;
  openLink(href: string): void;
  openFile(path: string, line?: number): void;
  openDiff(path: string): void;
  answer(questionId: string, answer: { optionId: string } | { text: string } | { cancel: true }): void;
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

/** The HTML files a piece of text names, each once: what an agent made that can be looked at, not only read. */
export function pagesIn(text: string): string[] {
  return [...new Set([...text.matchAll(/(?<![\w/:.@-])(?:~?\/)?(?:[\w.@+-]+\/)*[\w.@+-]+\.html?(?![\w.-])/g)].map((match) => match[0]))];
}

/** A button per page an agent made: one click shows it as a page, beside the chat. */
export function Previews({ pages, actions }: { pages: string[]; actions: ItemActions }) {
  if (!pages.length || !actions.preview) {
    return null;
  }
  return (
    <div className="previews">
      {pages.map((page) => (
        <button type="button" key={page} className="btn sm preview" title={`Show ${page} as a page`} onClick={() => actions.preview?.(page)}>
          <Icon name="eye" /> Preview {page.split('/').slice(-2).join('/')}
        </button>
      ))}
    </div>
  );
}

/** What Relay's own tools do, in plain words: a chat shows what happened, not a tool's name. */
const RELAY_STEPS: Record<string, string> = {
  run_create: 'Started a job',
  task_create: 'Wrote up a task',
  worker_start: 'Handed the task over',
  worker_stop: 'Stopped a helper',
  worker_read: "Read a helper's work",
  run_finish: 'Closed the job',
  send: 'Sent a message to an agent',
  reply: 'Answered an agent',
  inbox: 'Read its messages',
  gate_create: 'Asked you for a decision',
  gate_resolve: 'Recorded a decision',
  review_loop_start: 'Started a build, check and review',
  spec_signoff_start: 'Asked for a spec to be signed off',
  check_start: 'Started the tests',
  roadmap_status: 'Read the plan',
  write_report: 'Saved a report',
  report_done: 'Reported back',
  ask: 'Asked its coordinator a question',
  status: 'Gave a progress update',
  ask_user: 'Asked you a question',
  knowledge_get: 'Read a knowledge topic',
};

/** A step's title as the chat shows it: Relay's own tools by what they do, anything else as the tool named it. */
export function stepTitle(item: Item): string {
  const raw = (typeof item.payload.title === 'string' && item.payload.title ? item.payload.title : String(item.payload.runnerTool ?? item.payload.toolKind ?? 'Tool')).split('\n')[0];
  const relay = /(?:^|_)relay(?:__|[.:/])(\w+)/.exec(raw)?.[1];
  if (relay && RELAY_STEPS[relay]) {
    const input = item.payload.rawInput as { agent?: unknown; title?: unknown } | undefined;
    return relay === 'worker_start' && typeof input?.agent === 'string' ? `Handed the task to ${input.agent}` : relay === 'task_create' && typeof input?.title === 'string' ? `Wrote up a task: ${input.title}` : RELAY_STEPS[relay];
  }
  return raw === 'ToolSearch' ? 'Looked up its tools' : raw;
}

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

export function TurnView({ block, actions }: { block: TurnBlock; actions: ItemActions }) {
  const ended = turnEndLabel(block.turn);
  const spoke = block.entries.some((item) => item.kind === 'assistant_message' || item.kind === 'tool_call' || item.kind === 'reasoning') || !!block.summary;
  return (
    <section className={`turn turn-${block.turn?.state ?? 'none'}`} data-turn={block.turn?.id}>
      {block.opening ? <Opening item={block.opening} queued={block.turn?.state === 'queued'} actions={actions} /> : null}
      {spoke && actions.agent ? (
        <div className="byline">
          <span className="agent-face" aria-hidden="true">
            <Icon name={actions.iconOf?.(actions.agent) ?? 'person'} />
          </span>
          <span className="node-agent">{actions.agent}</span>
        </div>
      ) : null}
      {flowOf(block.entries).map((part) => (part.kind === 'steps' ? <Steps key={part.items[0].itemId} items={part.items} actions={actions} /> : <Entry key={part.item.itemId} item={part.item} actions={actions} />))}
      {block.summary ? (
        <div className="summary">
          <Markdown text={text(block.summary)} onLink={actions.openLink} />
          <Previews pages={pagesIn(text(block.summary))} actions={actions} />
        </div>
      ) : null}
      {block.edits.length ? <Edits files={block.edits} actions={actions} /> : null}
      {ended && block.turn?.state !== 'queued' ? <div className={`turn-end turn-end-${block.turn?.state}`}>{ended}</div> : null}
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
 * What opened a turn. The user's own message is a bubble on the right. A message from another agent
 * is a card that says who it is from and what it is (a report back, a question, a task), with its
 * full text one click away: the agent's reply underneath says what it made of it.
 */
function Opening({ item, queued, actions }: { item: Item; queued: boolean; actions: ItemActions }) {
  const from = typeof item.payload.from === 'string' ? item.payload.from : undefined;
  const source = typeof item.payload.source === 'string' ? item.payload.source : 'user';
  const images = Array.isArray(item.payload.images) ? (item.payload.images as { mimeType: string; data: string }[]) : [];
  if (source === 'mail' || source === 'dispatch') {
    const mail = parseMail(text(item));
    const kind = source === 'dispatch' ? 'dispatch' : (mail.kind ?? '');
    const back = kind === 'worker_done' || kind === 'answer';
    const card = (
      <details className={`handover${back ? ' back' : ''}${kind === 'escalation' ? ' alert' : ''}`} open={source === 'dispatch'}>
        <summary>
          <span className="agent-face" aria-hidden="true">
            <Icon name={from && from !== 'Relay' ? (actions.iconOf?.(from) ?? 'person') : 'bell'} />
          </span>
          <span className="handover-who">
            <b>{from ?? 'Another agent'}</b> {MAIL_LEAD[kind] ?? 'sent a message'}
          </span>
          <span className="handover-subject">{mail.subject}</span>
          <Icon name={back ? 'reply' : 'arrow-right'} />
        </summary>
        <div className="handover-body">
          <Markdown text={mail.body || mail.subject} onLink={actions.openLink} />
        </div>
      </details>
    );
    return (
      <>
        {card}
        <Previews pages={pagesIn(text(item))} actions={actions} />
      </>
    );
  }
  return (
    <div className={`opening opening-${source}`}>
      {source !== 'user' ? <div className="label">Relay</div> : null}
      {queued ? <div className="label">Waiting to send</div> : null}
      <div className="opening-text">{text(item)}</div>
      {images.map((image, index) => (
        <img key={index} className="attachment" alt="Attached image" src={`data:${image.mimeType};base64,${image.data}`} />
      ))}
    </div>
  );
}

function Entry({ item, actions }: { item: Item; actions: ItemActions }) {
  switch (item.kind) {
    case 'assistant_message':
      return (
        <div className="message">
          <Markdown text={text(item)} onLink={actions.openLink} />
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
      return <QuestionCard item={item} actions={actions} />;
    case 'notice':
      if (item.payload.noticeKind === 'sign_in_needed') {
        const methods = Array.isArray(item.payload.methods) ? (item.payload.methods as { id: string; name: string; description?: string }[]) : [];
        return (
          <div className="question question-open" role="alert">
            <div className="label">Sign in needed</div>
            <div className="question-title">This agent's AI tool needs you to sign in before it can work.</div>
            <div className="question-actions">
              {methods.map((method) => (
                <button type="button" key={method.id} className="primary" title={method.description} onClick={() => actions.signIn?.(method.id)}>
                  {method.name}
                </button>
              ))}
            </div>
            {!methods.length ? <div className="question-result">It offers no way to sign in from here. Sign in with its own command line tool, then press Continue.</div> : null}
          </div>
        );
      }
      if (item.payload.noticeKind === 'loop') {
        const story = actions.loops?.get(String(item.payload.loopId));
        return story ? <LoopInChat story={story} actions={actions} /> : null;
      }
      if (item.payload.noticeKind === 'worker') {
        const dispatchId = String(item.payload.dispatchId);
        if (actions.inLoop?.has(dispatchId)) {
          return null;
        }
        const node = actions.nodes?.get(dispatchId);
        return node ? <HelperCard node={node} actions={actions} /> : <WorkerCard item={item} actions={actions} />;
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
  const state = typeof item.payload.state === 'string' ? item.payload.state : 'pending';
  const title = stepTitle(item);
  const locations = Array.isArray(item.payload.locations) ? (item.payload.locations as { path?: unknown; line?: unknown }[]).filter((location) => typeof location.path === 'string') : [];
  const detail = toolDetail(item);
  return (
    <div className={`tool tool-${state}`} data-call={String(item.payload.callId ?? '')}>
      <button type="button" className="tool-head" aria-expanded={open} disabled={!detail} onClick={() => setOpen(!open)}>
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
      parts.push(String(piece.content.text));
    } else if (piece?.type === 'diff' && typeof piece.path === 'string') {
      parts.push(`Changed ${piece.path}`);
    }
  }
  if (!parts.length && item.payload.rawOutput !== undefined) {
    parts.push(typeof item.payload.rawOutput === 'string' ? item.payload.rawOutput : JSON.stringify(item.payload.rawOutput, null, 2));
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
  return (
    <div className={`question question-${state}`} role={state === 'open' ? 'alert' : undefined}>
      <div className="question-head">
        <div className="label">{item.payload.questionKind === 'permission' ? 'Permission needed' : 'Question'}</div>
        {state === 'open' && own ? (
          <button type="button" className="icon-btn" title="Dismiss this question" aria-label="Dismiss this question" onClick={() => actions.answer(questionId, { cancel: true })}>
            <span className="codicon codicon-close" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="question-title">{String(item.payload.title ?? '')}</div>
      {state === 'open' ? (
        <div className="question-actions">
          {options.map((option) => (
            <button type="button" key={option.id} className={option.kind?.startsWith('reject') ? 'secondary' : 'primary'} onClick={() => actions.answer(questionId, { optionId: option.id })}>
              {option.label}
            </button>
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
              <button type="button" className="primary" disabled={!typed.trim()} onClick={send}>
                Answer
              </button>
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
          <button type="button" className="link" onClick={() => actions.openChat?.(sessionId)}>
            Open its chat
          </button>
        ) : null}
      </div>
    </details>
  );
}

/** A helper as it is now: "Lead → Coder", what it is on, its state in words, and what it is doing. */
function HelperCard({ node, actions }: { node: WorkNode; actions: ItemActions }) {
  const now = useNow(timing(node));
  return (
    <div className="chat-node handoff">
      <div className="handoff-label">
        <Icon name="arrow-right" /> Handed to {node.agent}
      </div>
      <AgentNode node={node} from={actions.agent} now={now} actions={{ openChat: (id) => actions.openChat?.(id), stop: actions.stop, openLink: actions.openLink }} />
    </div>
  );
}

/** A whole build, check and review in the chat that asked for it: one card, with the agents on it inside. */
function LoopInChat({ story, actions }: { story: LoopStory; actions: ItemActions }) {
  // One row per agent: an agent given a second try is the same chat, on its latest attempt
  const nodes = [...new Map(story.dispatchIds.map((id) => actions.nodes?.get(id)).filter((node): node is WorkNode => !!node).map((node) => [node.sessionId, node])).values()];
  const now = useNow(nodes.some(timing));
  return (
    <LoopCard story={story} onOpenJob={actions.openJob ? () => actions.openJob?.(story.runId) : undefined}>
      {nodes.map((node) => (
        <AgentNode key={node.sessionId} node={node} from={actions.agent} now={now} actions={{ openChat: (id) => actions.openChat?.(id), stop: actions.stop, openLink: actions.openLink }} />
      ))}
    </LoopCard>
  );
}

export function Notice({ item }: { item: Item }) {
  const kind = String(item.payload.noticeKind ?? '');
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

export function Edits({ files, actions }: { files: FileChange[]; actions: ItemActions }) {
  return (
    <div className="edits">
      <div className="label">
        {files.length} file{files.length === 1 ? '' : 's'} changed
      </div>
      {files.map((file) => (
        <button type="button" key={file.path} className={`edit edit-${file.status}`} onClick={() => actions.openDiff(file.path)} title="Open the diff">
          <span className="edit-path">{file.path}</span>
          <span className="edit-status">{file.status === 'modified' ? '' : file.status}</span>
          <span className="edit-counts">{changeCounts(file)}</span>
        </button>
      ))}
      <Previews pages={files.filter((file) => file.status !== 'deleted' && /\.html?$/i.test(file.path)).map((file) => file.path)} actions={actions} />
    </div>
  );
}
