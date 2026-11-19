import { useState } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import { relativeInside } from '../../../src/shared/contracts/changes';
import type { LoopStory, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item } from '../../../src/shared/contracts/journal';
import { Markdown } from '../Markdown';
import { AgentNode, LoopCard, timing, useNow } from '../ui';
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
  nodes?: Map<string, WorkNode>;
  loops?: Map<string, LoopStory>;
  /** Attempts drawn inside a build, check and review card, so not drawn again on their own. */
  inLoop?: Set<string>;
  stop?(sessionId: string): void;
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

export function TurnView({ block, actions }: { block: TurnBlock; actions: ItemActions }) {
  const ended = turnEndLabel(block.turn);
  return (
    <section className={`turn turn-${block.turn?.state ?? 'none'}`} data-turn={block.turn?.id}>
      {block.opening ? <Opening item={block.opening} queued={block.turn?.state === 'queued'} /> : null}
      {block.entries.map((item) => (
        <Entry key={item.itemId} item={item} actions={actions} />
      ))}
      {block.summary ? (
        <div className="summary">
          <Markdown text={text(block.summary)} onLink={actions.openLink} />
        </div>
      ) : null}
      {block.edits.length ? <Edits files={block.edits} actions={actions} /> : null}
      {ended && block.turn?.state !== 'queued' ? <div className={`turn-end turn-end-${block.turn?.state}`}>{ended}</div> : null}
    </section>
  );
}

function Opening({ item, queued }: { item: Item; queued: boolean }) {
  const from = typeof item.payload.from === 'string' ? item.payload.from : undefined;
  const source = typeof item.payload.source === 'string' ? item.payload.source : 'user';
  const images = Array.isArray(item.payload.images) ? (item.payload.images as { mimeType: string; data: string }[]) : [];
  return (
    <div className={`opening opening-${source}`}>
      {source !== 'user' ? <div className="label">{from ? `Message from ${from}` : source === 'mail' ? 'Message from another agent' : source === 'dispatch' ? 'Task it was given' : 'Relay'}</div> : null}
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
      return <Opening item={item} queued={false} />;
    default:
      return null;
  }
}

const TOOL_STATE_LABEL: Record<string, string> = { pending: 'Waiting', running: 'Running', completed: 'Done', failed: 'Failed' };

export function ToolRow({ item, actions }: { item: Item; actions: ItemActions }) {
  const [open, setOpen] = useState(false);
  const state = typeof item.payload.state === 'string' ? item.payload.state : 'pending';
  const title = typeof item.payload.title === 'string' && item.payload.title ? item.payload.title : String(item.payload.runnerTool ?? item.payload.toolKind ?? 'Tool');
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
  const own = item.payload.origin === 'runtime' && !item.payload.consent && typeof item.payload.gateId !== 'string';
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
          {state === 'answered' ? (item.payload.inChat ? 'Answered in the chat' : `Answered: ${chosen?.label ?? String(item.payload.answer ?? '')}`) : item.payload.inChat ? 'Set aside: you replied in the chat instead' : 'No longer needed'}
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
    <div className="chat-node">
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
  if (kind === 'read_only_broken') {
    const files = Array.isArray(item.payload.files) ? (item.payload.files as string[]) : [];
    return (
      <div className="notice notice-turn_failed" role="alert">
        This agent can look but must not change anything, and it changed {files.length} file{files.length === 1 ? '' : 's'}: {files.join(', ')}. Undo the change below if you did not want it.
      </div>
    );
  }
  if (kind === 'route') {
    return <div className="notice notice-route">{text(item)}</div>;
  }
  const reason = typeof item.payload.reason === 'string' ? REASONS[item.payload.reason] : undefined;
  const detail = text(item);
  return (
    <div className={`notice notice-${kind}`}>
      {NOTICES[kind] ?? kind}
      {reason ? `: ${reason}` : ''}
      {detail && !reason ? `: ${detail}` : ''}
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
    </div>
  );
}
