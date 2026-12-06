import { useEffect, useState, type ReactNode } from 'react';
import type { LoopStory, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { QuestionUpload } from '../../../src/shared/contracts/items';
import type { Item } from '../../../src/shared/contracts/journal';
import { ownQuestion } from '../../../src/shared/questions';
import { hostCapabilities } from '../hostCapabilities';
import { Button, coded } from '../kit';
import { useFileUploads } from '../uploads';
import { hasOverlay } from './Deck';
import { UploadTray } from './UploadTray';
import { STATE, useNow } from '../ui';
import type { ExchangeActions } from './Exchange';
import { took, workCounts, type Exchange, type Step, type StepKind } from './model';
import { Chevron, noticeSaid, text } from './exchangeFoot';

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

/**
 * The reply's work as one line: "Worked 2m 44s · 12 commands · 4 files read · 3 knowledge", opened to its steps and
 * reasoning in the order they came. While it works: "Working · 0:12", open, the step under way lit.
 */
export function Work({ exchange }: { exchange: Exchange }) {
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
export function Helpers({ exchange, actions }: { exchange: Exchange; actions: ExchangeActions }) {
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
export function Ask({ item, actions, agent, keys = true }: { item: Item; actions: ExchangeActions; agent: string; keys?: boolean }) {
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
export function NoteLine({ item, actions }: { item: Item; actions: ExchangeActions }) {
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
