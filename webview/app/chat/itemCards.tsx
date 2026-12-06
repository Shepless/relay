import { Button, IconButton } from '../Button';
import { useState } from 'react';
import type { LoopStory, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item } from '../../../src/shared/contracts/journal';
import { Markdown } from '../Markdown';
import { Icon, STATE, elapsed, timing, useNow } from '../ui';
import { LOOP_SAYS, Mark as NextMark, statusOfLoop } from '../next/status';
import type { ItemActions } from './Items';
import { WORKER_STATE } from './itemNotices';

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
